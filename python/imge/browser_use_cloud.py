"""Browser Use Cloud (API v4): follow a hosted agent run and import it.

- Run events: `GET /runs/{run_id}/events?after=<id>&limit=200` returns `{events, nextAfter, hasMore}`; each event has
  `runId, id, ts, type, data`. imge keeps the highest id seen as the cursor and drops ids it already has.
- Status: `GET /runs/{run_id}/status`; result: `GET /runs/{run_id}`.
- Browser session: `GET /browsers/{session_id}` (id, status, liveUrl, cdpUrl, recordingUrl, browserCost, proxyCost).
- Auth: `X-Browser-Use-API-Key`. The key is read from the environment and never written to a trace.

Only outbound HTTPS is used; nothing has to reach your machine.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable

from .trace import Trace

BASE_URL = "https://api.browser-use.com/api/v4"
TERMINAL = {"completed", "failed", "cancelled", "stopped", "error"}


class CloudClient:
    def __init__(self, api_key: str | None = None, base_url: str | None = None, timeout: float = 30):
        self.api_key = api_key or os.environ.get("BROWSER_USE_API_KEY")
        if not self.api_key:
            raise ValueError("Set BROWSER_USE_API_KEY or pass api_key")
        self.base_url = (base_url or os.environ.get("BROWSER_USE_API_URL") or BASE_URL).rstrip("/")
        self.timeout = timeout

    def get(self, path: str, query: dict[str, Any] | None = None) -> Any:
        url = f"{self.base_url}{path}" + (f"?{urllib.parse.urlencode(query)}" if query else "")
        request = urllib.request.Request(url, headers={"X-Browser-Use-API-Key": self.api_key, "Accept": "application/json"})
        for attempt in range(4):
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as response:
                    return json.loads(response.read().decode("utf-8"))
            except urllib.error.HTTPError as error:
                if error.code in (429, 500, 502, 503, 504) and attempt < 3:
                    time.sleep(float(error.headers.get("Retry-After") or 2 ** attempt))
                    continue
                raise RuntimeError(f"Browser Use Cloud: GET {path} failed with HTTP {error.code}") from None
        raise RuntimeError(f"Browser Use Cloud: GET {path} kept failing")

    def download(self, url: str) -> bytes:
        # Presigned URLs carry their own authorization: no API key is sent to the storage host.
        with urllib.request.urlopen(url, timeout=120) as response:
            return response.read()


def _category(event_type: str) -> str:
    return event_type.split(".", 1)[0] if "." in event_type else event_type


def follow_run(trace: Trace, run_id: str, *, client: CloudClient | None = None, poll_interval: float = 2.0,
               timeout: float = 3600, recording: bool = True, on_event: Callable[[dict], None] | None = None) -> dict:
    """Polls the run's events until it ends, writing each new event to the trace once. Returns the run."""
    client = client or CloudClient()
    after, seen = 0, set()
    browser_session_id: str | None = None
    deadline = time.time() + timeout
    while True:
        page = client.get(f"/runs/{run_id}/events", {"after": after, "limit": 200})
        for event in page.get("events", []):
            event_id = event.get("id")
            if event_id in seen:
                continue
            seen.add(event_id)
            after = max(after, int(event_id)) if isinstance(event_id, (int, str)) and str(event_id).isdigit() else after
            data = event.get("data") or {}
            kind = event.get("type", "event")
            if kind == "browser.ready" and data.get("browser_session_id"):
                browser_session_id = data["browser_session_id"]
            payload = dict(data)
            if isinstance(payload.get("live_view_url"), str):
                # Live view links grant access to the browser: keep only that one existed.
                payload["live_view_url"] = "(live view link omitted)"
            trace.emit("provider.event", {"provider": "browser-use-cloud", "category": _category(kind), "type": kind, "providerSeq": event_id, "payload": payload}, ts=event.get("ts"))
            if on_event:
                on_event(event)
        next_after = page.get("nextAfter")
        if isinstance(next_after, int):
            after = max(after, next_after)
        if page.get("hasMore"):
            continue
        status = client.get(f"/runs/{run_id}/status").get("status")
        if status in TERMINAL or time.time() > deadline:
            break
        time.sleep(poll_interval)
    run = client.get(f"/runs/{run_id}")
    browser_session_id = browser_session_id or run.get("sessionId")
    if browser_session_id:
        trace.emit("provider.event", {"provider": "browser-use-cloud", "category": "correlation", "type": "browser.session", "payload": {"browserSessionId": browser_session_id, "runId": run_id}})
    if recording and browser_session_id:
        import_recording(trace, browser_session_id, client=client)
    status = run.get("status") or "unknown"
    cost = run.get("totalCostUsd", run.get("costUsd"))
    trace.end("completed" if status == "completed" else "cancelled" if status == "cancelled" else "failed" if status in TERMINAL else "unknown",
              output=run.get("output") if isinstance(run.get("output"), str) else json.dumps(run.get("output")) if run.get("output") is not None else None,
              error=run.get("error"),
              cost={"usd": float(cost), "source": "provider", "reportedBy": "browser-use-cloud"} if isinstance(cost, (int, float)) else None)
    return run


def import_recording(trace: Trace, browser_session_id: str, *, client: CloudClient | None = None) -> str | None:
    """Downloads the session's MP4 (if recording was on) into the trace. The presigned URL itself is not stored."""
    client = client or CloudClient()
    session = client.get(f"/browsers/{browser_session_id}")
    url = session.get("recordingUrl")
    if not url:
        trace.emit("recording", {"format": "mp4", "provider": "browser-use-cloud", "note": "No recording: enable it with enableRecording or browserSettings.record."})
        return None
    data = client.download(url)
    saved = trace.save_file(f"recording-{browser_session_id}.mp4", data)
    trace.emit("recording", {"format": "mp4", "artifact": saved["artifact"], "bytes": saved["bytes"], "provider": "browser-use-cloud", "note": "Video track of the browser session; not a DOM event stream."})
    return saved["artifact"]
