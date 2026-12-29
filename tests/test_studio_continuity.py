import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path
from types import SimpleNamespace

from app.studio_continuity import import_bridge, plan_cuts, stock_search
from app.studio_edit import render
from app.studio_store import StudioStore


class ContinuityTests(unittest.TestCase):
    @patch("app.studio_continuity.httpx.get")
    def test_stock_filters_and_tracking_query(self, get):
        url = "https://upload.wikimedia.org/wikipedia/commons/2/2d/Flight_over_clouds.webm"
        def row(license_name, link):
            return dict(title="File:Clouds.webm", imageinfo=[dict(url=link, size=2000,
                        extmetadata={"LicenseShortName": {"value": license_name}})])
        get.return_value.json.return_value = {"query":{"pages":{
            "1": row("CC0",url+"?utm_source=example"), "2": row("CC BY",url),
            "3": row("CC0","https://example.org/test.webm")}}}
        result = stock_search("clouds")
        self.assertEqual([r["url"] for r in result], [url])

    def test_continuous_action_and_speech(self):
        clips = [dict(assetId="a", startMs=i*4000, endMs=(i+1)*4000, timelineStartMs=i*4000)
                 for i in range(3)]
        board = dict(clips=clips, descriptions=[dict(scene="花园", words=w) for w in ("", "", "你好")],
                     goal="快剪")
        plan_cuts(board, [{"id": "a"}])
        self.assertEqual([n["effect"] for n in board["continuity"]], ["push", "none", "none"])
        self.assertEqual(board["continuity"][1]["query"], "flowers")

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
    def test_render_cutaway_and_effects(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = StudioStore(Path(tmp))
            db.put("project", {"id":"p"})
            src = db.root / "source.mp4"
            subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
                            "testsrc2=s=320x240:r=30:d=2", "-c:v", "libx264", str(src)], check=True)
            with src.open("rb") as f:
                item = import_bridge(db, "p", "ffmpeg", file=SimpleNamespace(file=f, filename=src.name))
            cards = [dict(id="a", kind="original", hasAudio=False, lines=[], durationMs=2000)]
            clips = [dict(assetId="a", startMs=0, endMs=1000, effect=fx)
                     for fx in ("push", "punch", "dip", "crop", "blur", "warm", "cool")]
            clips[2].update(bridgeId=item["id"], bridgeMs=500)
            duration = render(SimpleNamespace(ffmpeg="ffmpeg", ffprobe="ffprobe"), cards, clips,
                              {"a": src}, dict(targetMs=7000, aspect="1:1"), db.root/"renders"/"test",
                              lambda *_: None)
            self.assertLess(abs(duration-7000), 150)

    def test_cross_source_cut_uses_only_allowed_ranges(self):
        from app.studio_bridges import direct_bridges
        from unittest.mock import Mock
        cards = [dict(id=k, durationMs=5000, kind="original", lines=[],
                      shots=[dict(startMs=0,endMs=5000,scene=k)]) for k in ("a","b","c","d")]
        cards[2]["exclude"] = [[0,2000]]
        cards[3]["policy"] = "ban"
        board = dict(goal="讲述旅行", outline="出发去看海",descriptions=[dict(scene=k,words="") for k in "ab"],
                     clips=[dict(assetId=k,startMs=0,endMs=5000) for k in "ab"])
        models = Mock()
        row = dict(cut=1,kind="insert",reason="地点变化",shot="海岸远景",candidate=1,query="sea coast")
        models.ask.return_value = dict(cuts=[row])
        direct_bridges(board,cards,models,{},lambda *_:None)
        self.assertEqual(board["clips"][1]["broll"]["startMs"],2000)
        self.assertEqual(board["clips"][1]["broll"]["assetId"],"c")
        self.assertIsNone(board["continuity"][1]["gapMs"])
        row["candidate"] = 999
        direct_bridges(board,cards,models,{},lambda *_:None)
        self.assertNotIn("broll",board["clips"][1])
        self.assertEqual(board["continuity"][1]["query"],"sea coast")
        models.ask.return_value = {}
        direct_bridges(board,cards,models,{},lambda *_:None)
        self.assertEqual(board["bridgeReview"]["reviewed"],0)

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
    def test_silent_visual_crosses_cut_with_original_audio(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            paths = {k:folder/(k+".mp4") for k in "ab"}
            for k,color in zip("ab",("blue","red")):
                subprocess.run(["ffmpeg","-loglevel","error","-f","lavfi","-i",
                    f"color={color}:size=160x160:duration=3","-f","lavfi","-i",
                    "anullsrc=r=48000:cl=stereo" if k=="a" else "sine=frequency=440",
                    "-t","3","-c:v","libx264","-c:a","aac",str(paths[k])],check=True)
            cards = [dict(id=k,kind="original",hasAudio=True,lines=[],durationMs=3000) for k in "ab"]
            cards[0]["lines"] = [dict(startMs=100,endMs=850,text="主线原声")]
            clips = [dict(assetId="a",startMs=0,endMs=1200),dict(assetId="a",startMs=1500,endMs=2700,
                      broll=dict(assetId="b",startMs=500,endMs=1500,leadMs=400))]
            render(SimpleNamespace(ffmpeg="ffmpeg",ffprobe="ffprobe"),cards,clips,paths,
                   dict(targetMs=2400,aspect="1:1"),folder/"out",lambda *_:None)
            result = str(folder/"out"/"review.mp4")
            for time,red in [(0.3,False),(1.0,True),(1.4,True),(2.1,False)]:
                rgb = subprocess.check_output(["ffmpeg","-loglevel","error","-ss",str(time),"-i",result,
                    "-frames:v","1","-vf","scale=1:1","-pix_fmt","rgb24","-f","rawvideo","-"])
                self.assertEqual(rgb[0]>rgb[2],red)
            audio = subprocess.check_output(["ffmpeg","-loglevel","error","-i",result,"-vn","-f","s16le","-"])
            self.assertTrue(audio and not any(audio))
            self.assertIn("主线原声",(folder/"out"/"subtitles.vtt").read_text(encoding="utf8"))
