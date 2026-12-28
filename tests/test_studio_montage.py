"""Offline studio timeline and FFmpeg regression checks."""
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

from fastapi import HTTPException

from app.studio_analysis import analysis_shots
from app.studio_edit import render, review, runs, timeline


def card(name="a", end=180000, **kwargs):
    return dict(id=name, kind="original", analysisId="v1", durationMs=end, lines=[],
                shots=[dict(startMs=0, endMs=end)], hasAudio=False, **kwargs)


def proposal(*indices):
    return {"clips": [dict(index=i, startMs=i*5000, endMs=(i+1)*5000) for i in indices]}


def plan(cards, model, goal="生活", target=60000, cfg=None):
    return timeline(cards, dict(targetMs=target, brief=""), {"rules": {"averageMs": 5000}},
                    goal, "", model, cfg or {})


class MontageTests(unittest.TestCase):
    def test_new_analysis_retains_reference_pace(self):
        self.assertEqual(len(analysis_shots(180, [], "reference")), 1)
        shots = analysis_shots(180, [53], "original")
        self.assertTrue(any(s["end"] == 53 for s in shots))
        self.assertLessEqual(max(s["duration"] for s in shots), 12)

    def test_retry_disguised_continuous_cut(self):
        model = Mock()
        model.plan.side_effect = [proposal(*range(12)), proposal(*range(0, 36, 3))]
        clips, auto = plan([card()], model)
        self.assertTrue(auto)
        self.assertIn("feedback", model.plan.call_args.args[1])
        self.assertEqual(len(runs(clips)), 12)
        self.assertEqual(clips[-1]["timelineStartMs"], 55000)

    def test_old_analysis_with_dialogue(self):
        source = card(end=177794)
        source["lines"] = [dict(startMs=i*3800, endMs=i*3800+3500, text=str(i),
                                emotion="开心") for i in range(46)]
        model = Mock()
        model.plan.return_value = {"clips": []}
        clips, auto = plan([source], model)
        self.assertFalse(auto)
        self.assertGreater(len(runs(clips)), 6)
        self.assertGreater(clips[-1]["startMs"], 150000)
        self.assertIn("emotion", model.plan.call_args.args[1])
        for c in clips:
            for l in source["lines"]:
                for t in [c["startMs"], c["endMs"]]:
                    self.assertFalse(l["startMs"] < t < l["endMs"])

    def test_same_index_disjoint_only(self):
        model = Mock()
        model.plan.return_value = {"clips": [dict(index=0, startMs=a, endMs=b)
                                             for a,b in [(0,1100),(500,1500),(3000,4500)]]}
        clips, auto = plan([card()], model, target=5000)
        self.assertTrue(auto)
        self.assertEqual([c["startMs"] for c in clips], [0,3000])

    def test_explicit_continuous(self):
        model = Mock()
        model.plan.return_value = {"clips": [dict(index=0, startMs=20000, endMs=80000)]}
        clips, auto = plan([card()], model, "一镜到底")
        self.assertTrue(auto)
        self.assertEqual(clips[0]["startMs"], 20000)
        self.assertIn("连续原片", "".join(review(clips, {}, 60000, 60000)))

    def test_multi_and_restrictions(self):
        model = Mock()
        model.plan.return_value = {"clips": []}
        clips, _ = plan([card(exclude=[[5000,30000]]), card("b"), card("c", policy="ban"),
                         card("d", 5000, policy="must")], model, "不要长镜头")
        self.assertEqual({c["assetId"] for c in clips}, {"a","b","d"})
        self.assertFalse(any(c["assetId"]=="a" and c["startMs"]<30000 and c["endMs"]>5000 for c in clips))

    def test_invalid_agent_cannot_invent_sources(self):
        model = Mock()
        model.plan.return_value = proposal(101)
        with self.assertRaises(HTTPException):
            plan([card()], model, cfg={"agent": "verified"})

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
    def test_render_disjoint_cuts(self):
        model = Mock()
        model.plan.return_value = proposal(0, 2, 4)
        cards = [card(end=25000)]
        clips, auto = plan(cards, model, target=15000)
        self.assertTrue(auto)
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            path = folder / "source.mp4"
            subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
                            "testsrc2=size=160x90:rate=12:duration=25", str(path)], check=True)
            duration = render(SimpleNamespace(ffmpeg="ffmpeg", ffprobe="ffprobe"), cards, clips,
                              {"a": path}, dict(aspect="16:9", targetMs=15000), folder, lambda *_: None)
            self.assertLess(abs(duration - 15000), 250)


if __name__ == "__main__":
    unittest.main()
