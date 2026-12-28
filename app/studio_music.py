"""Project-local soundtracks. Only user-supplied audio reaches FFmpeg."""

from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi import HTTPException

from . import media
from .studio_store import key


MOODS = {
    "优雅": ("elegant", "优雅 典雅 知性 高雅 graceful"),
    "温暖": ("warm", "温柔 温暖 温馨 治愈 温情 柔和 tender"),
    "松弛": ("relaxed", "松弛 放松 轻松 宁静 平静 舒缓 悠闲 安静 calm peaceful"),
    "快乐": ("happy", "快乐 开心 欢快 欢乐 喜悦 活泼 轻快 愉悦 joyful"),
    "振奋": ("uplifting", "振奋 自信 励志 激昂 活力 热血 明快 energetic"),
    "怀旧": ("nostalgic", "怀旧 回忆 思念 复古 感慨"),
    "浪漫": ("romantic", "浪漫 梦幻 甜蜜"),
    "伤感": ("sad", "伤感 悲伤 悲痛 忧郁 哀伤 失落"),
    "紧张": ("tension", "紧张 悬疑 焦虑 压迫 suspense"),
}


def classify(value):
    text = str(value).lower()
    return next((name for name, (slug, words) in MOODS.items()
                 if slug in text or any(w in text for w in words.split())), None)


def dominant(cards, clips):
    sources = {c["id"]: c for c in cards}
    scores = Counter()
    for clip in clips:
        card = sources[clip["assetId"]]
        a, b = clip["startMs"], clip["endMs"]
        remaining = b - a
        for shot in card.get("shots", []):
            mood = classify(card.get("manualMood") or shot.get("mood"))
            if not mood or "startMs" not in shot or "endMs" not in shot:
                continue
            overlap = min(b, shot["endMs"]) - max(a, shot["startMs"])
            if mood and overlap > 0:
                scores[mood] += min(remaining, overlap)
                remaining -= min(remaining, overlap)
        fallback = classify(card.get("mood"))
        if fallback and remaining:
            scores[fallback] += remaining
    return scores.most_common(1)[0][0] if scores else None


def import_track(db, project, file, mood, ffmpeg):
    suffix = Path(file.filename or "").suffix.lower()
    if mood not in MOODS or suffix not in {".mp3", ".wav"}:
        raise HTTPException(422, "请选择情绪和 MP3 或 WAV 文件")
    if not file.size or file.size > 50 * 1024**2:
        raise HTTPException(413, "音乐文件不能为空或超过 50 MB")
    directory = db.root / "music"
    directory.mkdir(exist_ok=True)
    track = {"id": key(), "name": Path(file.filename).name[:160], "mood": mood}
    with TemporaryDirectory(dir=directory) as tmp:
        source = Path(tmp) / "source"
        output = Path(tmp) / "normalized.flac"
        with source.open("wb") as sink:
            while chunk := file.file.read(1024**2):
                sink.write(chunk)
        try:
            probe = media._run([ffmpeg, "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist",
                        "file", "-f", suffix[1:], "-i", str(source), "-map", "0:a:0",
                        "-map_metadata", "-1", "-af", "loudnorm=I=-16:TP=-2:LRA=11",
                        "-ar", "48000", "-ac", "2", "-t", "901", "-progress", "pipe:1",
                        str(output)], timeout=120)
            length = max((int(s.split("=")[1]) for s in probe.stdout.splitlines()
                          if s.startswith("out_time_us=") and s[12:].isdigit()), default=0)
        except media.MediaError as exc:
            raise HTTPException(422, "无法读取音乐，请检查音频格式") from exc
        if not 1_000_000 <= length <= 900_000_000:
            raise HTTPException(422, "音乐时长需在 1 秒至 15 分钟之间")
        track["durationMs"] = length // 1000
        output.rename(directory / (track["id"] + ".flac"))
    return db.put("music", track, project)


def mix_args(path, total, volume):
    seconds = total / 1000
    fade = min(1.5, seconds / 3)
    graph = (
        "[0:a]asplit=2[original][key];"
        f"[1:a]atrim=duration={seconds},asetpts=PTS-STARTPTS,volume={volume / 100},"
        f"afade=t=in:d={fade},afade=t=out:st={seconds-fade}:d={fade}[bed];"
        "[bed][key]sidechaincompress=threshold=0.03:ratio=6:attack=15:release=450[duck];"
        "[original][duck]amix=inputs=2:duration=first:normalize=0,"
        "alimiter=limit=0.96:level=false:latency=true[mix]"
    )
    return ["-stream_loop", "-1", "-i", str(path), "-filter_complex", graph,
            "-map", "0:v:0", "-map", "[mix]"]
