"""Project workspace API. Existing /api/jobs and the single-source editor stay independent."""

from __future__ import annotations

import mimetypes
import shutil
from pathlib import Path
from types import SimpleNamespace
from typing import Literal

from fastapi import APIRouter, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, StrictInt

from . import media
from .studio_analysis import (
    ROLES,
    LocalProfile,
    Models,
    Profile,
    analyze,
    fingerprint,
    relations,
)
from .studio_director import (
    StyleRules,
    extract_style,
    match_items,
    shooting,
    suggestions,
    validate_rules,
)
from .studio_edit import conflict, ranges, render, review, timeline, validate
from .studio_store import StudioQueue, StudioStore, encode, key
from .studio_music import MOODS, dominant, import_track
from .studio_bridges import cut_context, direct_bridges
from .studio_continuity import PICKS, import_bridge, plan_cuts, stock_item, stock_search
from .studio_direction import accents, describe_clips, direct, summarize
from .studio_story import Rewrite, Story, write_story


class Project(BaseModel):
    title: str = Field(min_length=1, max_length=100)
    brief: str = Field("", max_length=2000)
    targetMs: int = Field(60000, ge=1000, le=7200000)
    aspect: Literal["9:16", "16:9", "1:1"] = "9:16"
    styleVersionId: str = ""
    revision: int = 0


class Batch(BaseModel):
    uploads: list[str] = Field(default_factory=list, max_length=200)
    assetIds: list[str] = Field(default_factory=list, max_length=200)


class Selection(BaseModel):
    policy: Literal["normal", "prefer", "ban", "must"] = "normal"
    startMs: int = 0
    endMs: int = 0
    exclude: list[tuple[int, int]] = Field(default_factory=list, max_length=100)
    summary: str | None = Field(None, max_length=2000)
    mood: str | None = Field(None, max_length=200)
    transcript: dict[int, str] = Field(default_factory=dict, max_length=5000)
    revision: int


