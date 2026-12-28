"""No user data, external model calls or downloads."""

import shutil
import subprocess
import time
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.studio_api import Studio
from app.studio_edit import conflict, ranges, validate
from app.upload_sessions import UploadSessionStore


class Snapshot:
    def snapshot(self):
        return {"model": "mock", "provider": "openai", "mode": "reuse_vision"}


class Model:
    def analyze_image(self, prompt, image, **kw):
        return {"shots": [{"scale": "全景", "mood": "宁静", "use": "交代环境"}], "summary": "公园远景"}

    def complete_json(self, prompt, **kw):
        if "dimensions" in prompt:
            return {"dimensions": {"基调": "温柔", "镜头组合": "远景配特写"}}
        if "items" in prompt:
            return {"items": [{"title": "公园环境", "scale": "全景", "seconds": 5}]}
        return {"clips": []}


def setup_studio(root):
    settings = SimpleNamespace(
        data_root=root, ffmpeg="ffmpeg", ffprobe="ffprobe", speech_engine="off", sensevoice_device="auto"
    )
    studio = Studio(
        settings,
        UploadSessionStore(root / "uploads", 100000000),
        Snapshot(),
        Snapshot(),
        lambda job: Model(),
        lambda job: Model(),
    )
    app = FastAPI()
    app.include_router(studio.router)
    return studio, app


@pytest.fixture
def instance(tmp_path):
    studio, app = setup_studio(tmp_path)
    with TestClient(app, base_url="http://testserver/api/v2/") as client:
        yield studio, client
    studio.queue.close()


def wait(studio, id):
    for _ in range(400):
        task = studio.store.get("task", id)
        if task["state"] not in ("queued", "running"):
            assert task["state"] == "done", task["message"]
            return task["result"]
        time.sleep(0.05)
    pytest.fail("worker timeout")


def test_project_no_sources(instance):
    studio, client = instance
    p = client.post("projects", json={"title": "花样年华"}).json()
    assert not client.get(f"projects/{p['id']}").json()["cards"]
    save = client.patch(f"projects/{p['id']}", json=p)
    assert save.json()["revision"] == 2
    assert client.patch(f"projects/{p['id']}", json=p).status_code == 409
    task = client.post(f"projects/{p['id']}/shooting-plans", json={"gear": "手机"}).json()
    plan = wait(studio, task["id"])["planId"]
    shot = studio.store.get("plan", plan)["items"][0]
    assert (
        client.patch(
            f"shooting-plans/{plan}/items/{shot['id']}", json={"status": "已完成", "revision": 1}
        ).status_code
        == 200
    )
    assert client.get(f"projects/{p['id']}").json()["plans"][0]["items"][0]["manual"]
    assert not studio.store.items("edit")


def test_policy_and_conflict():
    card = {"id": "a", "kind": "original", "policy": "normal", "durationMs": 3000, "exclude": [(500, 1200)]}
    assert ranges(card) == [(0, 500), (1200, 3000)]
    for c in [card, dict(card, kind="reference"), dict(card, policy="ban"), dict(card, policy="must")]:
        with pytest.raises(HTTPException):
            validate([c], [{"assetId": "a", "startMs": 0, "endMs": 1500}], 2000)
    assert conflict("快速切换", {"rules": {"averageMs": 5000}})


def test_model_settings(instance):
    studio, client = instance
    old = studio.models.snapshot("shooting")
    assert client.put("settings/roles/shooting", json={"text": "director"}).is_success
    assert old["options"]["text"] == ""
    roles = client.get("settings/effective").json()["roles"]
    assert roles["shooting"]["text"] == "director"
    assert roles["editing"]["text"] == "mock"
    assert client.put("settings/roles/editing", json={"temperature": 100}).status_code == 422
    assert "apikey" not in str(studio.models.snapshot("shooting")).lower()


def video(studio, color, sound=False):
    path = studio.store.root / (color + ".mp4")
    args = ["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", f"color=c={color}:s=320x180:r=30"]
    if sound:
        args += ["-f", "lavfi", "-i", "sine=frequency=500"]
    subprocess.run(args + ["-t", "2", "-c:v", "libx264", str(path)], check=True)
    data = path.read_bytes()
    session = studio.uploads.create(path.name, len(data))["id"]
    studio.uploads.append(session, 0, data)
    return session


@pytest.mark.skipif(not all(shutil.which(x) for x in ("ffmpeg", "ffprobe")), reason="media runtime absent")
def test_real_multi_source(instance):
    studio, client = instance
    p = client.post("projects", json={"title": "混剪", "aspect": "16:9"}).json()["id"]
    path = f"projects/{p}"
    sessions = [video(studio, "red", True), video(studio, "blue")]
    response = client.post(path + "/batches", json={"uploads": sessions})
    assert response.is_success, response.text
    ids = response.json()["assetIds"]
    for id in ids:
        wait(studio, studio.store.get("asset", id)["taskId"])
    assert not studio.store.items("edit")
    cards = client.get(path).json()["cards"]
    assert all(c["mood"] == "宁静" for c in cards)
    assert client.get(f"assets/{ids[1]}/media", headers={"range": "bytes=0-9"}).status_code == 206
    ref = client.post("references", json={"uploads": [video(studio, "blue")]}).json()[0]
    wait(studio, studio.store.get("asset", ref)["taskId"])
    assert client.post(path + "/batches", json={"assetIds": [ref]}).status_code == 422
    style = client.post("styles/extract", json={"assetIds": [ref], "name": "公园"}).json()
    version = wait(studio, style["id"])["styleVersionId"]
    assert studio.store.get("style", version)["rules"]["dimensions"]["基调"] == "温柔"
    clips = [{"assetId": i, "startMs": 500, "endMs": 1500} for i in ids]
    body = {"revision": 1, "goal": "测试同时间码混剪", "clips": clips}
    bad = client.post(path + "/edits", json={**body, "clips": [dict(clips[0], assetId=ref)]})
    assert bad.status_code == 422
    task = client.post(path + "/edits", json=body).json()
    output = wait(studio, task["id"])["editId"]
    assert client.get(f"edits/{output}/media?download=true").is_success
    for t, channel in [("0.4", 0), ("1.4", 2)]:
        frame = subprocess.check_output(
            [
                "ffmpeg",
                "-loglevel",
                "error",
                "-ss",
                t,
                "-i",
                str(studio.store.root / "renders" / output / "review.mp4"),
                "-frames:v",
                "1",
                "-vf",
                "scale=1:1",
                "-pix_fmt",
                "rgb24",
                "-f",
                "rawvideo",
                "-",
            ]
        )
        assert frame[channel] > 180 and frame[2 - channel] < 50


