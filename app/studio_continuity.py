"""Continuity notes and non-destructive visual treatments for Studio."""
import html
import re
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import quote

import httpx
from fastapi import HTTPException

from . import media
from .studio_store import key


TOPICS = [
    ("花|草|园|树|林", "花瓣或树叶随风摆动的近景，顺着人物的运动方向切回", "flowers"),
    ("湖|水|海|河|雨", "波纹或倒影，用相近的色彩接下一镜", "water"),
    ("茶|咖啡|餐|杯", "杯口热气或放杯的手部特写，在动作落点切回", "coffee"),
    ("街|车|城市|建筑", "路人或车辆经过前景，利用遮挡换场", "street"),
    ("日落|黄昏|夕阳", "日落远景，交代时间变化", "sunset"),
]
COMMONS = "https://commons.wikimedia.org/"
UPLOAD = "https://upload.wikimedia.org/wikipedia/commons/"
PICKS = {
    "flowers": ("https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4",
                "花朵特写 · MDN", "https://github.com/mdn/interactive-examples/tree/main/live-examples/media/cc0-videos"),
    "clouds": ("2/2d/Flight_over_clouds.webm", "云层延时 · 竖屏"),
    "sunset": ("2/27/Golden_sunset_filmed_in_January.webm", "金色落日 · 横屏"),
}


def plan_cuts(board, cards):
    sources = {c["id"]: c for c in cards}
    direction = board.get("direction") or {}
    phases = direction.get("phases", [])
    brief = board.get("outline") or board["goal"]
    last = -5000
    rows = board["descriptions"]
    notes = []
    for i, c in enumerate(board["clips"]):
        a, b, t = c["startMs"], c["endMs"], c["timelineStartMs"]
        prev = board["clips"][i-1] if i else None
        same = prev and prev["assetId"] == c["assetId"]
        phase = next((g for g in phases if g["startMs"] <= t < g["endMs"]), {})
        beat = any(abs(t-x) <= 60 for x in direction.get("accentCutsMs", []))
        context = rows[i]["scene"] + (rows[i-1]["scene"] if i else "")
        tip, term = next(((tip, term) for s in (context, brief) for pattern, tip, term in TOPICS
                          if re.search(pattern, s)), ("同地点的环境远景，跨时段时可用云层延时", "clouds"))
        fx = "none"
        if sources[c["assetId"]].get("policy") == "must":
            why = "必用镜头，保留原画面"
        elif same and abs(prev["endMs"] - a) <= 80:
            why = "原片动作连续，直接接上"
        elif rows[i]["words"] or (i and rows[i-1]["words"]):
            why = "对白附近保留人物表情，跳切时可用无声细节遮挡"
        elif b-a < 650 or t-last < 3200:
            why = "镜头较密，留出节奏间隔"
        elif not i:
            why = "开场轻推，集中视线" if b-a >= 1800 else "短开场直接入画"
            fx = "push" if b-a >= 1800 else "none"
        elif beat or re.search("活力|快剪|振奋|动感", phase.get("mood", "") + brief[:100]):
            fx, why = "punch", "节拍重音，快速推近" if beat else "动感段落，快速推近突出动作"
        elif same:
            fx, why = "crop", "同一原片时间跳跃，改变景别弱化跳切"
        elif phase and t - phase["startMs"] < 400:
            fx, why = "dip", "进入新段落，淡出再淡入，交代时空变化"
        elif rows[i]["scene"] and rows[i]["scene"] == rows[i-1]["scene"]:
            why = "画面描述相近，优先匹配动作直接切换"
        else:
            fx, why = "warm", "切换机位，轻调暖色，可用环境细节交代空间"
        if re.search("不要特效|无特效|只硬切|不加特效", brief):
            fx, why = "none", "按大纲保留原画面"
        if fx != "none":
            last = t
        notes.append(dict(reason=why, suggestion=tip, query=term, effect=fx))
    board["continuity"] = notes


def stock_item(path, title, source=None):
    if source:
        return dict(name=title, url=path, license="CC0", source=source)
    return dict(name=title, url=UPLOAD + path, license="CC0",
                source=COMMONS + "wiki/File:" + path.split("/")[-1])


class _CommonsBusy(Exception):
    pass


def _commons_retry(request):
    for attempt in range(3):
        try:
            return request()
        except (_CommonsBusy, httpx.TimeoutException, httpx.NetworkError,
                httpx.RemoteProtocolError, httpx.HTTPStatusError) as exc:
            if attempt == 2 or "CERTIFICATE_VERIFY_FAILED" in str(exc).upper():
                raise
            delay = 0.5 * 2**attempt
            if isinstance(exc, httpx.HTTPStatusError):
                if exc.response.status_code not in (408, 429, 500, 502, 503, 504):
                    raise
                wait = exc.response.headers.get("Retry-After", "0")
                if not wait.isdecimal() or int(wait) > 5:
                    raise
                delay = max(delay, int(wait))
            time.sleep(delay)


