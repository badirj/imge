"""Real runs for the contract tests in test/python.test.ts. Each scenario prints {"sessions": [...]} as its last line.

    python tests/scenarios.py writer   # no dependencies
    python tests/scenarios.py cloud    # a local HTTP server that answers with the documented API v4 shapes
    python tests/scenarios.py bu1      # real Browser Use 1.x agent, real Chrome, scripted Pydantic AI model
    python tests/scenarios.py bu0      # real Browser Use 0.x agent, real Chrome, scripted chat model

Only the model is scripted (no API key, no cost); the agent, its REPL or action engine and Chrome are real.
"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from imge import Trace  # noqa: E402

CHROME = os.environ.get("CHROME_PATH") or r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
PAGE = b"""<h1>Store</h1><label>Password <input type="password" name="password"></label>
<button onclick="document.title='bought'; console.error('bu-test-error')">Buy now</button>"""


def serve(handler) -> HTTPServer:
    server = HTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class Store(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.send_header("content-type", "text/html"); self.end_headers(); self.wfile.write(PAGE)

    def log_message(self, *args):
        pass


def writer() -> list[str]:
    trace = Trace.start("Writer check", framework="imge-python", secrets=["hunter22-secret"], correlation={"runId": "r1"})
    trace.begin_step("Open")
    trace.emit("browser.action", {"name": "fill", "args": {"value": "hunter22-secret"}, "ok": True, "target": {"selector": "#password"}})
    trace.emit("provider.event", {"provider": "test", "category": "network", "type": "request", "payload": {"url": "https://cdn/x?X-Amz-Signature=abcdef123456", "apiKey": "bu_abcdefghijklmnopqrstu"}})
    trace.model({"model": "m", "fidelity": "exact", "request": {"messages": [{"role": "user", "parts": [{"type": "text", "text": "hi"}]}]}, "usage": {"inputTokens": 3, "outputTokens": 1, "source": "measured"}})
    trace.save_image(b"\x89PNG\r\n\x1a\n" + b"0" * 32)
    trace.end("completed", usage={"inputTokens": 3, "outputTokens": 1, "source": "measured"})
    return [trace.session_id]


def bu1() -> list[str]:
    from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart
    from pydantic_ai.models.function import AgentInfo, FunctionModel
    from pydantic_ai.usage import RequestUsage
    from browser_use import Agent, Browser
    from imge.browser_use import browser_use_version, record_model, record_result

    site = serve(Store)
    url = f"http://127.0.0.1:{site.server_port}/"
    port = 9300 + os.getpid() % 500
    chrome = subprocess.Popen([CHROME, f"--remote-debugging-port={port}", "--headless=new", f"--user-data-dir={tempfile.mkdtemp()}", "about:blank"])
    for _ in range(100):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version"); break
        except Exception:
            time.sleep(0.1)

    def script(messages, info: AgentInfo):
        turns = sum(1 for m in messages if type(m).__name__ == "ModelResponse")
        if turns == 0:
            code = f"goto_url('{url}')\njs('document.querySelector(\"input\").value = \"hunter22-secret\"')\njs('document.querySelector(\"button\").click()')\nprint(js('document.title'))"
            return ModelResponse(parts=[TextPart("Open the store and buy."), ToolCallPart("python", {"code": code})], usage=RequestUsage(input_tokens=900, output_tokens=40))
        if turns == 1:
            return ModelResponse(parts=[TextPart("Check the price."), ToolCallPart("python", {"code": "price = 1 / 0"})], usage=RequestUsage(input_tokens=1100, output_tokens=12))
        return ModelResponse(parts=[ToolCallPart("finish", {"result": "Bought it", "success": True})], usage=RequestUsage(input_tokens=1300, output_tokens=20))

    sessions = []
    try:
        for exact in (True, False):
            trace = Trace.start("Buy the item", framework="browser-use", framework_version=browser_use_version(), secrets=["hunter22-secret"],
                                correlation={"cdpUrl": f"http://127.0.0.1:{port}"})
            model = FunctionModel(script, model_name="scripted")
            agent = Agent("Buy the item", llm=record_model(trace, model) if exact else model, browser=Browser(cdp_url=f"http://127.0.0.1:{port}"), judge=False)
            (agent.workspace / "notes.txt").write_text("price list", encoding="utf-8")
            result = asyncio.run(agent.run(max_steps=6, timeout=120))
            record_result(trace, result, agent=agent)
            sessions.append(trace.session_id)
        # The owner's Chrome is still running after both agents disconnected.
        urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version")
    finally:
        chrome.terminate(); site.shutdown()
    return sessions


def bu0() -> list[str]:
    from browser_use import Agent, BrowserProfile, BrowserSession
    from browser_use.llm.views import ChatInvokeCompletion, ChatInvokeUsage
    from imge.browser_use import browser_use_version, record_chat_model, record_history

    site = serve(Store)
    url = f"http://127.0.0.1:{site.server_port}/"

    class Scripted:
        _verified_api_keys = True
        model = provider = name = "scripted"

        @property
        def model_name(self):
            return self.model

        def __init__(self):
            self.turn = 0

        async def ainvoke(self, messages, output_format=None, **kwargs):
            if output_format is None:
                return ChatInvokeCompletion(completion="ok", usage=None)
            if output_format.__name__ == "JudgementResult":
                return ChatInvokeCompletion(completion=output_format.model_validate({"reasoning": "The item was bought.", "verdict": True, "failure_reason": "", "impossible_task": False, "reached_captcha": False}), usage=None)
            self.turn += 1
            index = None
            if self.turn == 2:
                content = lambda m: m.content if isinstance(m.content, str) else "\n".join(getattr(part, "text", "") for part in (m.content or []))
                text = "\n".join(content(m) for m in messages)
                import re
                match = re.search(r"\[(\d+)\]<button[^>]*>\s*Buy now", text) or re.search(r"\[(\d+)\][^\n]*Buy now", text)
                index = int(match.group(1)) if match else 1
            actions = [{"navigate": {"url": url, "new_tab": False}}] if self.turn == 1 else [{"click": {"index": index}}] if self.turn == 2 else [{"done": {"text": "Bought it", "success": True}}]
            completion = output_format.model_validate({"thinking": f"Turn {self.turn}", "evaluation_previous_goal": "ok", "memory": "", "next_goal": f"Goal {self.turn}", "action": actions})
            return ChatInvokeCompletion(completion=completion, usage=ChatInvokeUsage(prompt_tokens=1000 + self.turn, prompt_cached_tokens=0, prompt_cache_creation_tokens=None, prompt_image_tokens=None, completion_tokens=50, total_tokens=1050 + self.turn))

    sessions = []
    try:
        for exact in (True, False):
            trace = Trace.start("Buy the item", framework="browser-use", framework_version=browser_use_version())
            llm = record_chat_model(trace, Scripted()) if exact else Scripted()
            session = BrowserSession(browser_profile=BrowserProfile(headless=True, executable_path=CHROME, user_data_dir=tempfile.mkdtemp()))
            agent = Agent(task="Buy the item", llm=llm, browser_session=session)
            history = asyncio.run(agent.run(max_steps=5))
            record_history(trace, history)
            sessions.append(trace.session_id)
    finally:
        site.shutdown()
    return sessions


def cloud() -> list[str]:
    from imge.browser_use_cloud import CloudClient, follow_run

    video = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64
    state = {"polls": 0}
    events = [
        {"runId": "run_1", "id": 1, "ts": "2026-12-19T10:00:00.000Z", "type": "browser.ready", "data": {"browser_session_id": "bs_1", "live_view_url": "https://live.browser-use.com/bs_1?token=livetoken123456"}},
        {"runId": "run_1", "id": 2, "ts": "2026-12-19T10:00:01.000Z", "type": "agent.step", "data": {"text": "Opening the page"}},
        {"runId": "run_1", "id": 3, "ts": "2026-12-19T10:00:02.000Z", "type": "browser.released", "data": {"status": "already_stopped"}},
    ]

    class Api(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.headers.get("X-Browser-Use-API-Key") != "bu_test_key_123456789012" and not self.path.startswith("/rec"):
                self.send_response(401); self.end_headers(); return
            path, _, query = self.path.partition("?")
            params = dict(p.split("=") for p in query.split("&") if p)
            if path == "/runs/run_1/events":
                state["polls"] += 1
                after = int(params.get("after", 0))
                # First poll: events 1-2 with hasMore; later polls repeat event 2 (dedup) and add 3 once the run ends.
                if state["polls"] == 1:
                    body = {"events": events[:1], "nextAfter": 1, "hasMore": True}
                elif state["polls"] == 2:
                    body = {"events": events[1:2], "nextAfter": 2, "hasMore": False}
                else:
                    body = {"events": [e for e in events if e["id"] >= max(after, 2)], "nextAfter": 3, "hasMore": False}
            elif path == "/runs/run_1/status":
                body = {"status": "running" if state["polls"] < 3 else "completed"}
            elif path == "/runs/run_1":
                body = {"id": "run_1", "status": "completed", "output": "Bought it", "sessionId": "bs_1", "totalCostUsd": 0.042}
            elif path == "/browsers/bs_1":
                body = {"id": "bs_1", "status": "stopped", "recordingUrl": f"http://127.0.0.1:{self.server.server_port}/rec/bs_1.mp4?X-Amz-Signature=sig123456789"}
            elif path == "/rec/bs_1.mp4":
                self.send_response(200); self.send_header("content-type", "video/mp4"); self.end_headers(); self.wfile.write(video); return
            else:
                self.send_response(404); self.end_headers(); return
            data = json.dumps(body).encode()
            self.send_response(200); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(data)

        def log_message(self, *args):
            pass

    api = serve(Api)
    try:
        trace = Trace.start("Hosted run", framework="browser-use-cloud", provider="browser-use-cloud", correlation={"runId": "run_1"})
        follow_run(trace, "run_1", client=CloudClient("bu_test_key_123456789012", f"http://127.0.0.1:{api.server_port}"), poll_interval=0.05)
    finally:
        api.shutdown()
    return [trace.session_id]


if __name__ == "__main__":
    print(json.dumps({"sessions": {"writer": writer, "cloud": cloud, "bu1": bu1, "bu0": bu0}[sys.argv[1]]()}))
