"""Writes imge trace format v1: `<IMGE_HOME or ~/.imge/mcp>/sessions/<id>/trace.jsonl`.

The schema lives in src/trace/schema.ts; test/python.test.ts validates this writer's output against it.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from .security import scrub

TRACE_VERSION = 1
SDK_VERSION = "0.1.0"
_IMAGE_EXT = {"image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp"}


def sessions_dir() -> Path:
    home = os.environ.get("IMGE_HOME")
    return (Path(home) if home else Path.home() / ".imge" / "mcp") / "sessions"


def iso(value: datetime | float | str | None = None) -> str:
    if value is None:
        value = datetime.now(timezone.utc)
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float)):
        value = datetime.fromtimestamp(value, timezone.utc)
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def new_session_id() -> str:
    stamp = iso().replace(":", "-").replace(".", "-")
    return f"{stamp}-{uuid.uuid4().hex[:8]}"


def _ms(start: str, end: str) -> int:
    parse = lambda value: datetime.fromisoformat(value.replace("Z", "+00:00"))
    return max(0, int((parse(end) - parse(start)).total_seconds() * 1000))


class Trace:
    """A recording in progress. Thread-safe; every event is scrubbed of secrets before it is written."""

    def __init__(self, session_id: str | None = None, *, source: dict | None = None, secrets: Iterable[str] = ()):
        self.session_id = session_id or new_session_id()
        if not all(c.isalnum() or c in "-_" for c in self.session_id):
            raise ValueError("Invalid session ID")
        self.directory = sessions_dir() / self.session_id
        self.directory.mkdir(parents=True, exist_ok=True)
        self.source = source or {"kind": "sdk", "name": "imge-python", "version": SDK_VERSION}
        self._secrets: set[str] = {s for s in secrets if s and len(s) >= 4}
        self._seq = 0
        self._lock = threading.Lock()
        self._images: dict[str, str] = {}
        self._ended = False
        self.step: int | None = None
        self.summary: dict[str, Any] = {
            "id": self.session_id, "task": "", "agent": "", "startedAt": "", "endedAt": "", "durationMs": 0,
            "stepCount": 0, "actionCount": 0, "failed": False, "warningCount": 0, "eventCount": 0, "responseChars": 0,
            "traceVersion": TRACE_VERSION, "source": "",
        }

    @classmethod
    def start(cls, task: str | None = None, *, framework: str | None = None, framework_version: str | None = None,
              agent: str | None = None, provider: str | None = None, provider_session_id: str | None = None,
              correlation: dict[str, str] | None = None, metadata: dict[str, Any] | None = None,
              secrets: Iterable[str] = (), session_id: str | None = None, ts: Any = None) -> "Trace":
        trace = cls(session_id, secrets=secrets)
        trace.emit("session.start", {
            "task": task if task is not None else os.environ.get("IMGE_TASK"), "agent": agent,
            "framework": {"name": framework, "version": framework_version} if framework else None,
            "provider": {"name": provider, "sessionId": provider_session_id} if provider else None,
            "correlation": correlation, "metadata": {**(metadata or {}), "imgeVersion": SDK_VERSION},
        }, ts=ts)
        return trace

    def add_secret(self, value: str | None) -> None:
        if value and len(value) >= 4:
            self._secrets.add(value)

    def begin_step(self, goal: str | None = None, *, index: int | None = None, ts: Any = None, **extra: Any) -> int:
        self.step = index if index is not None else (self.step or 0) + 1
        self.emit("agent.step", {"index": self.step, "goal": goal, **extra}, ts=ts)
        return self.step

    def emit(self, type: str, data: dict[str, Any], *, ts: Any = None, duration_ms: float | None = None,
             step: int | None = -1, parent_id: str | None = None, source: dict | None = None) -> dict:
        with self._lock:
            event = {
                "v": TRACE_VERSION, "seq": self._seq, "id": str(uuid.uuid4()), "ts": iso(ts), "type": type,
                "durationMs": None if duration_ms is None else max(0, round(duration_ms)), "source": source or self.source,
                "step": self.step if step == -1 else step, "parentId": parent_id,
                "data": {k: v for k, v in data.items() if v is not None},
            }
            event = scrub(event, self._secrets)
            self._seq += 1
            with open(self.directory / "trace.jsonl", "a", encoding="utf-8") as file:
                file.write(json.dumps(event, ensure_ascii=False, default=str) + "\n")
            self._summarize(event)
            return event

    def model(self, data: dict[str, Any], **options: Any) -> dict:
        return self.emit("model.call", data, **options)

    def save_image(self, data: bytes, mime_type: str = "image/png") -> str:
        digest = hashlib.sha256(data).hexdigest()[:16]
        name = f"{digest}.{_IMAGE_EXT.get(mime_type, 'png')}"
        with self._lock:
            if digest not in self._images:
                (self.directory / name).write_bytes(data)
                self._images[digest] = name
        return name

    def save_file(self, name: str, source: bytes | str | Path) -> dict:
        safe = "".join(c if c.isalnum() or c in "._-" else "_" for c in name).lstrip(".")[:120] or "artifact"
        target = self.directory / safe
        if isinstance(source, bytes):
            target.write_bytes(source)
        else:
            shutil.copyfile(source, target)
        return {"artifact": safe, "bytes": target.stat().st_size}

    def end(self, status: str = "completed", **data: Any) -> None:
        if self._ended:
            return
        self._ended = True
        self.emit("session.end", {"status": status, **data})

    def _summarize(self, event: dict) -> None:
        s, data, kind = self.summary, event["data"], event["type"]
        s["startedAt"] = s["startedAt"] or event["ts"]
        s["endedAt"] = max(s["endedAt"], event["ts"])
        s["durationMs"] = _ms(s["startedAt"], s["endedAt"])
        if kind == "session.start":
            s["task"] = data.get("task") or s["task"]
            framework = (data.get("framework") or {}).get("name")
            provider = (data.get("provider") or {}).get("name")
            s["agent"] = data.get("agent") or framework or s["agent"]
            s["source"] = " + ".join(x for x in (framework, provider) if x) or self.source["name"]
        elif kind == "session.end":
            s["failed"] = s["failed"] or data.get("status") != "completed"
            usage, cost = data.get("usage"), data.get("cost")
            if usage and not s.get("inputTokens") and not s.get("outputTokens"):
                s["inputTokens"], s["outputTokens"], s["tokenSource"] = usage.get("inputTokens") or 0, usage.get("outputTokens") or 0, usage["source"]
            if cost and "costUsd" not in s:
                s["costUsd"] = cost["usd"]
        elif kind == "browser.action":
            s["stepCount"] += 1; s["actionCount"] += 1; s["failed"] = s["failed"] or not data.get("ok", True)
        elif kind == "code.cell":
            s["stepCount"] += 1; s["actionCount"] += 1; s["failed"] = s["failed"] or bool(data.get("error"))
        elif kind == "browser.observation":
            s["stepCount"] += 1
        elif kind == "model.call":
            s["stepCount"] += 1
            usage = data.get("usage")
            if usage:
                s["inputTokens"] = s.get("inputTokens", 0) + (usage.get("inputTokens") or 0)
                s["outputTokens"] = s.get("outputTokens", 0) + (usage.get("outputTokens") or 0)
                s["tokenSource"] = usage["source"] if s.get("tokenSource") in (None, usage["source"]) else "mixed"
            if data.get("cost"):
                s["costUsd"] = s.get("costUsd", 0) + data["cost"]["usd"]
        elif kind in ("browser.event", "provider.event"):
            s["eventCount"] += 1
        elif kind == "judgement" and data.get("success") is False:
            s["failed"] = True
        elif kind == "error":
            s["failed"] = True
        tmp = self.directory / "summary.json.tmp"
        tmp.write_text(json.dumps(s), encoding="utf-8")
        try:
            os.replace(tmp, self.directory / "summary.json")
        except OSError:  # Windows: the replay server may hold the file open; the next event retries.
            pass