def _stock_score(query, title, metadata):
    """Prefer direct title matches, then public descriptions and categories."""
    term = query.strip().casefold()
    name = title.replace("_", " ").casefold()

    def field(key):
        raw = metadata.get(key, {}).get("value") or ""
        return html.unescape(re.sub(r"<[^>]*>", " ", raw)).replace("_", " ").casefold()

    description = field("ImageDescription")
    categories = field("Categories")
    subject = name + " " + description
    bonus = 0
    if term in ("park", "parks", "公园"):
        if re.search(r"\b(?:balcon(?:y|ies)|potted|planters?|car parks?|parking|amusement parks?)\b|阳台|盆栽|停车场",
                     subject):
            return 0
        pattern = r"\bparks?\b|公园"
        bonus = bool(re.search(r"\b(?:panorama|panoramic|landscape|paths?|walkways?|lawns?)\b|全景|步道", subject))
    elif term in ("flower", "flowers", "花朵"):
        if re.search(r"\b(?:flower moon|latte art|artificial flowers?)\b|咖啡拉花|人造花", subject):
            return 0
        pattern = r"\b(?:flowers?|blossoms?|blooms?)\b|花朵|花卉|鲜花"
        bonus = bool(re.search(r"\b(?:close[ -]?up|petals?|blooming|flower beds?)\b|花瓣|盛开", subject))
    else:
        pattern = re.escape(term) if not term.isascii() else r"\b" + re.escape(term) + r"\b"
    for score, text in ((3, name), (2, description), (1, categories)):
        if re.search(pattern, text):
            return 2 * score + bonus
    return 0


def stock_search(query=None, page=None):
    params = dict(action="query", format="json", prop="imageinfo", iiprop="url|size|extmetadata",
                  iiextmetadatafilter="LicenseShortName")
    if page:
        params.update(pageids=page)
    else:
        params.update(generator="search", gsrnamespace=6, gsrlimit=15,
                      iiextmetadatafilter="LicenseShortName|ImageDescription|Categories",
                      gsrsearch=query + " filetype:video hastemplate:cc-zero")

    def fetch():
        response = httpx.get(COMMONS + "w/api.php", params=params.copy(), timeout=12, headers=HEADERS)
        response.raise_for_status()
        data = response.json()
        code = data.get("error", {}).get("code")
        if code in ("cirrussearch-too-busy-error", "maxlag", "ratelimited", "readonly"):
            if code == "cirrussearch-too-busy-error" and query:
                params["gsrsearch"] = query + " filetype:video incategory:CC-Zero"
            raise _CommonsBusy()
        if "error" in data:
            raise HTTPException(503, "Commons 搜索繁忙，请稍后重试或使用精选空镜")
        return data.get("query", {}).get("pages", {})

    try:
        pages = _commons_retry(fetch)
    except _CommonsBusy as exc:
        raise HTTPException(503, "Commons 搜索繁忙，请稍后重试或使用精选空镜") from exc
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(502, "暂时无法访问 Commons，可使用精选链接或导入本地视频") from exc
    results = []
    for pid, row in sorted(pages.items(), key=lambda pair: pair[1].get("index", 999)):
        info = row.get("imageinfo", [{}])[0]
        url = info.get("url", "").split("?", 1)[0]
        license_name = info.get("extmetadata", {}).get("LicenseShortName", {}).get("value")
        if (license_name != "CC0" or not url.startswith(UPLOAD)
                or not url.lower().endswith((".webm", ".ogv", ".mp4"))
                or not 0 < info.get("size", 0) <= LIMIT):
            continue
        name = row["title"][5:]
        score = 1 if page else _stock_score(query, name, info["extmetadata"])
        if score:
            results.append((score, dict(id=pid, name=name, url=url, license="CC0",
                                        source=COMMONS + "wiki/" + quote(row["title"]), size=info["size"])))
    results.sort(key=lambda result: result[0], reverse=True)
    return [item for _, item in results[:6]]


LIMIT = 64 * 1024**2
HEADERS = {"User-Agent": "HeVideo/1.0 (https://github.com/tranquiloo/Hedio)"}


def import_bridge(db, project, ffmpeg, file=None, stock=None):
    db.get("project", project)
    if file:
        if Path(file.filename or "").suffix.lower() not in {".mp4", ".webm", ".mov", ".ogv", ".m4v"}:
            raise HTTPException(422, "请选择 MP4、MOV、WebM 或 OGV 视频")
        meta = dict(name=Path(file.filename).name[:150], license="本地导入")
    elif stock in PICKS:
        meta = stock_item(*PICKS[stock])
    else:
        items = stock_search(page=stock)
        if not items:
            raise HTTPException(422, "未找到可下载的 CC0 视频")
        meta = items[0]
    folder = db.root / "bridges"
    folder.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=folder) as temp:
        src, dst = Path(temp)/"input", Path(temp)/"clip.mp4"
        with src.open("wb") as out:
            def copy(chunks):
                for chunk in chunks:
                    if out.tell() + len(chunk) > LIMIT:
                        raise HTTPException(413, "空镜不能超过 64 MB")
                    out.write(chunk)
            if file:
                copy(iter(lambda: file.file.read(65536), b""))
            else:
                def download():
                    # Discard partial bytes only in this import's private scratch file.
                    out.seek(0)
                    out.truncate()
                    with httpx.stream("GET", meta["url"], timeout=20, headers=HEADERS) as r:
                        r.raise_for_status()
                        copy(r.iter_bytes(65536))

                try:
                    if meta["url"].startswith(UPLOAD):
                        _commons_retry(download)
                    else:
                        download()
                except httpx.HTTPError as exc:
                    raise HTTPException(502, "下载失败，请打开原站下载后本地导入") from exc
        try:
            media._run([ffmpeg, "-nostdin", "-v", "error", "-protocol_whitelist", "file",
                        "-format_whitelist", "mov,matroska,webm,ogg", "-i", str(src),
                        "-t", "6", "-map", "0:v:0", "-an", "-map_metadata", "-1",
                        "-vf", "scale=1280:1280:force_original_aspect_ratio=decrease:force_divisible_by=2,fps=30",
                        "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "veryfast",
                        "-movflags", "+faststart", str(dst)], timeout=60)
        except media.MediaError as exc:
            raise HTTPException(422, "空镜解码失败，请更换视频") from exc
        meta.update(id=key(), project=project)
        dst.replace(folder / (meta["id"] + ".mp4"))
        return db.put("bridge", meta, project)
