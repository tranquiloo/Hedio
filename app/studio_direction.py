"""Plan narrative beats before the editor chooses source timecodes."""

import subprocess
from statistics import median

from fastapi import HTTPException
from pydantic import BaseModel, Field, ValidationError

from .studio_director import sampled
from .studio_music import MOODS, classify, dominant
from .studio_store import encode


class Phase(BaseModel):
    name: str = Field(min_length=1, max_length=30)
    focus: str = Field(min_length=1, max_length=160)
    mood: str = Field(min_length=1, max_length=40)
    weight: int = Field(ge=1, le=100)
    paceMs: int = Field(ge=300, le=600000)


class Direction(BaseModel):
    outline: str = Field("", max_length=2000)
    concept: str = Field(min_length=1, max_length=300)
    mood: str = Field(max_length=40)
    phases: list[Phase] = Field(min_length=2, max_length=8)
    climax: int = Field(ge=0, le=7)


def accents(ffmpeg, path, duration, total):
    """Measure 20 ms energy attacks and the loudest sustained two-second passage."""
    import numpy as np

    try:
        audio = subprocess.run(
            [ffmpeg, "-nostdin", "-v", "error", "-i", str(path), "-t", str(min(duration, total)/1000),
             "-ac", "1", "-ar", "2000", "-f", "s16le", "pipe:1"],
            capture_output=True, check=True, timeout=30,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return [], None
    samples = np.frombuffer(audio, dtype="<i2")
    if samples.size < 400:
        return [], None
    energy = np.sqrt(np.mean(samples[:samples.size//40*40].reshape(-1, 40).astype(float)**2, axis=1))
    rise = np.diff(energy, prepend=0)
    threshold = max(50, np.percentile(rise, 90), rise.std()*1.4)
    points = []
    for i in np.flatnonzero(rise >= threshold):
        if not points or i - points[-1] >= 10:
            points.append(int(i))
        elif rise[i] > rise[points[-1]]:
            points[-1] = int(i)
    hits = [offset + i*20 for offset in range(0, total, duration)
            for i in points if offset + i*20 < total]
    peak = None
    if len(energy) >= 150:
        smooth = np.convolve(energy, np.ones(100)/100, mode="valid")
        if smooth.max() > max(50, smooth.mean()*1.15):
            peak = (int(smooth.argmax()) + 50)*20
    return hits, peak


def direct(cards, spans, project, rules, goal, decision, pace, models, cfg, soundtrack, revision=None):
    total = project["targetMs"]
    fixed = sum(b-a for c, a, b in spans if c.get("policy") == "must")
    remaining = total - fixed
    if remaining < 2000:
        return None
    evidence = []
    for c, a, b in spans:
        shots = [s for s in c["shots"] if s["startMs"] < b and s["endMs"] > a]
        lines = [l["text"] for l in c["lines"] if l["startMs"] < b and l["endMs"] > a]
        evidence.append(dict(id=c["id"], name=c.get("name"), policy=c.get("policy"), durationMs=b-a,
                             startMs=a, endMs=b, summary=c.get("summary", "")[:180],
                             mood=c.get("manualMood") or c.get("mood"),
                             shots=[{k: str(s.get(k, ""))[:45] for k in ("startMs", "endMs", "subject", "action", "scene", "mood", "scale")}
                                    for s in sampled(shots, 3)], dialogue=" ".join(sampled(lines, 3))[:160]))
    mood = dominant(cards, [dict(assetId=c["id"], startMs=a, endMs=b) for c, a, b in spans])
    data = dict(brief=project["brief"], goal=goal, style=rules, priority=decision, paceMs=pace,
                fixedOpeningMs=fixed, availableMs=remaining, materials=sampled(evidence, 60),
                moods=list(MOODS))
    prompt = (
        "你是全局导演。依据素材、要求与风格设计叙事和情绪曲线，input优先本次要求，style优先风格。"
        "优先匹配动作方向、视线和色彩，景别有变化。跨时空缺空镜时在阶段focus标注需补拍的画面和插入位置，区分已有素材。"
        "concept用两三句话向创作者说明成片讲什么、如何开场、如何推进、用什么画面收尾，避免复述指令。"
        "必用素材已完整置于片头，只规划后续可用时间。按时长安排2至8个阶段，注明具体画面、动作、"
        "对白和衔接意图，不编造素材。weight为相对时长，paceMs为各阶段典型镜头毫秒，"
        "围绕整体节奏变化。mood从moods中选配乐情绪，climax为高潮阶段下标，从0开始。"
        "outline是可由创作者改写的完整故事大纲，用自然语言分段写出主线、人物变化、转折与落点，"
        "说明关键画面如何衔接、哪里快切或停留、保留哪句原声。不要写操作步骤、泛泛的建议或镜头清单。"
        '只输出{"outline":"故事大纲","concept":"叙事构思","mood":"温暖","climax":1,"phases":'
        '[{"name":"开场","focus":"画面意图","mood":"期待","weight":15,"paceMs":2000},...]}'
    )
    if revision and revision.get("story"):
        data["approvedStory"] = revision["story"]
        prompt = (
            "你是剪辑导演。故事导演的 approvedStory 已经由创作者确认。严格落实 hook、body、ending，"
            "遵循 approach 的视角和揭示顺序，禁止重新构思主线或改写故事。仅将故事映射为可执行的剪辑阶段。"
            "必用素材已完整置于片头，只规划余下 availableMs。结合 materials 中真实的画面、动作、原话、"
            "情绪和景别，匹配开场钩子与结尾回应。考虑 bridges 中的缺口，缺少证据时标明需补拍或替代方案，"
            "不能将建议当作现有素材。concept 说明剪辑策略，安排 2 至 8 个阶段，focus 写明对应故事内容和选材意图。"
            "weight 是相对时长，paceMs 是典型镜头毫秒，mood 从 moods 中选，climax 是从 0 开始的高潮下标。"
            '只输出{"concept":"剪辑策略","mood":"温暖","climax":1,"phases":'
            '[{"name":"开场","focus":"画面和对白意图","mood":"期待","weight":15,"paceMs":2000},...]}'
        )
    elif revision:
        data["revision"] = revision
        prompt += ("以 revision.outline 为最新完整创作要求，覆盖冲突的旧要求与参考风格。"
                   "previousClips仅供定位旧镜头，按大纲重新设计顺序、情绪、阶段时长和各段paceMs，"
                   "局部长镜头不影响其他段。遵守选材边界与必用片头。")
    outline = ""
    try:
        plan = Direction.model_validate(models.ask(cfg, prompt + encode(data)))
        if plan.climax >= len(plan.phases) or len(plan.phases)*500 > remaining:
            raise ValueError
        phases = [p.model_dump() for p in plan.phases]
        source, concept, climax = "AI 导演", plan.concept, plan.climax
        outline = revision["outline"] if revision else plan.outline.strip()
        mood = classify(plan.mood) or mood
    except (HTTPException, ValidationError, ValueError, TypeError):
        if revision and revision.get("story"):
            raise HTTPException(422, "剪辑导演未能按故事规划分镜，请检查规划模型后重试。") from None
        if revision:
            raise HTTPException(422, "导演模型未能解析新大纲，请检查模型或简化大纲后重试。") from None
        source, concept = "本地规则（导演模型未返回有效方案）", goal[:300]
        template = [("开场", "主体与环境", "期待", 18, .7), ("展开", "动作与完整对白", "自然", 37, 1.2),
                    ("高潮", "关键动作与人物特写", "强烈", 27, .65), ("收尾", "回应主题，留白", "平静", 18, 1.45)]
        if remaining < 6000:
            template = template[::2]
        phases = [dict(name=n, focus=f, mood=m, weight=w, paceMs=round(pace*r)) for n,f,m,w,r in template]
        climax = min(2, len(phases)-1)

    hits, peak = soundtrack(mood)
    weight = sum(p["weight"] for p in phases)
    edges = [fixed] + [fixed + round(remaining*sum(p["weight"] for p in phases[:i])/weight)
                       for i in range(1, len(phases))] + [total]
    # Move the climax toward a nearby energy peak, preserving narrative order.
    if peak and 0 < climax < len(phases)-1:
        shift = peak - (edges[climax]+edges[climax+1])//2
        if abs(shift) <= remaining*.15 and edges[climax-1]+500 < edges[climax]+shift and edges[climax+1]+shift < edges[climax+2]-500:
            edges[climax] += shift
            edges[climax+1] += shift
    for i in range(1, len(phases)):
        edges[i] = max(edges[i-1]+500, min(edges[i], total-500*(len(phases)-i)))
    cuts = []
    for i, p in enumerate(phases):
        a, b = edges[i:i+2]
        length = b-a
        speed = min(length, p["paceMs"] if revision else max(300, min(3*pace, max(pace//3, p["paceMs"]))))
        count = min(max(1, round(length/speed)), 80-len(cuts)-(len(phases)-i-1))
        p.update(startMs=a, endMs=b, paceMs=speed, desiredClips=count)
        for j in range(1, count+1):
            t = a + round(length*j/count)
            near = min(hits, key=lambda x: abs(x-t), default=t)
            cuts.append(near if t != total and abs(near-t) <= min(220, length/count*.2) else t)
        # Report and seek to the snapped boundary, including early accents.
        p["startMs"] = phases[i-1]["endMs"] if i else fixed
        p["endMs"] = cuts[-1]
    return dict(source=source, concept=concept, outline=outline,
                mood=mood, phases=phases, climax=climax,
                fixedOpeningMs=fixed, cutEndsMs=cuts, peakMs=peak, accentCount=len(hits),
                accentCutsMs=[t for t in cuts[:-1] if t in hits])


def summarize(plan, clips):
    for phase in plan["phases"]:
        members = [c for c in clips if phase["startMs"] <= c["timelineStartMs"] < phase["endMs"]]
        lengths = [c["endMs"]-c["startMs"] for c in members]
        phase.update(actualClips=len(members), actualPaceMs=round(median(lengths)) if lengths else 0)
    plan["matchedCuts"] = sum(any(abs(t-c["timelineStartMs"]) <= 40 for c in clips[1:])
                              for t in plan["accentCutsMs"])


def describe_clips(cards, clips):
    """Bind each preview to the exact source ranges chosen by the editor."""
    sources = {c["id"]: c for c in cards}
    rows = []
    for clip in clips:
        card = sources[clip["assetId"]]
        a, b = clip["startMs"], clip["endMs"]
        shots = [s for s in card["shots"] if s["startMs"] < b and s["endMs"] > a]
        shot = max(shots, key=lambda s: min(b, s["endMs"]) - max(a, s["startMs"]), default={})
        scene = " · ".join(str(shot[k]) for k in ("scale", "scene", "subject", "action") if shot.get(k))
        words = " ".join(l["text"] for l in card["lines"] if l["startMs"] < b and l["endMs"] > a)
        rows.append(dict(name=card.get("name", card["id"]), scene=scene or card.get("summary", "")[:160],
                         words=words[:240], use=shot.get("use", "")))
    return rows