def test_snapshot_retry_and_restore(tmp_path):
    first, _ = setup_studio(tmp_path)
    first.queue.close()
    project = first.store.put(
        "project",
        {
            "id": "p",
            "styleVersionId": "",
            "targetMs": 5000,
            "brief": "海边",
            "title": "海边",
            "aspect": "16:9",
        },
    )
    first.store.put(
        "task",
        {
            "id": "pending",
            "project": "p",
            "kind": "shooting",
            "state": "running",
            "message": "",
            "config": first.models.snapshot("shooting"),
            "payload": {"project": project, "conditions": {}, "cards": []},
        },
        "p",
    )
    second, _ = setup_studio(tmp_path)
    try:
        second.queue.resume()
        assert wait(second, "pending")["planId"] == "pending"
        second.queue.resume()
        assert len(second.store.items("plan")) == 1
        assert not second.store.items("edit")
    finally:
        second.queue.close()


def test_agent_proposals_are_source_bound(instance):
    from app.studio_edit import timeline

    studio, _ = instance
    cfg = studio.models.snapshot("editing")
    cfg["agent"] = "verified"
    card = {
        "id": "a",
        "kind": "original",
        "analysisId": "idx",
        "policy": "normal",
        "durationMs": 9000,
        "lines": [],
        "shots": [{"startMs": 0, "endMs": 9000}],
        "exclude": [(2000, 5000)],
    }
    project = {"targetMs": 5000, "brief": "公园"}
    seen = []

    def propose(snapshot, prompt):
        seen.append(prompt)
        return {
            "clips": [
                {"index": 0, "startMs": 1000, "endMs": 8000},
                {"index": 1, "startMs": 6000, "endMs": 7000},
            ]
        }

    studio.models.plan = propose
    clips, planned = timeline(
        [card], project, {"rules": {"averageMs": 2300}}, "散步", "style", studio.models, cfg
    )
    assert planned and "2300" in seen[0] and len(clips) == 1
    assert clips[0]["assetId"] == "a" and clips[0]["startMs"] == 6000
    studio.models.plan = lambda *_: {"clips": [{"index": 10000, "startMs": 0, "endMs": 3000}]}
    with pytest.raises(HTTPException):
        timeline([card], project, {}, "散步", "", studio.models, cfg)


@pytest.mark.skipif(not all(shutil.which(x) for x in ("ffmpeg", "ffprobe")), reason="media runtime absent")
def test_without_models_project_reuse_and_corrections(instance):
    studio, client = instance

    def unavailable(_):
        raise RuntimeError("unconfigured")

    studio.models.factories = (unavailable, unavailable)
    a, b = [client.post("projects", json={"title": name}).json()["id"] for name in ("甲", "乙")]
    session = video(studio, "green")
    asset = client.post(f"projects/{a}/batches", json={"uploads": [session]}).json()["assetIds"][0]
    job = studio.store.get("asset", asset)["taskId"]
    wait(studio, job)
    card = client.get(f"projects/{a}").json()["cards"][0]
    assert card["audio"] == "无音轨" and card["shots"] and card["warnings"]
    assert client.patch(
        f"projects/{a}/assets/{asset}", json={"revision": 1, "mood": "安静", "policy": "prefer"}
    ).is_success
    client.post(f"projects/{b}/batches", json={"assetIds": [asset]})
    assert client.get(f"projects/{b}").json()["cards"][0]["mood"] == ""
    assert client.get(f"projects/{a}").json()["cards"][0]["mood"] == "安静"
    assert len(studio.store.items("analysis")) == 1
    assert not studio.store.items("edit")
    retry = client.post(f"assets/{asset}/reanalyze").json()
    wait(studio, retry["id"])
    assert client.get(f"projects/{a}").json()["cards"][0]["mood"] == "安静"


def test_worker_lock_excludes_second_writer(tmp_path):
    from app.worker_lock import WorkerLock

    path = tmp_path / "worker"
    lock = WorkerLock(path)
    try:
        with pytest.raises(RuntimeError):
            WorkerLock(path)
    finally:
        lock.close()
    WorkerLock(path).close()


def test_dialogue_boundaries_respect_user_limits():
    from app.studio_edit import complete_dialogue

    card = {"durationMs": 7000, "lines": [{"startMs": 300, "endMs": 3400}]}
    assert complete_dialogue(card, 900, 3100, 5000) == (300, 3400)
    assert complete_dialogue(card, 900, 3100, 2000) is None
    card["exclude"] = [(0, 700)]
    assert complete_dialogue(card, 900, 3100, 5000) is None
    assert not conflict("不要快切", {"rules": {"averageMs": 4500}})
    assert conflict("热血", {"rules": {"averageMs": 4500, "dimensions": {"基调": "温柔"}}})
