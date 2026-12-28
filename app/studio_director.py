"""Reference profiles and shooting plans. All suggestions are inert data."""

from __future__ import annotations

import re
from statistics import median

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from .studio_store import encode, key

DIMENSIONS = ("基调", "叙事", "节奏", "镜头组合", "景别运镜", "色彩", "转场", "声音", "字幕", "情绪曲线")


class StyleRules(BaseModel):
    model_config = ConfigDict(extra="forbid")
    averageMs: int = Field(3500, ge=150, le=600000)
    dimensions: dict[str, str]
    notes: str = Field("", max_length=2000)


def validate_rules(rules):
    if set(rules.dimensions) != set(DIMENSIONS) or any(len(s) > 500 for s in rules.dimensions.values()):
        raise HTTPException(422, "风格需包含十个维度，每项最多 500 字")
    return rules.model_dump()


def evidence(cards):
    return [
        {
            "id": c["id"],
            "summary": c.get("summary", ""),
            "mood": c.get("mood", ""),
            "speechEvents": sorted(
                {event for line in c.get("lines", []) for event in line.get("events", [])}
            ),
            "shots": [
                {
                    k: s.get(k)
                    for k in ("startMs", "scale", "action", "mood", "use", "camera", "light", "caption")
                }
                for s in sampled(c.get("shots", []), 16)
            ],
        }
        for c in cards
    ]


def sampled(rows, count):
    if len(rows) <= count:
        return rows
    return [rows[round(i * (len(rows) - 1) / (count - 1))] for i in range(count)]


