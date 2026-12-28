import io
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from fastapi import UploadFile

from app.studio_edit import render
from app.studio_music import dominant, import_track
from app.studio_store import StudioStore


class MusicTests(unittest.TestCase):
    def test_only_included_shots_count(self):
        card = {"id": "a", "shots": [
            {"startMs": 0, "endMs": 5000, "mood": "欢快"},
            {"startMs": 5000, "endMs": 8000, "mood": "宁静"},
        ]}
        clips = [{"assetId": "a", "startMs": 4500, "endMs": 8000}]
        self.assertEqual(dominant([card], clips), "松弛")
        card["manualMood"] = "温柔"
        self.assertEqual(dominant([card], clips), "温暖")

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "needs FFmpeg")
    def test_loop_and_export(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db = StudioStore(root)
            base = ["ffmpeg", "-v", "error", "-f", "lavfi", "-i"]
            subprocess.run(base + ["sine=duration=1.2", str(root / "tone.wav")], check=True)
            audio = (root / "tone.wav").read_bytes()
            file = UploadFile(io.BytesIO(audio), filename="test.wav", size=len(audio))
            track = import_track(db, "p", file, "快乐", "ffmpeg")
            source = root / "test.mp4"
            subprocess.run(base + ["color=s=160x90:d=4", str(source)], check=True)
            card = dict(id="a", durationMs=4000, kind="original", hasAudio=False, lines=[])
            clips = [dict(assetId="a", startMs=0, endMs=3600)]
            tools = SimpleNamespace(ffmpeg="ffmpeg", ffprobe="ffprobe")
            music = dict(path=root / "music" / (track["id"] + ".flac"), volume=20)
            duration = render(tools, [card], clips, {"a": source}, dict(targetMs=4000, aspect="16:9"),
                              root / "out", lambda *_: None, music)
            self.assertAlmostEqual(duration, 3600, delta=100)
            pcm = subprocess.check_output(["ffmpeg", "-v", "error", "-ss", "2", "-i",
                                           str(root / "out/review.mp4"), "-t", "0.3", "-f", "s16le", "-"])
            self.assertTrue(any(pcm))


if __name__ == "__main__":
    unittest.main()
