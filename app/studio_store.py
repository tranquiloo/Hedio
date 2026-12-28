"""Persistent project records and restartable studio jobs, isolated from legacy jobs."""

from __future__ import annotations

import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4

from fastapi import HTTPException

from .sqlite_session import transaction


def key():
    return uuid4().hex


def encode(data):
    return json.dumps(data, ensure_ascii=False, allow_nan=False, sort_keys=True)


class StudioStore:
    def __init__(self, root: Path):
        self.root = root
        self.path = root / "studio.sqlite3"
        root.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        with self.connect() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("""CREATE TABLE IF NOT EXISTS records(
                kind TEXT, id TEXT, parent TEXT, data TEXT, modified INTEGER,
                PRIMARY KEY(kind,id))""")
            db.execute("CREATE INDEX IF NOT EXISTS by_parent ON records(kind,parent,modified)")

    def connect(self):
        return transaction(self.path)

    def get(self, kind, id, default=None):
        with self.connect() as db:
            row = db.execute("SELECT data FROM records WHERE kind=? AND id=?", (kind, id)).fetchone()
        if row:
            return json.loads(row[0])
        if default is not None:
            return default
        raise HTTPException(404, "资源不存在，请刷新工作区")

    def items(self, kind, parent=None):
        sql = "SELECT data FROM records WHERE kind=?"
        args = [kind]
        if parent is not None:
            sql += " AND parent=?"
            args.append(parent)
        with self.connect() as db:
            return [json.loads(r[0]) for r in db.execute(sql + " ORDER BY modified DESC", args)]

    def put(self, kind, data, parent=""):
        with self.lock, self.connect() as db:
            db.execute(
                "INSERT OR REPLACE INTO records VALUES(?,?,?,?,?)",
                (kind, data["id"], parent, encode(data), time.time_ns()),
            )
        return data

    def update(self, kind, id, fields, revision=None):
        with self.lock:
            data = self.get(kind, id)
            if revision is not None and data.get("revision") != revision:
                raise HTTPException(409, "记录已修改，请刷新后再保存")
            data.update(fields)
            data["revision"] = data.get("revision", 0) + 1
            with self.connect() as db:
                db.execute(
                    "UPDATE records SET data=?, modified=? WHERE kind=? AND id=?",
                    (encode(data), time.time_ns(), kind, id),
                )
            return data


class StudioQueue:
    """One process per data root, protected by the application's worker lock."""

    def __init__(self, store, execute):
        self.store = store
        self.execute = execute
        self.pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="studio")
        self.active = set()

    def resume(self):
        for job in reversed(self.store.items("task")):
            if job["state"] in ("queued", "running"):
                self.submit(job["id"])

    def create(self, kind, project, payload, config, id=None):
        with self.store.lock:
            id = id or key()
            existing = self.store.get("task", id, {})
            if existing:
                if existing["payload"] != payload or existing["kind"] != kind:
                    raise HTTPException(409, "同一请求编号不能重复用于不同的任务")
                return existing
            job = self.store.put(
                "task",
                {
                    "id": id,
                    "kind": kind,
                    "project": project,
                    "state": "queued",
                    "payload": payload,
                    "config": config,
                    "message": "排队中",
                    "progress": 0,
                },
                project,
            )
            self.submit(id)
            return job

    def submit(self, id):
        with self.store.lock:
            if id not in self.active:
                self.active.add(id)
                self.pool.submit(self.run, id)

    def run(self, id):
        def progress(n, message):
            with self.store.lock:
                if self.store.get("task", id)["state"] == "cancelled":
                    raise InterruptedError
                self.store.update("task", id, {"state": "running", "progress": n, "message": message})

        try:
            progress(2, "准备中")
            result = self.execute(self.store.get("task", id), progress)
            with self.store.lock:
                progress(99, "完成")
                self.store.update(
                    "task", id, {"state": "done", "result": result, "progress": 100, "message": "已完成"}
                )
        except InterruptedError:
            pass
        except Exception as error:  # noqa: BLE001 - contain failures at the durable worker boundary
            # Provider errors may contain private endpoint or prompt details.
            message = (
                error.detail if isinstance(error, HTTPException) else "处理失败，请检查文件和运行环境后重试"
            )
            with self.store.lock:
                if self.store.get("task", id)["state"] != "cancelled":
                    self.store.update("task", id, {"state": "failed", "message": message})
        finally:
            with self.store.lock:
                self.active.discard(id)

    def close(self):
        self.pool.shutdown(wait=True, cancel_futures=True)
