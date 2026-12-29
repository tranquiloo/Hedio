"""Exercise the approval boundary with an isolated store and no external models."""
import unittest
import tempfile
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import HTTPException
from app.studio_api import Studio, Project, EditInput, OutlineInput, ShotOrder, routes
from app.studio_store import StudioQueue, StudioStore


class BoardTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        studio = self.studio = Studio.__new__(Studio)
        db = studio.store = StudioStore(Path(root.name))
        studio.models = Mock()
        studio.models.snapshot.return_value = {"tools": {"ffmpeg": "ffmpeg"}}
        studio.models.ask.return_value = {}
        studio.models.plan.return_value = {"clips": []}
        studio.queue = StudioQueue(db, studio.execute)
        studio.queue.submit = studio.queue.run
        self.addCleanup(studio.queue.close)
        self.api = {r.name: r.endpoint for r in routes(studio).routes}
        db.put("project", dict(Project(title="测试", targetMs=12000).model_dump(), id="p", revision=1))
        db.put("asset", dict(id="a", kind="original", name="测试.mp4", analysisId="v", durationMs=60000))
        db.put("analysis", dict(id="v", lines=[], shots=[dict(startMs=0, endMs=60000, action="散步")]))
        db.put("link", dict(id="p_a", assetId="a", policy="normal"), "p")

    def propose(self):
        task = self.api["storyboard"]("p", EditInput(goal="公园", revision=1))
        self.assertEqual(task["kind"], "storyboard")
        db = self.studio.store
        self.assertEqual(db.get("task", task["id"])["state"], "done")
        self.assertFalse(db.items("edit"))
        return self.api["workspace"]("p")["storyboards"][0]

    @patch("app.studio_api.render", return_value=12000)
    def test_approval_only_renders_once(self, render):
        board = self.propose()
        render.assert_not_called()
        self.assertEqual(board["descriptions"][0]["scene"], "散步")
        with patch("app.studio_api.timeline", side_effect=AssertionError("replanned")):
            task = self.api["confirm"]("p", board["id"])
            self.assertEqual(task["id"], self.api["confirm"]("p", board["id"])["id"])
        render.assert_called_once()
        self.assertEqual(render.call_args.args[2], board["clips"])
        self.assertEqual(self.studio.store.get("edit", task["id"])["storyboardId"], board["id"])

    def test_changed_selection_requires_new_board(self):
        board = self.propose()
        self.studio.store.update("link", "p_a", {"policy": "ban"})
        with self.assertRaises(HTTPException) as exc:
            self.api["confirm"]("p", board["id"])
        self.assertEqual(exc.exception.status_code, 409)
        self.assertFalse(self.studio.store.items("edit"))

    @patch("app.studio_api.render", return_value=12000)
    def test_outline_reorders_and_changes_pace_before_approval(self, render):
        old = self.propose()
        outline = "测试.mp4 从第36秒开始快剪，最后用第12秒起的长镜头收尾"
        phase = dict(name="开场", focus="散步", mood="快乐", weight=1, paceMs=2000)
        models = self.studio.models
        models.ask.return_value = dict(concept="公园散步", mood="快乐", climax=0,
                                       phases=[phase, dict(phase, name="收尾", paceMs=6000)])
        models.plan.return_value = {"clips": [
            dict(index=i, startMs=i*6000, endMs=(i+1)*6000) for i in (6, 0, 4, 2)]}
        job = self.api["revise"]("p", old["id"], OutlineInput(outline=outline))
        db = self.studio.store
        self.assertEqual(db.get("task", job["id"])["state"], "done")
        new = db.get("storyboard", job["id"])
        self.assertEqual(new["outline"], outline)
        self.assertEqual(new["parentBoardId"], old["id"])
        self.assertEqual(db.get("storyboard", old["id"]), old)
        for model in (models.ask, models.plan):
            self.assertIn(outline, model.call_args.args[1])
            self.assertIn("previousClips", model.call_args.args[1])
        self.assertEqual([c["startMs"] for c in new["clips"]], [36000, 0, 24000, 12000])
        self.assertEqual([c["endMs"]-c["startMs"] for c in new["clips"]], [2000]*3+[6000])
        render.assert_not_called()
        self.api["confirm"]("p", new["id"])
        self.assertEqual(render.call_args.args[2], new["clips"])

    def test_failed_revision_does_not_replace_board(self):
        old = self.propose()
        job = self.api["revise"]("p", old["id"], OutlineInput(outline="以回眸开场"))
        self.assertEqual(self.studio.store.get("task", job["id"])["state"], "failed")
        self.assertEqual(self.studio.store.items("storyboard"), [old])

    @patch("app.studio_api.render", return_value=12000)
    def test_drag_order_is_saved_and_rendered_without_replanning(self, render):
        old = self.propose()
        order = list(reversed(range(len(old["clips"]))))
        self.assertGreater(len(order), 1)
        with self.assertRaises(HTTPException):
            self.api["reorder"]("p", old["id"], ShotOrder(order=[0]*len(order)))
        with patch("app.studio_api.timeline", side_effect=AssertionError("replanned")):
            new = self.api["reorder"]("p", old["id"], ShotOrder(order=order))
            self.assertEqual(self.api["workspace"]("p")["storyboards"][:2], [new, old])
            elapsed = 0
            for clip, i in zip(new["clips"], order):
                self.assertEqual(clip, dict(old["clips"][i], timelineStartMs=elapsed))
                elapsed += clip["endMs"]-clip["startMs"]
            render.assert_not_called()
            self.api["confirm"]("p", new["id"])
            self.assertEqual(render.call_args.args[2], new["clips"])

    def test_locked_opening_cannot_move(self):
        db = self.studio.store
        db.put("asset", dict(id="intro", kind="original", name="intro.mp4", analysisId="v", durationMs=2000))
        db.put("link", dict(id="p_intro", assetId="intro", policy="must"), "p")
        board = self.propose()
        with self.assertRaises(HTTPException) as exc:
            self.api["reorder"]("p", board["id"], ShotOrder(order=list(reversed(range(len(board["clips"]))))))
        self.assertEqual(exc.exception.status_code, 409)
