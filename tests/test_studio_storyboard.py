"""Exercise the approval boundary with an isolated store and no external models."""
import unittest
import tempfile
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import HTTPException
from app.studio_api import Studio, Project, EditInput, OutlineInput, ShotEdit, ShotOrder, Treatment, routes
from app.ark_client import create_vision_client
from app.studio_analysis import Models, Profile
from app.studio_store import StudioQueue, StudioStore, encode
from app.studio_story import Rewrite, Story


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

    def draft(self):
        draft = Story(hook="她为什么停下脚步？", body="她沿着花径走，停在花前。",
                      ending="她俯身闻花。", approach="跟随人物的目光。", bridges="补拍花枝，交代停步原因。")
        self.studio.models.ask.return_value = draft.model_dump()
        task = self.api["story"]("p", EditInput(goal="公园", revision=1))
        self.assertEqual(task["kind"], "story")
        self.assertFalse(self.studio.store.items("storyboard"))
        self.studio.models.plan.assert_not_called()
        return self.api["workspace"]("p")["stories"][0]

    def propose(self):
        story = self.draft()
        draft = Story(**dict(story["draft"], hook="是什么让她停下？"))
        phase = dict(name="开场", focus="散步", mood="快乐", weight=1, paceMs=4000)
        models = self.studio.models
        models.ask.return_value = dict(concept="公园散步", mood="快乐", climax=0,
                                       phases=[phase, dict(phase, name="收尾")])
        models.plan.return_value = {"clips": [
            dict(index=i, startMs=i*4500, endMs=i*4500+4000) for i in (0, 2, 4)]}
        task = self.api["confirm_story"]("p", story["id"], draft)
        self.assertEqual(task["kind"], "storyboard")
        db = self.studio.store
        self.assertEqual(db.get("task", task["id"])["state"], "done")
        self.assertFalse(db.items("edit"))
        board = self.api["workspace"]("p")["storyboards"][0]
        self.assertEqual(board["outline"], draft.narrative())
        self.assertEqual(board["storyId"], story["id"])
        for call in [models.ask.call_args_list[1], models.plan.call_args, models.ask.call_args]:
            self.assertIn(draft.hook, call.args[1])
            self.assertIn(draft.bridges, call.args[1])
        models.ask.return_value = {}
        models.plan.return_value = {"clips": []}
        return board

    @patch("app.studio_api.timeline")
    @patch("app.studio_api.render")
    def test_story_evidence_rewrite_and_stale_guard(self, render, timeline):
        db = self.studio.store
        db.update("analysis", "v", dict(lines=[dict(startMs=100, endMs=500, text="不要使用"),
                                               dict(startMs=8000, endMs=8500, text="旧对白")]))
        db.update("link", "p_a", dict(exclude=[[0, 2000]], transcript={"8000-8500":"我喜欢这里"}))
        db.put("asset", dict(id="b",kind="original",name="b.mp4",analysisId="v2",durationMs=6000))
        db.put("analysis", dict(id="v2", lines=[], shots=[dict(startMs=0,endMs=6000,action="弯腰闻花")]))
        db.put("link", dict(id="p_b",assetId="b",policy="normal"),"p")
        story = self.draft()
        prompt = self.studio.models.ask.call_args.args[1]
        for included in ("散步","弯腰闻花","我喜欢这里"):
            self.assertIn(included, prompt)
        for excluded in ("旧对白","不要使用","测试.mp4","startMs"):
            self.assertNotIn(excluded, prompt)
        body = Rewrite(draft=story["draft"],feedback="让结尾更自然")
        self.api["rewrite_story"]("p",story["id"],body)
        self.assertIn(body.feedback,self.studio.models.ask.call_args.args[1])
        self.assertEqual(len(db.items("story")),2)
        db.update("link","p_a",{"policy":"ban"})
        with self.assertRaises(HTTPException) as exc:
            self.api["confirm_story"]("p",story["id"],body.draft)
        self.assertEqual(exc.exception.status_code,409)
        timeline.assert_not_called()
        render.assert_not_called()

    def test_automatic_requests_cannot_skip_invalid_story(self):
        for route in ("storyboard","edit","story"):
            task = self.api[route]("p",EditInput(goal="公园", revision=1))
            self.assertEqual(task["kind"],"story")
            self.assertEqual(self.studio.store.get("task",task["id"])["state"],"failed")
        self.assertFalse(self.studio.store.items("storyboard"))
        self.studio.models.plan.assert_not_called()

    @patch("app.ark_client.httpx.Client.post")
    def test_ark_usage_is_not_story_content(self, post):
        # Mock the wire only. The real client adds usage metadata after decoding.
        draft = dict(hook="她在等谁？", body="她站在花径上。", ending="朋友来了。",
                     approach="从疑问开始", bridges="")
        post.return_value.status_code = 200
        post.return_value.json.return_value = {
            "choices": [{"finish_reason": "stop", "message": {"content": encode(draft)}}],
            "usage": {"completion_tokens": 123},
        }
        client = create_vision_client(provider="ark", api_key="", model="test", base_url="https://test.invalid")
        models = Models(self.studio.store, None, None, None, None, lambda job: client)
        models.snapshot = Mock(return_value=dict(role="editing", options=Profile().model_dump(),
                               visionConfig={}, llmConfig={"mode":"reuse_vision"}))
        self.studio.models = models
        api = {r.name: r.endpoint for r in routes(self.studio).routes}
        task = api["story"]("p", EditInput(goal="散步", revision=1))
        self.assertEqual(self.studio.store.get("task", task["id"])["state"], "done")
        self.assertEqual(api["workspace"]("p")["stories"][0]["draft"], draft)
        post.assert_called_once()
        self.assertFalse(self.studio.store.items("storyboard"))

    def test_retry_preserves_valid_content_and_only_repairs_missing_fields(self):
        models = self.studio.models
        models.snapshot.return_value = dict(role="editing", options={"retries":1})
        models.ask.return_value = {}
        job = self.api["story"]("p", EditInput(goal="散步", revision=1))
        self.assertIn("故事正文缺失", self.studio.store.get("task", job["id"])["message"])
        models.ask.reset_mock()
        models.ask.side_effect = [
            {"开场钩子":"谁来了？", "body":["她抬头。","她笑了。"], "approach":"跟随目光",
             "ending":"长"*401, "_usage":{}, "other":"不应转发"},
            {"ending":"朋友来了。","hook":"不应替换原文","_usage":{}},
        ]
        new = self.api["retry"](job["id"])
        self.assertEqual(models.ask.call_count, 2)
        config, prompt = models.ask.call_args.args
        self.assertEqual(config["options"]["retries"], 0)
        self.assertIn("结尾超过 400 字", prompt)
        self.assertNotIn("不应转发", prompt)
        self.assertEqual(self.studio.store.get("story",new["id"])["draft"],
                         dict(hook="谁来了？",body="她抬头。\n她笑了。",ending="朋友来了。",
                              approach="跟随目光",bridges=""))

    def test_invalid_fields_report_safe_reason_without_implicit_retry(self):
        self.studio.models.snapshot.return_value = dict(options={"retries":0})
        self.studio.models.ask.return_value = dict(hook="   ", body={"sensitive":"private"},
            ending="长"*401, approach="自然", bridges=None, _usage={})
        task = self.api["story"]("p", EditInput(goal="公园",revision=1))
        message = self.studio.store.get("task",task["id"])["message"]
        for expected in ("开场钩子缺失", "故事正文格式应为文本", "结尾超过 400 字"):
            self.assertIn(expected, message)
        self.assertNotIn("private", message)
        self.studio.models.ask.assert_called_once()

    def test_long_story_reads_every_batch_before_writing(self):
        db = self.studio.store
        lines = [dict(startMs=i*1000, endMs=i*1000+800, text=f"原话{i}。" + "花"*900)
                 for i in range(59)]
        db.update("analysis", "v", dict(lines=lines))
        prompts = []

        def respond(config, prompt):
            if "归纳本组" in prompt:
                prompts.append(prompt)
                return {"facts": f"线索{len(prompts)}"}
            for i in range(len(prompts)):
                self.assertIn(f"线索{i+1}", prompt)
            return dict(hook="花开了吗？", body="她来到花园。", ending="花开了。",
                        approach="从疑问开始", bridges="")

        self.studio.models.ask.side_effect = respond
        self.draft()
        self.assertGreater(len(prompts), 1)
        for line in lines:
            self.assertIn(line["text"], "".join(prompts))

    def test_storyboard_cannot_fall_back_to_unrelated_clips(self):
        story = self.draft()
        self.studio.models.ask.return_value = {}
        job = self.api["confirm_story"]("p", story["id"], Story(**story["draft"]))
        db = self.studio.store
        self.assertEqual(db.get("task", job["id"])["state"], "failed")
        self.assertFalse(db.items("storyboard"))
        self.assertEqual(db.get("story", story["id"]), story)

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

    @patch("app.studio_api.render", return_value=12000)
    def test_effect_version(self, render):
        old = self.propose()
        self.assertEqual(len(old["continuity"]), len(old["clips"]))
        fx = [Treatment(effect="push") for _ in old["clips"]]
        new = self.api["effects"]("p", old["id"], fx)
        self.assertNotEqual(new["renderId"], old["renderId"])
        self.assertEqual(self.studio.store.get("storyboard", old["id"]), old)
        self.api["confirm"]("p", new["id"])
        self.assertEqual(render.call_args.args[2][0]["effect"], "push")
        fx[0] = Treatment(bridgeId="a"*32)
        with self.assertRaises(HTTPException):
            self.api["effects"]("p", old["id"], fx)

    @patch("app.studio_api.render", return_value=11500)
    def test_single_shot_creates_an_independent_renderable_version(self, render):
        old = self.propose()
        clip = old["clips"][1]
        self.studio.models.reset_mock()
        edit = ShotEdit(index=1, startMs=clip["startMs"]+500, endMs=clip["endMs"], reason="保留转身")
        new = self.api["edit_shot"]("p", old["id"], edit)
        self.studio.models.ask.assert_not_called()
        self.studio.models.plan.assert_not_called()
        self.assertEqual(self.studio.store.get("storyboard", old["id"]), old)
        self.assertEqual(new["parentBoardId"], old["id"])
        self.assertNotEqual(new["renderId"], old["renderId"])
        self.assertEqual(new["clips"][0], old["clips"][0])
        self.assertEqual(new["clips"][1], dict(clip, startMs=edit.startMs, reason=edit.reason))
        self.assertEqual(new["clips"][2]["timelineStartMs"], old["clips"][2]["timelineStartMs"]-500)
        self.assertEqual(new["outline"], old["outline"])
        self.assertEqual(new["story"], old["story"])
        self.assertEqual(self.api["edit_shot"]("p", new["id"], edit)["id"], new["id"])
        render.assert_not_called()
        self.api["confirm"]("p", new["id"])
        self.assertEqual(render.call_args.args[2], new["clips"])

    def test_invalid_shot_edits_do_not_write_versions(self):
        old = self.propose()
        for i, start, end in [(99,0,1000), (1,10,11), (1,0,61000), (1,0,12000)]:
            with self.assertRaises(HTTPException):
                self.api["edit_shot"]("p", old["id"], ShotEdit(index=i, startMs=start, endMs=end))
        self.assertEqual(self.api["workspace"]("p")["storyboards"], [old])

    def test_locked_opening_cannot_move(self):
        db = self.studio.store
        db.put("asset", dict(id="intro", kind="original", name="intro.mp4", analysisId="v", durationMs=2000))
        db.put("link", dict(id="p_intro", assetId="intro", policy="must"), "p")
        board = self.propose()
        with self.assertRaises(HTTPException) as locked:
            self.api["edit_shot"]("p", board["id"], ShotEdit(index=0, startMs=0, endMs=1000))
        self.assertEqual(locked.exception.status_code, 409)
        with self.assertRaises(HTTPException) as exc:
            self.api["reorder"]("p", board["id"], ShotOrder(order=list(reversed(range(len(board["clips"]))))))
        self.assertEqual(exc.exception.status_code, 409)

    @patch("app.studio_api.render", return_value=4000)
    def test_director_connects_manual_jump_without_recutting(self, render):
        db = self.studio.store
        db.update("analysis", "v", dict(lines=[
            dict(startMs=1000, endMs=1800, text="我买了台相机", speaker="甲"),
            dict(startMs=2500, endMs=3250, text="当时还不会用"),
            dict(startMs=4500, endMs=5100, text="后来每天去拍照")],
            shots=[dict(startMs=0,endMs=2000,action="口播"),
                   dict(startMs=2000,endMs=4000,action="手按快门"),
                   dict(startMs=4000,endMs=60000,action="口播")]))
        models = self.studio.models
        models.ask.return_value = {"cuts":[dict(cut=1,kind="insert",candidate=1,
            shot="手指按快门的特写",reason="口播提到相机，遮住跳切",leadMs=500,durationMs=1500)]}
        body = EditInput(goal="人物",outline="第一台相机",revision=1,reviewCuts=True,clips=[
            dict(assetId="a",startMs=0,endMs=2000),dict(assetId="a",startMs=4000,endMs=6000)])
        t = self.api["edit"]("p", body)
        board = db.get("storyboard",t["id"])
        models.plan.assert_not_called()
        render.assert_not_called()
        prompt = models.ask.call_args.args[1]
        for text in ("第一台相机","买了台相机","当时还不会用","后来每天去拍照","手按快门"):
            self.assertIn(text,prompt)
        self.assertEqual(board["continuity"][1]["gapMs"],2000)
        expected = dict(assetId="a",startMs=2000,endMs=3500,leadMs=500)
        self.assertEqual(board["clips"][1]["broll"],expected)
        self.assertEqual(board["clips"][1]["analysisId"],"v")
        self.assertEqual(board["bridgeReview"]["reviewed"],1)
        with self.assertRaises(HTTPException):
            self.api["effects"]("p",t["id"],[Treatment(),Treatment(broll=dict(expected,startMs=0))])
        removed = self.api["effects"]("p",t["id"],[Treatment(),Treatment()])
        self.assertIsNone(removed["clips"][1]["broll"])
        models.ask.return_value = {"cuts":[dict(cut=1,kind="speech",shot="补回当时不会使用的说明",reason="前后缺少学习经过")]}
        checked = self.api["connect_cuts"]("p",t["id"])
        new = db.get("storyboard",checked["id"])
        self.assertEqual(new["continuity"][1]["kind"],"speech")
        self.assertIsNone(new["clips"][1].get("broll"))
        self.assertEqual(new["clips"][1]["startMs"],4000)
        self.api["confirm"]("p",t["id"])
        self.assertEqual(render.call_args.args[2][1]["broll"],expected)
