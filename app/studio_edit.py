"""Source-bound planning, validation and multi-camera review versions."""

from __future__ import annotations

import re
import tempfile
from pathlib import Path
from statistics import median

from fastapi import HTTPException

from . import media
from .studio_store import encode


def conflict(goal, style):
    if not style:
        return False
    pace = style["rules"]["averageMs"]
    positive = re.sub(r"(?:不要|避免|拒绝|不用)(?:快速切换|快切|快节奏|卡点|长镜头|慢节奏|舒缓)", "", goal)
    tone = style["rules"].get("dimensions", {}).get("基调", "")
    return bool(
        (pace >= 3500 and re.search("快切|快速切换|快节奏|卡点", positive))
        or (pace <= 1800 and (re.search("长镜头|慢节奏|舒缓", positive) or "不要快切" in goal))
        or (re.search("宁静|温柔|治愈|舒缓", tone) and re.search("激烈|热血|紧张刺激", positive))
        or (re.search("热血|激烈|紧张刺激", tone) and re.search("宁静|温柔|治愈", positive))
    )


def ranges(card):
    start, end = card.get("startMs", 0), card.get("endMs") or card["durationMs"]
    if not 0 <= start < end <= card["durationMs"]:
        raise HTTPException(422, "选段超出原片范围")
    banned = sorted(card.get("exclude", []))
    cursor, valid = start, []
    for a, b in banned:
        if not 0 <= a < b <= card["durationMs"]:
            raise HTTPException(422, "禁用区间无效")
        if b <= start or a >= end:
            continue
        if card.get("policy") == "must":
            raise HTTPException(409, "必用与禁用区间发生重叠")
        if a > cursor:
            valid.append((cursor, a))
        cursor = max(cursor, b)
    if cursor < end:
        valid.append((cursor, end))
    return valid