class StyleInput(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    assetIds: list[str] = Field(min_length=1, max_length=30)


class StyleChange(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    rules: StyleRules


class Conditions(BaseModel):
    gear: str = Field("", max_length=300)
    place: str = Field("", max_length=300)
    subject: str = Field("", max_length=300)
    schedule: str = Field("", max_length=300)
    crew: str = Field("", max_length=200)


class ItemChange(BaseModel):
    status: Literal["待拍", "待复核", "建议补拍", "已完成", "自动匹配"]
    revision: int


class Cutaway(BaseModel):
    assetId: str
    startMs: int = Field(ge=0)
    endMs: int = Field(gt=0)
    leadMs: int = Field(0, ge=0, le=2000)


class Treatment(BaseModel):
    broll: Cutaway | None = None
    effect: Literal["none", "push", "punch", "crop", "dip", "warm", "cool", "blur"] = "none"
    bridgeId: str | None = Field(None, pattern="^[a-f0-9]{32}$")
    bridgeMs: int = Field(800, ge=300, le=2000)


class Clip(Treatment):
    assetId: str
    startMs: int
    endMs: int
    reason: str = Field("", max_length=200)


class ShotOrder(BaseModel):
    order: list[StrictInt] = Field(min_length=1, max_length=300)


class ShotEdit(BaseModel):
    index: StrictInt = Field(ge=0)
    startMs: StrictInt = Field(ge=0)
    endMs: StrictInt = Field(gt=0)
    reason: str | None = Field(None, max_length=200)


class OutlineInput(BaseModel):
    outline: str = Field(min_length=1, max_length=4000)


class EditInput(BaseModel):
    reviewCuts: bool = False
    outline: str = Field("", max_length=4000)
    music: str = Field("off", pattern="^(off|auto|[a-f0-9]{32})$")
    volume: int = Field(20, ge=1, le=100)
    goal: str = Field(min_length=1, max_length=3000)
    assetIds: list[str] | None = None
    decision: Literal["input", "style", ""] = ""
    clips: list[Clip] | None = Field(None, max_length=300)
    revision: int
    requestId: str = Field(default_factory=key, pattern="^[a-f0-9]{32}$")


def public_task(job):
    return {k: job[k] for k in ("id", "kind", "state", "message", "progress", "result") if k in job}


class Studio:
    def __init__(self, settings, uploads, vision, llm, make_vision, make_text, platform=None):
        self.store = StudioStore(settings.data_root / "studio")
        self.uploads = uploads
        self.models = Models(self.store, settings, vision, llm, make_vision, make_text)
        self.models.platform = platform
        self.settings = settings
        self.queue = StudioQueue(self.store, self.execute)
        self.router = routes(self)

    def source(self, asset):
        return self.store.root / "media" / asset["id"] / "source"

    def analysis_folder(self, analysis_id):
        return self.store.root / "analysis" / analysis_id

    def style(self, project):
        return self.store.get("style", project["styleVersionId"]) if project["styleVersionId"] else {}

    def card(self, asset, link=None):
        db = self.store
        card = dict(asset)
        if asset.get("analysisId"):
            card.update(db.get("analysis", asset["analysisId"]))
            card["id"] = asset["id"]
        if link:
            card["manualMood"] = link.get("mood")
            card.update({k: v for k, v in link.items() if k not in ("id", "assetId", "transcript")})
            anchors = set()
            for line in card.get("lines", []):
                anchor = f"{line['startMs']}-{line['endMs']}"
                anchors.add(anchor)
                if anchor in link.get("transcript", {}):
                    line["text"] = link["transcript"][anchor]
            if set(link.get("transcript", {})) - anchors:
                card.setdefault("warnings", []).append("对白时间已变化，有人工修正需要复核")
        card["task"] = public_task(db.get("task", asset["taskId"])) if asset.get("taskId") else {}
        return card

    def cards(self, project):
        return [
            self.card(self.store.get("asset", link["assetId"]), link)
            for link in reversed(self.store.items("link", project))
        ]

    def schedule_analysis(self, asset, project):
        db = self.store
        role = "style" if asset["kind"] == "reference" else "material"
        with db.lock:
            if asset.get("taskId"):
                current = db.get("task", asset["taskId"])
                if current["state"] in ("queued", "running"):
                    return current
            task = self.queue.create(
                "analysis", project, {"assetId": asset["id"]}, self.models.snapshot(role)
            )
            db.update("asset", asset["id"], {"taskId": task["id"]})
            return task

    def ingest(self, session, kind, project):
        db = self.store
        with db.lock:
            prior = db.get("receipt", session, {})
            if prior:
                if prior["kind"] != kind:
                    raise HTTPException(409, "上传用途不可变更")
                return db.get("asset", prior["assetId"])
            meta = self.uploads.get(session)
            ext = Path(meta["filename"]).suffix.lower()
            if ext not in (".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi"):
                raise HTTPException(422, "仅支持视频素材")
            tmp = db.root / "media" / key()
            tmp.parent.mkdir(exist_ok=True)
            file = self.uploads.consume(session, tmp)
            id = kind + "_" + file.sha256
            asset = db.get("asset", id, {})
            if not asset:
                asset = {"id": id, "kind": kind, "name": file.filename, "size": file.size, "ext": ext}
            dest = self.source(asset)
            dest.parent.mkdir(exist_ok=True)
            if dest.is_file():
                tmp.unlink()  # Only our redundant staging copy, never the original.
            else:
                tmp.replace(dest)
            if not db.get("asset", id, {}):
                db.put("asset", asset, kind)
            db.put("receipt", {"id": session, "assetId": id, "kind": kind})
            role = "style" if kind == "reference" else "material"
            if not asset.get("analysisId") or asset.get("signature") != fingerprint(
                self.models.snapshot(role)
            ):
                self.schedule_analysis(asset, project)
            return db.get("asset", id)

    def execute(self, job, progress):
        db, payload, config = self.store, job["payload"], job["config"]
        id, p = job["id"], job["project"]
        if job["kind"] == "analysis":
            asset = db.get("asset", payload["assetId"])
            result = analyze(
                asset, self.source(asset), self.analysis_folder(id), self.models, config, progress
            )
            with db.lock:
                progress(95, "保存信息卡")
                db.put("analysis", {**result, "id": id}, asset["id"])
                db.update("asset", asset["id"], {"analysisId": id, "signature": fingerprint(config)})
            return {"assetId": asset["id"]}
        if job["kind"] == "style":
            progress(25, "对照参考片与镜头节奏")
            cards = [self.card(db.get("asset", i)) for i in payload["assetIds"]]
            style = extract_style(cards, payload["name"], self.models, config)
            progress(95, "保存风格")
            db.put("style", {**style, "id": id, "styleId": id}, id)
            return {"styleVersionId": id}
        project, cards = payload["project"], payload["cards"]
        style = self.style(project)
        if job["kind"] == "story":
            progress(8, "故事导演 · 阅读原片信息卡与对白")
            draft = write_story(payload, style, self.models, config, progress)
            progress(96, "保存故事，等待确认")
            db.put("story", dict(id=id, project=p, revision=project["revision"], goal=payload["goal"],
                                 assetIds=[c["id"] for c in cards], mode=payload["music"],
                                 sources={c["id"]: [c.get("analysisId"), c.get("revision")] for c in cards},
                                 volume=payload["volume"], draft=draft.model_dump()), p)
            return {"storyId": id}
        if job["kind"] == "shooting":
            progress(25, "整理分镜与素材缺口")
            plan = shooting(project, cards, style, payload["conditions"], self.models, config)
            progress(95, "保存拍摄清单")
            db.put("plan", {**plan, "id": id}, p)
            return {"planId": id}
        progress(8, "核对选材与风格")
        approved = payload.get("approved") or {}
        clips = approved.get("clips", payload["clips"])
        model_plan = approved.get("modelPlan", False)
        direction = approved.get("direction")
        track = approved.get("track")
        tools = SimpleNamespace(**config["tools"])
        mode = payload.get("music", "off")
        tracks = payload.get("tracks", [])
        revision = payload.get("outlineRevision")

        def choose(mood):
            return next((t for t in tracks if
                         (mode == "auto" and t["mood"] == mood) or t["id"] == mode), None)

        def soundtrack(mood):
            nonlocal track
            track = choose(mood)
            if not track:
                return [], None
            progress(14, "分析配乐重音与能量变化")
            return accents(tools.ffmpeg, db.root / "music" / (track["id"] + ".flac"),
                           track["durationMs"], project["targetMs"])

        def director(spans, pace):
            nonlocal direction
            progress(10, "剪辑导演 · 匹配画面、对白和分段节奏")
            direction = direct(cards, spans, project, (style or {}).get("rules"), payload["goal"],
                               payload["decision"], pace, self.models, config, soundtrack, revision)
            progress(17, "根据导演方案编排镜头")
            return direction

        fixed = payload.get("fixedBoard") if job["kind"] == "storyboard" else None
        if fixed:
            clips = fixed["clips"]
            direction = fixed.get("direction")
            model_plan = fixed.get("modelPlan", False)
            track = fixed.get("track")
        if clips is None:
            clips, model_plan = timeline(
                cards, project, style, payload["goal"], payload["decision"], self.models, config,
                director if job["kind"] == "storyboard" or payload.get("globalDirector") else None,
                revision,
            )
            if direction:
                summarize(direction, clips)
        paths = {}
        for card in cards:
            original = db.get("asset", card["id"])
            if original["kind"] != "original" or not db.get("link", p + "_" + card["id"], {}):
                raise HTTPException(422, "只能使用当前项目的原片")
            paths[card["id"]] = self.source(original)
        folder = db.root / "renders" / id
        mood = dominant(cards, clips)
        if not approved and not track and not (fixed and "track" in fixed):
            track = choose(mood)
        if job["kind"] == "storyboard":
            progress(52, "整理分镜，检查跳切与对白")
            descriptions = describe_clips(cards, clips)
            outline = (fixed or {}).get("outline") or (revision or {}).get("outline") or (direction or {}).get("outline")
            if not outline:
                parts = [payload["goal"]]
                if direction and direction["source"] == "AI 导演":
                    parts = [direction["concept"]] + [f'{s["name"]}：{s["focus"]}' for s in direction["phases"]]
                else:
                    indices = sorted({0, len(clips)//2, len(clips)-1})
                    for i in indices:
                        row = descriptions[i]
                        cue = "开场" if i == 0 else "收尾" if i == len(clips)-1 else "随后"
                        parts.append(f'{cue}用{row["scene"] or row["name"]}。')
                outline = "\n\n".join(parts)[:4000]
            board = dict(id=id, project=p, revision=project["revision"], goal=payload["goal"],
                         storyId=payload.get("storyId"), story=payload.get("story"),
                         clips=clips, descriptions=descriptions, outline=outline, brief=project.get("brief", ""),
                         parentBoardId=(fixed or {}).get("id") or (revision or {}).get("parentBoardId"),
                         direction=direction, track=track, modelPlan=model_plan, manualCuts=bool(fixed and fixed.get("manualCuts")),
                         mode=mode, volume=payload["volume"], style=style.get("name"),
                         assetIds=[c["id"] for c in cards], renderId=key())
            direct_bridges(board, cards, self.models, config, progress, revision)
            progress(96, "保存导演补镜方案，等待确认")
            db.put("storyboard", board, p)
            return {"storyboardId": id}
        music = None
        if track:
            music = {"path": db.root / "music" / (track["id"] + ".flac"), "volume": payload["volume"]}
        duration = render(tools, cards, clips, paths, project, folder, progress, music)
        progress(90, "检查成片")
        notes = review(clips, style, duration, project["targetMs"])
        if (approved or payload.get("globalDirector")) and payload["clips"] is None and not direction:
            notes.append("未分段规划：一镜到底、全部必用或可编排时间不足 2 秒。")
        if mode == "auto" and not track:
            notes.append(f"未找到匹配的配乐（{mood or '情绪未识别'}），本版保留原声。可导入或指定音乐后生成新版本。")
        if style:
            try:
                samples = media.extract_frames_at_times(
                    folder / "review.mp4",
                    folder / "qc",
                    [duration * f / 1000 for f in (0.1, 0.35, 0.6, 0.9)],
                    ffmpeg=tools.ffmpeg,
                )
                sheet = media.create_contact_sheet(
                    samples, folder / "review.jpg", columns=2, preserve_frame=True
                )
                qc = self.models.ask(
                    payload["reviewConfig"],
                    "对照目标评价画面氛围、景别组合和情绪变化。"
                    '引用可见时间码，给出一条改进建议。返回 {"comment":"..."}。' + encode(style["rules"]),
                    sheet,
                )
                notes.append("模型抽检 · " + str(qc["comment"])[:500])
            except (HTTPException, media.MediaError, ValueError, OSError, KeyError, TypeError):
                notes.append("视觉复核不可用，请人工确认风格和内容。")
        if payload["clips"] is None and not model_plan:
            notes.append("按本地选材规则生成，未验证自然语言要求，请人工审片。")
        progress(98, "保存版本")
        db.put(
            "edit",
            {
                "id": id,
                "clips": clips,
                "durationMs": duration,
                "soundtrack": {"mood": mood, "mode": mode, "track": track, "volume": payload.get("volume", 20)},
                "goal": payload["goal"],
                "style": style.get("name"),
                "styleVersionId": style.get("id"),
                "project": p,
                "findings": notes,
                "modelPlan": model_plan,
                "direction": direction,
                "storyboardId": approved.get("id"),
                "storyId": approved.get("storyId"),
                "assetIds": [c["id"] for c in cards],
                "outline": approved.get("outline") or payload.get("manualOutline"),
                "planner": "手动精剪"
                if payload["clips"] is not None
                else "Agent"
                if model_plan and config.get("agent")
                else "LLM"
                if model_plan
                else "本地",
            },
            p,
        )
        return {"editId": id}


def routes(studio):
    api = APIRouter(prefix="/api/v2", tags=["studio"])
    db, queue, models = studio.store, studio.queue, studio.models

    def require_style(body):
        if body.styleVersionId:
            db.get("style", body.styleVersionId)

    @api.get("/projects")
    def projects():
        return db.items("project")

    @api.post("/projects", status_code=201)
    def create(body: Project):
        require_style(body)
        return db.put("project", {**body.model_dump(), "id": key(), "revision": 1})

    @api.patch("/projects/{p}")
    def save(p: str, body: Project):
        require_style(body)
        return db.update("project", p, body.model_dump(exclude={"revision"}), body.revision)

    @api.get("/projects/{p}")
    def workspace(p: str):
        project = db.get("project", p)
        cards = studio.cards(p)
        plans = db.items("plan", p)
        for plan in plans:
            plan["items"] = match_items(plan["items"], cards)
        return {
            "project": project,
            "cards": cards,
            "relations": relations(cards),
            "bridges": db.items("bridge", p),
            "stockPicks": {k: stock_item(*v) for k, v in PICKS.items()},
            "music": db.items("music", p),
            "moods": {name: value[0] for name, value in MOODS.items()},
            "suggestedMood": dominant(cards, [
                {"assetId": c["id"], "startMs": a, "endMs": b}
                for c in cards if c.get("policy") != "ban" and c.get("durationMs")
                for a, b in ranges(c)
            ]),
            "plans": plans,
            "stories": [s for s in db.items("story", p)[:10]
                        if db.get("task", s["id"], {}).get("state") == "done"],
            "storyboards": [b for b in db.items("storyboard", p)[:5]
                            if db.get("task", b.get("sourceTaskId", b["id"]), {}).get("state") == "done"],
            "suggestions": suggestions(cards, studio.style(project)),
            "edits": db.items("edit", p),
            "tasks": [public_task(t) for t in db.items("task", p) if t["kind"] != "analysis"][:20],
        }

    @api.get("/assets")
    def library():
        return [{"id": a["id"], "name": a["name"], "size": a["size"]} for a in db.items("asset", "original")]

    @api.get("/projects/{p}/assets")
    def assets(p: str, q: str = ""):
        db.get("project", p)
        return [c for c in studio.cards(p) if q.lower() in encode(c).lower()]

    @api.post("/projects/{p}/batches", status_code=202)
    def batch(p: str, body: Batch):
        db.get("project", p)
        batch_id = key()
        added = []
        for asset in [db.get("asset", i) for i in body.assetIds] + [
            studio.ingest(session, "original", p) for session in body.uploads
        ]:
            if asset["kind"] != "original":
                raise HTTPException(422, "参考片不能加入项目素材")
            with db.lock:
                id = p + "_" + asset["id"]
                if not db.get("link", id, {}):
                    db.put(
                        "link",
                        {
                            "id": id,
                            "assetId": asset["id"],
                            "batchId": batch_id,
                            "policy": "normal",
                            "revision": 1,
                        },
                        p,
                    )
            added.append(asset["id"])
        return {"batchId": batch_id, "assetIds": added}

    @api.patch("/projects/{p}/assets/{id}")
    def select(p: str, id: str, body: Selection):
        link = db.get("link", p + "_" + id)
        card = studio.card(db.get("asset", link["assetId"]))
        if not card.get("durationMs"):
            raise HTTPException(409, "尚未完成媒体分析")
        changes = body.model_dump(exclude={"revision"}, exclude_none=True)
        corrected = dict(link.get("transcript", {}))
        for index, text in body.transcript.items():
            if not 0 <= index < len(card["lines"]) or len(text) > 5000:
                raise HTTPException(422, "对白区间或文本无效")
            line = card["lines"][index]
            anchor = f"{line['startMs']}-{line['endMs']}"
            if text == line["text"]:
                corrected.pop(anchor, None)
            else:
                corrected[anchor] = text
        changes["transcript"] = corrected
        for field in ("mood", "summary"):
            if field not in link and changes.get(field) == card.get(field):
                changes.pop(field, None)
        ranges({**card, **changes})
        return db.update("link", link["id"], changes, body.revision)

    @api.get("/assets/{id}/analysis")
    def analysis(id: str):
        return studio.card(db.get("asset", id))

    @api.post("/assets/{id}/reanalyze", status_code=202)
    def reanalyze(id: str):
        with db.lock:
            return public_task(studio.schedule_analysis(db.get("asset", id), ""))

    @api.get("/assets/{id}/media")
    def source(id: str):
        asset = db.get("asset", id)
        return FileResponse(
            studio.source(asset), media_type=mimetypes.guess_type("video" + asset["ext"])[0] or "video/mp4"
        )

    @api.get("/assets/{id}/cover")
    def cover(id: str):
        asset = db.get("asset", id)
        if not asset.get("analysisId"):
            raise HTTPException(404, "缩略图尚未就绪")
        return FileResponse(studio.analysis_folder(asset["analysisId"]) / "cover.jpg")

    @api.get("/styles")
    def styles():
        return {
            "styles": db.items("style"),
            "references": [studio.card(a) for a in db.items("asset", "reference")],
            "tasks": [public_task(t) for t in db.items("task", "") if t["kind"] == "style"][:10],
        }

    @api.post("/references", status_code=202)
    def references(body: Batch):
        return [studio.ingest(i, "reference", "")["id"] for i in body.uploads]

    @api.post("/styles/extract", status_code=202)
    def extract(body: StyleInput):
        for i in body.assetIds:
            asset = db.get("asset", i)
            if asset["kind"] != "reference" or not asset.get("analysisId"):
                raise HTTPException(409, "请选择分析完成的参考片")
        return public_task(queue.create("style", "", body.model_dump(), models.snapshot("style")))

    @api.post("/styles/{id}/versions", status_code=201)
    def version(id: str, body: StyleChange):
        with db.lock:
            base = db.get("style", id)
            family = base["styleId"]
            return db.put(
                "style",
                {
                    **base,
                    "name": body.name,
                    "rules": validate_rules(body.rules),
                    "id": key(),
                    "version": len(db.items("style", family)) + 1,
                },
                family,
            )

    @api.get("/projects/{p}/suggestions")
    def tips(p: str):
        return suggestions(studio.cards(p), studio.style(db.get("project", p)))

    @api.post("/projects/{p}/shooting-plans", status_code=202)
    def shoot(p: str, body: Conditions):
        project = db.get("project", p)
        db.put("defaults", {"id": "gear", "gear": body.gear, "crew": body.crew})
        payload = {"project": project, "conditions": body.model_dump(), "cards": studio.cards(p)}
        return public_task(queue.create("shooting", p, payload, models.snapshot("shooting")))

    @api.post("/projects/{p}/copy-plan/{id}")
    def copy_plan(p: str, id: str):
        db.get("project", p)
        plan = db.get("plan", id)
        items = [
            {**item, "id": key(), "matches": [], "manual": False, "status": "待拍"} for item in plan["items"]
        ]
        return db.put("plan", {**plan, "project": p, "id": key(), "revision": 1, "items": items}, p)

    @api.patch("/shooting-plans/{id}/items/{item_id}")
    def mark(id: str, item_id: str, body: ItemChange):
        plan = db.get("plan", id)
        for item in plan["items"]:
            if item["id"] == item_id:
                item.update(manual=body.status != "自动匹配", status=body.status)
                return db.update("plan", id, {"items": plan["items"]}, body.revision)
        raise HTTPException(404, "分镜不存在")

    @api.get("/stock")
    def search_stock(q: str):
        if not 1 <= len(q.strip()) <= 60:
            raise HTTPException(422, "搜索词应为 1 至 60 字")
        return stock_search(query=q.strip())

    @api.post("/projects/{p}/bridges")
    def upload_bridge(p: str, file: UploadFile):
        return import_bridge(db, p, studio.settings.ffmpeg, file=file)

    @api.post("/projects/{p}/bridges/{stock}")
    def download_bridge(p: str, stock: str):
        if stock not in PICKS and not (stock.isdecimal() and len(stock) <= 12):
            raise HTTPException(422, "无效的素材编号")
        return import_bridge(db, p, studio.settings.ffmpeg, stock=stock)

    @api.get("/projects/{p}/bridges/{bid}")
    def preview_bridge(p: str, bid: str):
        if db.get("bridge", bid)["project"] != p:
            raise HTTPException(404, "项目中没有这段空镜")
        return FileResponse(db.root / "bridges" / (bid + ".mp4"), media_type="video/mp4")

    def check_bridges(p, clips):
        for c in clips:
            bid = c.get("bridgeId")
            if bid and (db.get("bridge", bid)["project"] != p or
                        not (db.root / "bridges" / (bid + ".mp4")).is_file()):
                raise HTTPException(422, "请重新选择本项目的空镜")

    @api.post("/projects/{p}/music", status_code=201)
    def upload_music(p: str, mood: str, file: UploadFile):
        db.get("project", p)
        return import_track(db, p, file, mood, studio.settings.ffmpeg)

    @api.get("/projects/{p}/music/{track_id}")
    def preview_music(p: str, track_id: str):
        if not any(t["id"] == track_id for t in db.items("music", p)):
            raise HTTPException(404, "项目中没有这首音乐")
        return FileResponse(db.root / "music" / (track_id + ".flac"), media_type="audio/flac")

    @api.post("/projects/{p}/stories", status_code=202)
    def story(p: str, body: EditInput):
        if body.clips is not None or body.reviewCuts:
            raise HTTPException(422, "故事导演只接受原片和创作要求")
        return edit(p, body)

    @api.post("/projects/{p}/storyboards", status_code=202)
    def storyboard(p: str, body: EditInput):
        if body.clips is not None and not body.reviewCuts:
            raise HTTPException(422, "导演规划只接受素材选择和创作要求")
        return edit(p, body)

    @api.post("/projects/{p}/edits", status_code=202)
    def edit(p: str, body: EditInput):
        project = db.get("project", p)
        if project["revision"] != body.revision:
            raise HTTPException(409, "项目已更新，请重新确认")
        style = studio.style(project)
        if not body.decision and conflict(body.goal, style) and body.clips is None:
            raise HTTPException(
                409, {"code": "style_conflict", "message": "本次要求与所选风格冲突，请选择优先级"}
            )
        available = {c["id"]: c for c in studio.cards(p)}
        ids = list(available) if body.assetIds is None else body.assetIds
        if not set(ids).issubset(available):
            raise HTTPException(422, "含有项目外素材")
        if any(c["policy"] == "must" and i not in ids for i, c in available.items()):
            raise HTTPException(409, "请勾选全部必用片段")
        cards = [c for i, c in available.items() if i in ids and c["policy"] != "ban"]
        if not cards or any(not c.get("shots") for c in cards):
            raise HTTPException(409, "请先选择已有分析结果的原片，或明确跳过未完成项")
        required = 0
        for c in cards:
            for a, b in ranges(c):
                if c["policy"] == "must":
                    required += b - a
        if required > project["targetMs"]:
            raise HTTPException(409, "必用片段过长，请缩小选段或增加时长")
        tracks = db.items("music", p) if body.music != "off" else []
        if body.music not in ("auto", "off") and not any(t["id"] == body.music for t in tracks):
            raise HTTPException(422, "请选择本项目中的音乐")
        payload = {
            "project": project,
            "cards": cards,
            "music": body.music,
            "tracks": tracks,
            "volume": body.volume,
            "goal": body.goal,
            "decision": body.decision,
            "clips": None,
        }
        if body.clips is None:
            return public_task(queue.create("story", p, payload, models.snapshot("editing"), body.requestId))
        payload["reviewConfig"] = models.snapshot("review")
        payload["manualOutline"] = body.outline
        payload["clips"] = [c.model_dump() for c in body.clips]
        check_bridges(p, payload["clips"])
        validate(cards, payload["clips"], project["targetMs"])
        if body.reviewCuts:
            for clip in payload["clips"]:
                clip["analysisId"] = available[clip["assetId"]]["analysisId"]
            payload["fixedBoard"] = dict(clips=payload["clips"], outline=body.outline or body.goal, manualCuts=True)
            payload["clips"] = None
        kind = "storyboard" if payload["clips"] is None else "edit"
        return public_task(queue.create(kind, p, payload, models.snapshot("editing"), body.requestId))

    def checked_board(p, id):
        board = db.get("storyboard", id)
        job = db.get("task", board.get("sourceTaskId", id))
        if board["project"] != p or job["kind"] != "storyboard" or job["state"] != "done":
            raise HTTPException(409, "该导演方案不可用")
        return board, job

    def check_sources(p, board, payload):
        current = {c["id"]: c for c in studio.cards(p)}
        if (db.get("project", p) != payload["project"]
                or any(current.get(c["id"]) != c for c in payload["cards"])
                or any(c["policy"] == "must" and c["id"] not in board["assetIds"]
                       for c in current.values())):
            raise HTTPException(409, "项目或素材已变更，请回到素材工作区重新生成故事")

    def story_payload(p, id):
        story = db.get("story", id)
        task = db.get("task", id)
        if story["project"] != p or task["kind"] != "story" or task["state"] != "done":
            raise HTTPException(409, "该故事不可用，请先完成故事创作")
        check_sources(p, story, task["payload"])
        return task["payload"]

    @api.post("/projects/{p}/stories/{id}/rewrite", status_code=202)
    def rewrite_story(p: str, id: str, body: Rewrite):
        with db.lock:
            payload = story_payload(p, id)
            if not body.feedback.strip():
                raise HTTPException(422, "请填写改写要求")
            return public_task(queue.create("story", p, {**payload, "rewrite": body.model_dump()},
                                            models.snapshot("editing")))

    @api.post("/projects/{p}/stories/{id}/confirm", status_code=202)
    def confirm_story(p: str, id: str, body: Story):
        with db.lock:
            payload = story_payload(p, id)
            payload.pop("rewrite", None)
            approved = body.model_dump()
            revision = dict(outline=body.narrative(), story=approved)
            payload.update(storyId=id, story=approved, outlineRevision=revision,
                           reviewConfig=models.snapshot("review"))
            return public_task(queue.create("storyboard", p, payload, models.snapshot("editing")))

    @api.post("/projects/{p}/storyboards/{id}/order", status_code=201)
    def reorder(p: str, id: str, body: ShotOrder):
        with db.lock:
            board, job = checked_board(p, id)
            payload = job["payload"]
            check_sources(p, board, payload)
            indices = list(range(len(board["clips"])))
            if sorted(body.order) != indices:
                raise HTTPException(422, "镜头必须完整且不能重复")
            locked = {c["id"] for c in payload["cards"] if c["policy"] == "must"}
            if any(i != j and board["clips"][i]["assetId"] in locked
                   for i, j in enumerate(body.order)):
                raise HTTPException(409, "必用片头已锁定，请先调整选材规则")
            if body.order == indices:
                return board
            clips = [board["clips"][i] for i in body.order]
            # An entrance transition belongs to a pair, not to the moved shot alone.
            for pos, index in enumerate(body.order):
                previous = body.order[pos-1] if pos else -1
                if previous != index-1:
                    clip = clips[pos]
                    clip.pop("broll", None)
                    if clip.get("bridgeId"):
                        clip["bridgeId"] = None
                    if clip.get("effect") in ("dip", "blur", "punch"):
                        clip["effect"] = "none"
            validate(payload["cards"], clips, payload["project"]["targetMs"])
            if board.get("direction"):
                summarize(board["direction"], clips)
            # Keep the immutable planning snapshot, including the approved soundtrack.
            new = dict(board, id=key(), renderId=key(), parentBoardId=id, sourceTaskId=job["id"],
                       clips=clips, descriptions=[board["descriptions"][i] for i in body.order])
            new.pop("bridgeReview", None)
            plan_cuts(new, payload["cards"])
            for pos, index in enumerate(body.order):
                if clips[pos].get("broll"):
                    new["continuity"][pos] = board["continuity"][index]
            return db.put("storyboard", new, p)

    @api.post("/projects/{p}/storyboards/{id}/shot", status_code=201)
    def edit_shot(p: str, id: str, body: ShotEdit):
        with db.lock:
            board, job = checked_board(p, id)
            payload = job["payload"]
            check_sources(p, board, payload)
            clips, i = board["clips"], body.index
            if i >= len(clips):
                raise HTTPException(422, "该分镜不存在")
            sources = {c["id"]: c for c in payload["cards"]}
            clip = clips[i]
            if sources[clip["assetId"]]["policy"] == "must":
                raise HTTPException(409, "必用镜头已锁定")
            trimmed = (clip["startMs"], clip["endMs"]) != (body.startMs, body.endMs)
            if not trimmed and (body.reason is None or body.reason == clip.get("reason", "")):
                return board
            clip.update(startMs=body.startMs, endMs=body.endMs)
            if body.reason is not None:
                clip["reason"] = body.reason
            validate(payload["cards"], clips, payload["project"]["targetMs"])
            check_bridges(p, clips)
            if trimmed:
                board["descriptions"][i] = describe_clips(payload["cards"], [clip])[0]
                if board.get("direction"):
                    summarize(board["direction"], clips)
                # Only the two adjoining cuts can have changed dialogue or gaps.
                notes = board.get("continuity", [])
                for pos in (i, i + 1):
                    if not 0 < pos < len(notes):
                        continue
                    context = cut_context(pos, board, sources)
                    notes[pos].update(before=context["before"]["words"], after=context["after"]["words"],
                                      gapMs=context.get("gapMs"), skipped=context.get("skipped", ""))
                board.pop("bridgeReview", None)
            new = dict(board, id=key(), renderId=key(), parentBoardId=id,
                       sourceTaskId=job["id"], manualCuts=True)
            return db.put("storyboard", new, p)

    @api.post("/projects/{p}/storyboards/{id}/effects", status_code=201)
    def effects(p: str, id: str, body: list[Treatment]):
        with db.lock:
            board, job = checked_board(p, id)
            check_sources(p, board, job["payload"])
            if len(body) != len(board["clips"]):
                raise HTTPException(422, "请重新核对镜头数量")
            clips = [dict(c, **fx.model_dump()) for c, fx in zip(board["clips"], body)]
            for i, clip in enumerate(clips):
                if clip.get("broll") and clip["broll"] != board["continuity"][i].get("match"):
                    raise HTTPException(422, "补镜与本版导演建议不一致")
            validate(job["payload"]["cards"], clips, job["payload"]["project"]["targetMs"])
            check_bridges(p, clips)
            new = dict(board, clips=clips, id=key(), renderId=key(), parentBoardId=id,
                       sourceTaskId=job["id"], customized=True)
            return db.put("storyboard", new, p)

    @api.post("/projects/{p}/storyboards/{id}/connect", status_code=202)
    def connect_cuts(p: str, id: str):
        with db.lock:
            board, job = checked_board(p, id)
            check_sources(p, board, job["payload"])
            fixed = {k: board.get(k) for k in ("id", "clips", "direction", "outline", "modelPlan", "track", "manualCuts")}
            updated = {**job["payload"], "fixedBoard": fixed, "reviewConfig": models.snapshot("review")}
            return public_task(queue.create("storyboard", p, updated, models.snapshot("editing")))

    @api.post("/projects/{p}/storyboards/{id}/revise", status_code=202)
    def revise(p: str, id: str, body: OutlineInput):
        with db.lock:
            board, job = checked_board(p, id)
            payload = job["payload"]
            check_sources(p, board, payload)
            outline = body.outline.strip()
            if not outline or outline == (board.get("outline") or "").strip():
                raise HTTPException(422, "请先修改故事大纲")
            if all(c["policy"] == "must" for c in payload["cards"]):
                raise HTTPException(409, "全部素材已锁定为必用片头，请先调整选材规则")
            previous = [dict(name=r["name"], startMs=c["startMs"], endMs=c["endMs"],
                             scene=r["scene"][:80]) for c, r in zip(board["clips"], board["descriptions"])]
            revision = dict(outline=outline, previousClips=previous, parentBoardId=id)
            updated = {**payload, "outlineRevision": revision, "decision": "input",
                       "reviewConfig": models.snapshot("review")}
            updated.pop("fixedBoard", None)
            return public_task(queue.create("storyboard", p, updated, models.snapshot("editing")))

    @api.post("/projects/{p}/storyboards/{id}/confirm", status_code=202)
    def confirm(p: str, id: str):
        with db.lock:
            board, job = checked_board(p, id)
            render_id = board["renderId"]
            existing = db.get("task", render_id, {})
            if existing:
                return public_task(existing)
            payload = job["payload"]
            check_sources(p, board, payload)
            check_bridges(p, board["clips"])
            validate(payload["cards"], board["clips"], payload["project"]["targetMs"])
            return public_task(queue.create("edit", p, {**payload, "approved": board},
                                            job["config"], render_id))

    @api.get("/edits/{id}/review")
    def findings(id: str):
        return db.get("edit", id)

    @api.get("/edits/{id}/media")
    def preview(id: str, download: bool = False, subtitles: bool = False):
        db.get("edit", id)
        file = "subtitles.vtt" if subtitles else "review.mp4"
        return FileResponse(
            db.root / "renders" / id / file,
            media_type="text/vtt" if subtitles else "video/mp4",
            filename=f"HeVideo-{id[:8]}{Path(file).suffix}" if download else None,
        )

    @api.get("/tasks/{id}")
    def task(id: str):
        return public_task(db.get("task", id))

    @api.post("/tasks/{id}/cancel")
    def cancel(id: str):
        with db.lock:
            t = db.get("task", id)
            if t["state"] not in ("queued", "running"):
                raise HTTPException(409, "任务已经结束")
            return public_task(db.update("task", id, {"state": "cancelled", "message": "已取消"}))

    @api.post("/tasks/{id}/retry", status_code=202)
    def retry(id: str):
        with db.lock:
            t = db.get("task", id)
            if t["state"] not in ("failed", "cancelled"):
                raise HTTPException(409, "任务未失败")
            if t["kind"] == "analysis":
                return reanalyze(t["payload"]["assetId"])
            return public_task(
                queue.create(t["kind"], t["project"], t["payload"], models.snapshot(t["config"]["role"]))
            )

    @api.get("/settings/effective")
    def effective():
        config = {}
        for role in ROLES:
            cfg = models.snapshot(role)
            v, t = cfg["visionConfig"], cfg["llmConfig"]
            config[role] = {
                "options": cfg["options"],
                "vision": v["model"],
                "text": t.get("model") or (v["model"] if t["mode"] == "reuse_vision" else ""),
                "provider": v["provider"],
                "textProvider": t.get("provider", v["provider"]),
            }
        active = models.snapshot("material")
        return {
            "roles": config,
            "local": active["local"],
            "gear": db.get("defaults", "gear", {}),
            "agent": bool(models.agent_identity()),
            "ffmpeg": bool(shutil.which(active["tools"]["ffmpeg"])),
            "ffprobe": bool(shutil.which(active["tools"]["ffprobe"])),
        }

    @api.put("/settings/local")
    def local(body: LocalProfile):
        return db.put("profile", dict(id="local", **body.model_dump()))

    @api.put("/settings/roles/{role}")
    def save_role(role: str, body: Profile):
        if role not in ROLES:
            raise HTTPException(422, "模型职责不存在")
        return db.put("profile", dict(id=role, **body.model_dump()))

    @api.post("/settings/probe/{role}")
    def probe(role: str):
        if role not in ROLES:
            raise HTTPException(422, "模型职责不存在")
        import tempfile

        from PIL import Image

        cfg = models.snapshot(role)
        results = {}
        with tempfile.TemporaryDirectory(dir=db.root) as tmp:
            image = Path(tmp) / "test.jpg"
            Image.new("RGB", (100, 100), (230, 20, 10)).save(image)
            for label, frame in (("vision", image), ("text", None)):
                try:
                    prompt = (
                        '返回 {"ok":true}' if not frame else '判断图片是否为红色，返回 {"ok":true或false}'
                    )
                    results[label] = models.ask(cfg, prompt, frame).get("ok") is True
                except HTTPException:
                    results[label] = False
        return results

    return api