def extract_style(cards, name, models, config):
    if not cards or any(c["kind"] != "reference" or not c.get("shots") for c in cards):
        raise HTTPException(409, "请选择分析完成的参考片")
    samples = [
        {
            "id": c["id"],
            "name": c["name"],
            "count": len(c["shots"]),
            "medianMs": c["medianMs"],
            "meanMs": round(c["durationMs"] / len(c["shots"])),
            "audio": c["audio"],
            "dialogueShare": round(
                min(1, sum(x["endMs"] - x["startMs"] for x in c.get("lines", [])) / c["durationMs"]), 2
            ),
            "times": [s["startMs"] for s in sampled(c["shots"], 20)],
        }
        for c in cards
    ]
    avg = min(600000, max(150, round(median(s["meanMs"] for s in samples))))
    dims = {k: "" for k in DIMENSIONS}
    dims["节奏"] = f"典型镜头时长约 {avg / 1000:.1f} 秒"
    notes = ""
    try:
        context = evidence(cards)
        for entry in context:
            entry["shots"] = sampled(entry["shots"], max(2, 48 // len(context)))
        data = models.ask(
            config,
            "归纳参考视频的共性和差异。仅给出原创拍摄和剪辑规则，不复述台词、音乐或文案。"
            "无证据的维度留空。输出格式 "
            + encode({"dimensions": dims, "notes": "样本差异和替代方案"})
            + encode(samples + context),
        )
        dims.update({k: str(v)[:500] for k, v in data["dimensions"].items() if k in dims and v})
        notes = str(data.get("notes") or "")[:2000]
    except (HTTPException, KeyError, AttributeError, TypeError):
        notes = "仅提取了本地可测量的节奏。其余维度可手动补充或配置模型后重新提取。"
    rules = validate_rules(StyleRules(averageMs=avg, dimensions=dims, notes=notes))
    return {"id": key(), "styleId": key(), "version": 1, "name": name, "samples": samples, "rules": rules}


def suggestions(cards, style):
    usable = [c for c in cards if c.get("shots")]
    if not usable:
        return ["尚无可分析镜头。可先填写创作目标，生成拍摄方案。"]
    shots = [s for c in usable for s in c["shots"]]
    result = [f"已覆盖 {len(usable)}/{len(cards)} 条原片 · {len(shots)} 个镜头"]
    if style:
        expected = style["rules"]["averageMs"]
        actual = median(c["medianMs"] for c in usable)
        if actual < expected * 0.75:
            result.append(f"现有镜头偏短，建议每条稳定录制至少 {expected / 1000 + 2:.1f} 秒，前后各留一秒。")
        detail = style["rules"]["dimensions"]["镜头组合"]
        if detail:
            result.append("参考风格的镜头搭配建议 · " + detail)
    if any(s.get("scale") for s in shots):
        for term, tip in (
            ("特写|近景", "补拍手部动作或主体细节，固定机位，留足完整动作。"),
            ("全景|远景|空镜", "补拍交代地点的全景，或用主体入画前的稳定画面替代。"),
        ):
            if not any(re.search(term, s.get("scale", "")) for s in shots):
                result.append("已识别镜头中未见对应景别。" + tip)
    else:
        result.append("景别资料不足，暂无法判断是否需要补拍特写或全景。")
    for card in usable:
        issue = next((s["exposure"] for s in card["shots"] if s.get("exposure")), "")
        if issue:
            result.append(f"{card['name']} 有{issue}画面，建议回看主体曝光，必要时锁定曝光后重拍。")
    return result[:8]


def match_items(items, cards):
    matches = []
    for item in items:
        if item.get("manual"):
            matches.append(item)
            continue
        candidates = []
        for card in cards:
            for s in card.get("shots", []):
                title = item["title"]
                text = " ".join(s.get(k, "") for k in ("subject", "action", "scene", "use", "scale"))
                overlap = sum(title[i : i + 2] in text for i in range(len(title) - 1))
                same = bool(item["scale"] and item["scale"] == s.get("scale"))
                if not overlap and not same:
                    continue
                issue = s.get("exposure") or s.get("quality") or ""
                if issue in ("无", "清晰", "正常", "良好"):
                    issue = ""
                candidates.append(
                    {
                        "assetId": card["id"],
                        "startMs": s["startMs"],
                        "endMs": s["endMs"],
                        "score": overlap + int(same),
                        "issue": issue,
                    }
                )
        candidates.sort(key=lambda x: (not x["issue"], x["score"]), reverse=True)
        status = "待拍"
        if candidates:
            best = candidates[0]
            status = "建议补拍" if best["issue"] else "已完成" if best["score"] >= 3 else "待复核"
        matches.append({**item, "matches": candidates[:3], "status": status})
    return matches


def shooting(project, cards, style, conditions, models, config):
    goal = project["brief"] or project["title"]
    constraints = {
        "goal": goal,
        "aspect": project["aspect"],
        "durationMs": project["targetMs"],
        "conditions": conditions,
        "style": style.get("rules"),
        "gaps": suggestions(cards, style),
    }
    template = {
        "title": "拍摄内容",
        "scale": "景别",
        "method": "构图、运镜、现场引导及验收标准",
        "seconds": 8,
        "priority": "必拍",
    }
    fallback = False
    try:
        result = models.ask(
            config,
            "用实际器材和时间为当前项目创作原创分镜，优先补足已有素材缺口。"
            "参考风格只用于拍摄手法。按拍摄顺序输出，seconds 为录制秒数。JSON 格式 "
            + encode({"items": [template]})
            + encode(constraints)
            + encode(evidence(cards))[:10000],
        )
        rows = result["items"]
        if (
            not isinstance(rows, list)
            or not rows
            or not all(isinstance(r, dict) and r.get("title") for r in rows)
        ):
            raise ValueError
    except (ValueError, KeyError, HTTPException):
        fallback = True
        dims = style.get("rules", {}).get("dimensions", {})
        rows = [
            {
                "title": (conditions.get("place") or "场地") + "环境",
                "scale": "全景",
                "method": "固定机位，等主体自然入画。" + dims.get("景别运镜", ""),
            },
            {
                "title": (conditions.get("subject") or "主体") + "主要动作",
                "scale": "中景",
                "method": "保持主体完整，记录与「" + goal[:80] + "」相关的动作或对白。",
                "seconds": 20,
            },
            {
                "title": "动作细节",
                "scale": "特写",
                "method": "靠近细节，锁定对焦。" + dims.get("镜头组合", ""),
            },
            {
                "title": "收尾画面",
                "scale": "远景",
                "method": "保持机位至动作结束后两秒。" + dims.get("情绪曲线", ""),
            },
        ]
    items = []
    for row in rows[:60]:
        item = {k: str(row.get(k) or "")[:320] for k in ("title", "method", "priority", "scale")}
        seconds = str(row.get("seconds", "8"))
        item.update(
            id=key(), seconds=min(3600, max(1, int(seconds))) if re.fullmatch(r"\d{1,4}", seconds) else 8
        )
        items.append(item)
    return {
        "id": key(),
        "project": project["id"],
        "conditions": conditions,
        "fallback": fallback,
        "revision": 1,
        "items": match_items(items, cards),
        "styleVersionId": style.get("id"),
    }
