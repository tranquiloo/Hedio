"""Offline checks for optional narrative planning and cut alignment."""
import unittest
from unittest.mock import Mock

from app.studio_direction import direct, summarize
from app.studio_edit import timeline


class DirectionTests(unittest.TestCase):
    def setUp(self):
        self.card = dict(id="a", analysisId="v", kind="original", durationMs=60000,
                         lines=[], shots=[dict(startMs=0, endMs=60000, mood="快乐")])
        self.project = dict(brief="", targetMs=12000)
        self.models = Mock()
        phase = dict(name="开场", focus="环境", mood="平静", weight=1, paceMs=3000)
        self.models.ask.return_value = dict(concept="散步", mood="温暖", climax=1,
                                            phases=[phase, dict(phase, name="回眸")])
        self.models.plan.return_value = {"clips": []}

    def director(self, spans, pace):
        self.plan = direct([c for c, _, _ in spans], spans, self.project, {}, "散步", "", pace,
                           self.models, {}, lambda mood: ([5900], None))
        return self.plan

    def test_early_accent_and_offline_assembly(self):
        clips, _ = timeline([self.card], self.project, {}, "散步", "", self.models, {}, self.director)
        summarize(self.plan, clips)
        self.assertEqual(self.plan["phases"][1]["startMs"], 5900)
        self.assertEqual(self.plan["matchedCuts"], 1)
        self.assertEqual([p["actualClips"] for p in self.plan["phases"]], [2, 2])
        self.assertEqual(sum(c["endMs"]-c["startMs"] for c in clips), 12000)
        self.assertIn("direction", self.models.plan.call_args.args[1])

    def test_invalid_response_preserves_required_opening(self):
        self.models.ask.return_value = {}
        intro = dict(self.card, id="intro", policy="must", durationMs=2000)
        clips, _ = timeline([intro, self.card], self.project, {}, "散步", "", self.models, {}, self.director)
        self.assertEqual(clips[1]["timelineStartMs"], 2000)
        self.assertEqual(self.plan["phases"][0]["startMs"], 2000)
        self.assertIn("本地", self.plan["source"])

    def test_continuous_skips_director(self):
        timeline([self.card], self.project, {}, "一镜到底", "", self.models, {}, self.director)
        self.models.ask.assert_not_called()