def validate(cards, clips, target):
    if not clips or len(clips) > 300:
        raise HTTPException(422, "时间线需要 1 至 300 个片段")
    sources = {c["id"]: c for c in cards if c["kind"] == "original" and c.get("policy") != "ban"}
    used, elapsed = set(), 0
    for i, clip in enumerate(clips):
        src = sources.get(clip["assetId"])
        a, b = clip["startMs"], clip["endMs"]
        if not src or b - a < 100 or not any(x <= a < b <= y for x, y in ranges(src)):
            raise HTTPException(422, "片段不属于可用原片范围，或短于 0.1 秒")
        cut = clip.get("broll")
        if cut:
            extra = sources.get(cut["assetId"])
            lo, hi, lead = cut["startMs"], cut["endMs"], cut["leadMs"]
            prev = clips[i-1]
            if (not i or not extra or clip.get("bridgeId") or src.get("policy") == "must"
                    or extra.get("policy") == "must" or not 300 <= hi-lo <= 4000
                    or not any(x <= lo < hi <= y for x, y in ranges(extra))
                    or not 0 <= lead <= (prev["endMs"]-prev["startMs"])//3
                    or (lead and sources[prev["assetId"]].get("policy") == "must")
                    or not 150 <= hi-lo-lead <= (b-a)*3//5):
                raise HTTPException(422, "补镜超出可用范围，请重新分析剪口或取消该补镜")
        clip["timelineStartMs"] = elapsed
        elapsed += b - a
        used.add((src["id"], a, b))
    for c in sources.values():
        if c.get("policy") == "must":
            a, b = ranges(c)[0]
            if (c["id"], a, b) not in used:
                raise HTTPException(409, "请完整保留必用片段，或先修改选材规则")
    if elapsed > target:
        raise HTTPException(409, "总时长超过目标，请缩短片段或增加目标时长")
    return elapsed


def complete_dialogue(card, start, end, budget):
    """Expand a proposed cut to utterance boundaries, never past a user restriction."""
    lines = sorted(card.get("lines", []), key=lambda line: line["startMs"])
    for line in reversed(lines):
        if line["startMs"] < start < line["endMs"]:
            start = line["startMs"]
    for line in lines:
        if line["startMs"] < end < line["endMs"]:
            end = line["endMs"]
    if end - start > budget:
        end = start + budget
        for line in reversed(lines):
            if line["startMs"] < end < line["endMs"]:
                end = line["startMs"]
    if end - start < 100 or not any(x <= start < end <= y for x, y in ranges(card)):
        return None
    return start, end


def windows(start, end, lines, pace):
    """Split even cached single-shot analyses, preferring complete utterances."""
    while end - start > pace * 1.65:
        ideal = start + pace
        points = [x["endMs"] for x in lines if start + pace * .55 <= x["endMs"] <= ideal + pace * .45]
        cut = min(points, key=lambda t: abs(t - ideal), default=ideal)
        for line in lines:
            if line["startMs"] < cut < line["endMs"]:
                cut = line["endMs"]
        if cut >= end - 100:
            break
        yield start, cut
        start = cut
    yield start, end


def runs(clips):
    """Count adjacent pieces of the same source as one continuous selection."""
    result = []
    for clip in clips:
        if (result and result[-1]["assetId"] == clip["assetId"]
                and result[-1]["endMs"] == clip["startMs"]):
            result[-1]["endMs"] = clip["endMs"]
        else:
            result.append(dict(clip))
    return result


def assemble(rows, sources, budget, limit, direction=None):
    clips = []
    elapsed = direction["fixedOpeningMs"] if direction else 0
    for row in rows:
        if budget < 100 or len(clips) >= limit:
            break
        src = sources[row["assetId"]]
        duration = budget
        if direction:
            # Skip a missed beat instead of inserting a tiny catch-up cut.
            duration = next((t-elapsed for t in direction["cutEndsMs"] if t-elapsed >= 300), budget)
        adjusted = complete_dialogue(src, row["startMs"], row["endMs"], duration)
        if direction and not adjusted:
            adjusted = complete_dialogue(src, row["startMs"], row["endMs"], budget)
        if not adjusted:
            continue
        a, b = adjusted
        if any(c["assetId"] == src["id"] and a < c["endMs"] and b > c["startMs"] for c in clips):
            continue
        clips.append(dict(assetId=src["id"], analysisId=src["analysisId"], startMs=a, endMs=b,
                          reason=row.get("reason", "按主题、对白边界和时间分布选取")))
        budget -= b - a
        elapsed += b - a
    return clips


def proposals(raw, options):
    for row in raw["clips"][:80]:
        i = row["index"]
        if type(i) is not int or not 0 <= i < len(options):
            continue
        opt = options[i]
        a, b = int(row["startMs"]), int(row["endMs"])
        if opt["startMs"] <= a < b <= opt["endMs"] and b - a >= 100:
            yield dict(opt, startMs=a, endMs=b, reason=str(row.get("reason", ""))[:200])


def timeline(cards, project, style, goal, decision, models, cfg, director=None, revision=None):
    from itertools import groupby, zip_longest

    from .studio_director import sampled

    target = project["targetMs"]
    rules = (style or {}).get("rules") or {}
    pace = rules.get("averageMs", 4500)
    story = (revision or {}).get("story")
    query = revision["outline"] if revision else goal + " " + project["brief"]
    if story:
        query += " " + story["approach"]
    terms = [query[i:i + 2] for i in range(len(query) - 1)]
    positive = re.sub(r"(?:不要|避免|拒绝|禁止|不用)(?:一镜到底|长镜头|连续截取|快剪|快节奏|慢节奏)",
                      "", goal + " " + project["brief"] if story else query)
    continuous = bool(re.search("一镜到底|长镜头|连续截取|不切镜|不剪切", positive))
    if revision and not story:
        continuous = bool(re.search(r"^(?:全片|整片|全程|整条视频)?(?:采用|使用)?(?:一镜到底|不切镜|不剪切)", positive.strip()))
    elif not rules or decision == "input":
        if re.search("快剪|快速切换|快节奏|卡点", positive):
            pace = 1400
        elif re.search("舒缓|慢节奏", positive):
            pace = 6500
    required, options = [], []
    sources = {c["id"]: c for c in cards if c["kind"] == "original" and c.get("policy") != "ban"}
    direction = None
    if director and not continuous:
        spans = [(c, a, b) for c in sources.values() for a, b in ranges(c)]
        if any(c.get("policy") != "must" for c, _, _ in spans):
            direction = director(spans, pace)
    window_ms = max([pace] + [p["paceMs"] for p in direction["phases"]]) if direction else pace
    for card in sources.values():
        lines = sorted(card["lines"], key=lambda x: x["startMs"])
        for left, right in ranges(card):
            base = {"assetId": card["id"], "analysisId": card["analysisId"]}
            if card.get("policy") == "must":
                required.append(dict(**base, startMs=left, endMs=right, reason="用户必用"))
                continue
            base["name"] = card.get("name", "")
            shots = card["shots"]
            if continuous:
                shots = [dict(startMs=left, endMs=right, scene=card.get("summary", ""))]
            for shot in shots:
                a, b = max(left, shot["startMs"]), min(right, shot["endMs"])
                if b - a < 100:
                    continue
                details = " ".join(shot.get(k, "") for k in
                                   ("scale", "subject", "action", "use", "mood", "scene", "quality", "pair"))
                words = [l for l in lines if l["startMs"] < b and l["endMs"] > a]
                for x, y in windows(a, b, words, b - a if continuous else window_ms):
                    local = [l for l in words if l["startMs"] < y and l["endMs"] > x]
                    options.append(dict(**base, startMs=x, endMs=y, evidence=details[:650],
                                        dialogue=" ".join(l["text"] for l in local)[:380],
                                        speech=[{k: l.get(k) for k in ("startMs", "endMs", "speaker", "emotion", "events")}
                                                for l in local[:8]],
                                        preferred=card.get("policy") == "prefer"))
    left = target - sum(x["endMs"] - x["startMs"] for x in required)
    if left < 0:
        raise HTTPException(409, "必用片段总时长超过目标，请缩短")
    if not options or left < 100:
        if not required:
            raise HTTPException(409, "没有可用原片区间，请检查选材范围")
        validate(cards, required, target)
        return required, False

    def relevance(row):
        text = row["evidence"] + row["dialogue"]
        named = bool(revision and row["name"] and row["name"] in query)
        return (named, row["preferred"], sum(term in text for term in terms))

    # Round-robin across sources before applying the agent's 80-option limit.
    groups = {}
    for opt in options:
        groups.setdefault(opt["assetId"], []).append(opt)
    ordered = [o for batch in zip_longest(*groups.values()) for o in batch if o]
    options = sorted(ordered, key=relevance, reverse=True)
    if len(options) > 80:
        options = options[:40] + sampled(options[40:], 40)
    available = sum(o["endMs"] - o["startMs"] for o in options)
    montage = not continuous and left >= max(10000, 2 * pace) and len(options) >= 3
    desired = min(80, len(options), max(1, round(left / pace)))
    if direction:
        desired = min(len(options), len(direction["cutEndsMs"]))
    request = dict(goal=goal, project=project["brief"], style=rules, priority=decision,
                   availableMs=left, required=required, paceMs=pace,
                   desiredClips=1 if continuous else desired,
                   options=[dict(index=i, **s) for i, s in enumerate(options)])
    prompt = (
        "按主题、参考叙事结构与情绪曲线编排开场、发展、高潮和收尾。结合动作、对白、景别和声音事件，"
        "切点优先匹配动作、视线与运动方向，跨场优先用现有环境空镜或局部细节过渡，避免连续同景别跳切。"
        "删去重复、停顿和无关内容，保留完整对白和事件因果。多素材按内容衔接，优先使用 preferred。"
        "严格使用候选内的原片绝对毫秒，允许同一 index 多次取不重叠子段。尽量用满 availableMs，"
        "不得重复 required。priority=input 时以用户要求为准，否则遵循参考风格。"
        + ("保留连续长镜头。" if continuous else
           "按 paceMs 和 desiredClips 控制节奏，从不同时间点精选，不能把连续截取伪装成多段。")
        + '输出 {"clips":[{"index":0,"startMs":0,"endMs":1000,"reason":"画面依据和叙事作用"}]}。'
    )
    if direction:
        request["direction"] = direction
        prompt += ("以direction全局导演方案为准，按phases顺序匹配画面意图、情绪和景别。"
                   "cutEndsMs是含必用片头的成片绝对切点，按相邻切点的差选择足够长的原片，"
                   "优先保留完整对白。reason注明阶段和衔接理由。输出仍使用原片时间。")
    if story:
        request["approvedStory"] = story
        prompt += ("approvedStory 是已确认的故事，优先于旧目标和参考风格。逐段匹配 hook、body、ending，"
                   "按 approach 安排信息揭示，不能擅自改变主线。bridges 中未拍的内容不能当作已有素材。"
                   "reason 写明对应哪一句故事、为什么这段画面或对白能讲清它。")
    elif revision:
        request["revision"] = revision
        prompt += ("revision.outline是创作者改写的完整大纲，优先于旧goal及风格。previousClips按旧镜头顺序列出，"
                   "用于识别调换、删除或保留的内容。按新大纲重新从options选片和排序，匹配文件名、指定原片时间、"
                   "动作与对白，重新决定入点和出点。reason说明该镜头落实了哪部分大纲。")
    limit = min(1 if continuous else 300, 300 - len(required))

    def issue(parts):
        if not parts:
            return "没有合法区间，请核对候选编号和起止毫秒"
        if montage:
            spans = runs(parts)
            if len(spans) == 1 and available > left * 1.1:
                return "只选取了连续原片，请跨时间点重新选段"
            lengths = [s["endMs"] - s["startMs"] for s in spans]
            if sum(lengths) < .75 * min(left, available):
                return "时长不足，请补充不同时间点的有效内容"
            typical = left / desired if direction else pace
            if available > left * 1.1 and (len(spans) < desired * .5 or median(lengths) > 2 * typical):
                return "节奏过慢，请按参考时长增加有效切换"
            if median(lengths) < typical * .45 and any(o["endMs"] - o["startMs"] >= typical for o in options):
                return "节奏过快，请减少碎片并延长镜头"
        return ""

    selected = []
    had_valid = False
    for _ in range(2 if montage else 1):
        try:
            raw = models.plan(cfg, prompt + encode(request))
            selected = assemble(proposals(raw, options), sources, left, limit, direction)
        except HTTPException as exc:
            if cfg.get("agent") and (not had_valid or exc.status_code == 409):
                raise
            break
        except (KeyError, TypeError, ValueError, AttributeError, OverflowError):
            selected = []
        had_valid |= bool(selected)
        problem = issue(selected)
        if not problem:
            break
        request["feedback"] = problem
        request["previous"] = selected

    if not had_valid and cfg.get("agent"):
        raise HTTPException(422, "Agent 返回的镜头没有有效原片区间，请重新规划")
    automatic = not issue(selected)
    if story and not automatic:
        raise HTTPException(422, "未能按已确认的故事选出有效镜头，请调整素材或故事后重试。")
    if revision and not automatic:
        raise HTTPException(422, "未能按新大纲选出有效镜头，请调整大纲、选材或检查规划模型后重试。")
    if not automatic:
        # Spread equally relevant choices across time, keeping source order for story continuity.
        ranked = []
        for _, group in groupby(options, key=relevance):
            pool = list(group)
            if montage and len(groups) > 1:
                by_source = {}
                for row in pool:
                    by_source.setdefault(row["assetId"], []).append(row)
                quota = max(2, -(-desired // len(by_source)))
                batches = [sampled(rows, quota) for rows in by_source.values()]
                picks = [o for batch in zip_longest(*batches) for o in batch if o]
            else:
                picks = sampled(pool, max(2, desired)) if montage else pool
            ranked.extend(picks)
            ranked.extend(o for o in pool if o not in picks)
        selected = assemble(ranked, sources, left, limit, direction)
        if len(groups) == 1 and not direction:
            selected.sort(key=lambda c: c["startMs"])
        if montage and available > left * 1.1 and len(runs(selected)) <= 1:
            raise HTTPException(409, "无法在保留完整对白的同时选出多个片段，请调整选区或指定长镜头")
    clips = required + selected
    if not clips:
        raise HTTPException(409, "候选范围或时长无法保留完整对白，请扩大范围或增加目标时长")
    validate(cards, clips, target)
    return clips, automatic


def stamp(ms):
    seconds, fraction = divmod(ms, 1000)
    return f"{seconds // 3600:02}:{seconds // 60 % 60:02}:{seconds % 60:02}.{fraction:03}"


def visual_filters(clip, next_clip, width, height):
    seconds = (clip["endMs"] - clip["startMs"]) / 1000
    effect = clip.get("effect")
    filters = []
    if effect in ("push", "punch", "crop"):
        duration = seconds if effect == "push" else .32
        zoom = {"push": f"1+0.065*on/{max(1, round(duration*30))}",
                "punch": "1+0.13*pow(max(0,1-on/10),2)", "crop": "1.10"}[effect]
        filters.append(f"scale=iw*2:ih*2,zoompan=z='{zoom}':x='iw/2-iw/zoom/2':"
                       f"y='ih/2-ih/zoom/2':d=1:s={width}x{height}:fps=30")
    elif effect == "warm":
        filters.append("eq=saturation=1.08:contrast=1.025,colorbalance=rm=0.04:bm=-0.035")
    elif effect == "cool":
        filters.append("colorbalance=rm=-0.03:bm=0.05,eq=saturation=0.92")
    elif effect == "blur":
        filters.append("gblur=sigma=7:enable='lt(t,0.08)',gblur=sigma=3:enable='between(t,0.08,0.18)'")
    fade = min(.24, seconds/3)
    if effect == "dip":
        filters.append(f"fade=in:d={fade:.3f}")
    if next_clip.get("effect") == "dip":
        filters.append(f"fade=out:st={seconds-fade:.3f}:d={fade:.3f}")
    return ",".join(filters)


def cutaway_layers(clip, following, paths, folder):
    """Split one continuous silent insert across the two separately encoded source clips."""
    length = clip["endMs"] - clip["startMs"]
    layers = []
    if clip.get("bridgeId"):
        path = folder.parent.parent / "bridges" / (clip["bridgeId"] + ".mp4")
        layers.append((path, 0, 0, min(clip["bridgeMs"], length*3//5), True))
    cut = clip.get("broll")
    if cut:
        seek = cut["startMs"] + cut["leadMs"]
        layers.append((paths[cut["assetId"]], seek, 0, cut["endMs"]-seek, True))
    cut = following.get("broll")
    if cut and cut["leadMs"]:
        lead = cut["leadMs"]
        layers.append((paths[cut["assetId"]], cut["startMs"], length-lead, lead, False))
    return layers


def render(settings, cards, clips, paths, project, folder, progress, music=None):
    """Each source gets its own seek, canvas and audio mapping. Only internal filenames reach concat."""
    total = validate(cards, clips, project["targetMs"])
    sources = {c["id"]: c for c in cards}
    width, height = {"16:9": (1280, 720), "9:16": (720, 1280), "1:1": (720, 720)}[project["aspect"]]
    folder.mkdir(exist_ok=True, parents=True)
    base = [settings.ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-y"]
    cues, manifest = [], []
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        for i, clip in enumerate(clips):
            progress(20 + int(60 * i / len(clips)), f"合成镜头 {i + 1}/{len(clips)}")
            card = sources[clip["assetId"]]
            start, end = clip["startMs"], clip["endMs"]
            path = paths[card["id"]]
            if not path.is_file():
                raise HTTPException(409, "原片丢失，请重新关联")
            part = Path(tmp) / f"{i}.mkv"
            cmd = base + ["-ss", f"{start / 1000:.3f}", "-i", str(path)]
            if not card["hasAudio"]:
                cmd += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
            video = (
                f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
                f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p"
            )
            following = clips[i+1] if i+1 < len(clips) else {}
            fx = visual_filters(clip, following, width, height)
            video_args = ["-vf", video + ("," + fx if fx else "")]
            video_stream = "0:v:0"
            layers = cutaway_layers(clip, following, paths, folder)
            if layers:
                graph = [f"[0:v:0]{video},setpts=PTS-STARTPTS[base0]"]
                for j, (path, seek, offset, duration, fade) in enumerate(layers):
                    index = (1 if card["hasAudio"] else 2) + j
                    cmd += ["-ss", f"{seek/1000:.3f}", "-t", f"{duration/1000:.3f}", "-i", str(path)]
                    start_s, stop_s = offset/1000, (offset+duration)/1000
                    tail = min(.18, duration*.0003)
                    alpha = (f",fade=out:st={duration/1000-tail:.3f}:d={tail:.3f}:alpha=1" if fade else "")
                    graph.append(f"[{index}:v:0]scale={width}:{height}:force_original_aspect_ratio=increase,"
                                 f"crop={width}:{height},setsar=1,fps=30,format=yuva420p,setpts=PTS-STARTPTS"
                                 f"{alpha},setpts=PTS+{start_s:.3f}/TB[cut{j}]")
                    graph.append(f"[base{j}][cut{j}]overlay=eof_action=pass:"
                                 f"enable='gte(t,{start_s:.3f})*lt(t,{stop_s:.3f})'[base{j+1}]")
                graph.append(f"[base{len(layers)}]{fx or 'null'}[out]")
                video_args = ["-filter_complex", ";".join(graph)]
                video_stream = "[out]"
            cmd += [
                "-map",
                video_stream,
                "-map",
                "0:a:0" if card["hasAudio"] else "1:a:0",
                "-t",
                f"{(end - start) / 1000:.3f}",
                *video_args,
                "-af",
                "aresample=48000:async=1:first_pts=0,apad",
                "-ac",
                "2",
                "-c:a",
                "pcm_s16le",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "19",
                "-threads",
                "3",
                str(part),
            ]
            media._run(cmd, timeout=3600)
            manifest.extend([f"file '{part.name}'", f"duration {(end - start) / 1000:.3f}"])
            offset = clip["timelineStartMs"] - start
            for line in card["lines"]:
                a, b = max(line["startMs"], start), min(line["endMs"], end)
                if b > a and a == line["startMs"] and b == line["endMs"]:
                    text = line["text"].replace("<", "&lt;").replace("\n", " ")
                    cues.append(f"{stamp(offset + a)} --> {stamp(offset + b)}\n{text}\n")
        progress(84, "混合配乐与原声" if music else "合并视频与原声")
        audio_args = []
        if music:
            from .studio_music import mix_args
            audio_args = mix_args(music["path"], total, music["volume"])
        manifest_file = Path(tmp) / "sequence.txt"
        manifest_file.write_text("\n".join(manifest), encoding="ascii")
        result = folder / "review.mp4"
        media._run(
            base
            + [
                "-f",
                "concat",
                "-safe",
                "1",
                "-i",
                manifest_file.resolve().as_posix(),
                *audio_args,
                "-c:v",
                "copy",
                "-c:a",
                "aac",
                "-movflags",
                "+faststart",
                str(result),
            ],
            timeout=3600,
        )
        (folder / "subtitles.vtt").write_text("WEBVTT\n\n" + "\n".join(cues), encoding="utf-8")
        actual = round(media.probe_video(result, settings.ffprobe).duration * 1000)
        if abs(actual - total) > 250:
            raise HTTPException(422, "成片时长校验失败，请检查素材时间码")
        return actual


def review(clips, style, actual, target):
    durations = [c["endMs"] - c["startMs"] for c in runs(clips)]
    measured = round(median(durations))
    notes = [
        f"实测 {actual / 1000:.2f} 秒 · {len(clips)} 个片段 · 镜头时长中位数 {measured / 1000:.2f} 秒",
        "来源、禁用区间和必用片段已校验。",
    ]
    notes.append(f"按来源合并相邻区间后，实际选取 {len(durations)} 段，来自 {len({c['assetId'] for c in clips})} 条素材。")
    if len(durations) == 1:
        notes.append("成片为连续原片，未发生跨时段剪辑。")
    if actual < target * 0.8:
        notes.append("可用片段未填满目标时长，可增补素材或调整选段。")
    if style:
        expected = style["rules"]["averageMs"]
        ratio = measured / expected
        tip = "节奏接近目标" if 0.75 <= ratio <= 1.25 else "建议延长镜头" if ratio < 0.75 else "建议压缩镜头"
        notes.extend(
            [
                f"参考时长 {expected / 1000:.2f} 秒，{tip}。",
                "此版本采用硬切与原声。参考片的配乐、调色、字幕样式及特殊转场未自动套用。",
            ]
        )
    return notes
