import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import call, patch
from pathlib import Path
from types import SimpleNamespace

import httpx
from fastapi import HTTPException

from app.studio_continuity import UPLOAD, import_bridge, plan_cuts, stock_search
from app.studio_edit import render
from app.studio_store import StudioStore


class ContinuityTests(unittest.TestCase):
    @patch("app.studio_continuity.time.sleep")
    @patch("app.studio_continuity.httpx.get")
    def test_busy_then_timeout_recovers_with_bounded_backoff(self, get, sleep):
        req = httpx.Request("GET", "https://commons.wikimedia.org/w/api.php")
        get.side_effect = [
            httpx.Response(200, request=req, json={"error":{"code":"cirrussearch-too-busy-error"}}),
            httpx.ReadTimeout("slow"), httpx.Response(200, request=req, json={"query":{}})]
        self.assertEqual(stock_search("park"), [])
        self.assertEqual(get.call_count, 3)
        self.assertEqual(sleep.call_args_list, [call(0.5), call(1)])
        self.assertIn("hastemplate:", get.call_args_list[0].kwargs["params"]["gsrsearch"])
        self.assertIn("incategory:", get.call_args_list[1].kwargs["params"]["gsrsearch"])

    @patch("app.studio_continuity.time.sleep")
    @patch("app.studio_continuity.httpx.get")
    def test_retry_limits_and_permanent_errors(self, get, sleep):
        req = httpx.Request("GET", "https://commons.wikimedia.org/w/api.php")
        for outcome, attempts, status in [
            (httpx.ConnectError("connection reset"), 3, 502),
            (httpx.Response(503, request=req), 3, 502),
            (httpx.Response(200, request=req, json={"error":{"code":"maxlag"}}), 3, 503),
            (httpx.Response(403, request=req), 1, 502),
            (httpx.ConnectError("[SSL: CERTIFICATE_VERIFY_FAILED]"), 1, 502),
        ]:
            with self.subTest(outcome=outcome):
                get.reset_mock()
                sleep.reset_mock()
                get.side_effect = [outcome] * attempts
                with self.assertRaises(HTTPException) as error:
                    stock_search(page="123")
                self.assertEqual(error.exception.status_code, status)
                self.assertIn("Commons", error.exception.detail)
                self.assertEqual(get.call_count, attempts)
                self.assertEqual(sleep.call_count, attempts - 1)
                self.assertTrue(all(c.kwargs.get("verify", True) for c in get.call_args_list))

    @patch("app.studio_continuity.httpx.get")
    def test_public_metadata_ranking_and_sparse_results(self, get):
        def row(name, description="", categories=""):
            metadata = dict(LicenseShortName={"value":"CC0"}, ImageDescription={"value":description},
                            Categories={"value":categories})
            return dict(title="File:" + name + ".webm", imageinfo=[
                dict(url=UPLOAD + name + ".webm", size=42, extmetadata=metadata)])
        pages = {
            "1": row("Balcony", "Potted plants near the park"),
            "2": row("City", "<b>Park</b> in spring"),
            "3": row("City Park"), "4": row("Park panorama"),
            "5": row("Car park"), "6": row("Trees", "", "Parks in London"),
            "7": row("Flower moon"), "8": row("Latte art flower"),
            "9": row("Flowers"), "10": row("Close-up of flowers"),
            "11": row("Spark"), "12": row("Misc", '<a href="/park">City</a>')}
        get.return_value.json.return_value = {"query":{"pages":pages}}
        self.assertEqual([r["id"] for r in stock_search("park")], ["4","3","2","6"])
        self.assertEqual([r["id"] for r in stock_search("flowers")], ["10","9"])
        self.assertEqual(stock_search("snow"), [])

    @patch("app.studio_continuity.time.sleep")
    @patch("app.studio_continuity.httpx.stream")
    @patch("app.studio_continuity.media._run")
    def test_interrupted_download_restarts_without_partial_bytes(self, run, stream, sleep):
        def interrupted():
            yield b"partial"
            raise httpx.RemoteProtocolError("interrupted")

        def transcode(args, timeout):
            self.assertEqual(Path(args[args.index("-i") + 1]).read_bytes(), b"complete")
            Path(args[-1]).write_bytes(b"mock")

        stream.return_value.__enter__.return_value.iter_bytes.side_effect = [interrupted(), [b"complete"]]
        run.side_effect = transcode
        with tempfile.TemporaryDirectory() as tmp:
            db = StudioStore(Path(tmp))
            db.put("project", {"id":"p"})
            import_bridge(db, "p", "ffmpeg", stock="clouds")
        self.assertEqual(stream.call_count, 2)
        sleep.assert_called_once_with(0.5)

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
