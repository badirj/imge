"""Browser Use adapters, one per generation:

- 1.x (tested 1.0.12): the agent writes Python cells that run in a REPL against raw CDP, on Pydantic AI.
  `record_result` reads `result.messages` (model calls, cells and their output), `usage`, `cost_usd`,
  `judgement` and the workspace. `record_model` wraps the Pydantic AI model to record each request exactly.
- 0.x (tested 0.13.14): one history item per step with structured actions. `record_history` reads
  `AgentHistoryList`; `record_chat_model` wraps the chat model to record each request exactly.

Neither imports browser_use at module load: pass the objects you already have.
"""

from __future__ import annotations

import json
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from .trace import Trace, iso

MAX_ARTIFACT_BYTES = 20 * 1024 * 1024
_STATUS = {"completed": "completed", "max_steps": "max_steps", "timeout": "timeout", "error": "error"}


def browser_use_version() -> str | None:
    try:
        from importlib.metadata import version
        return version("browser-use")
    except Exception:
        return None


def generation(result: Any) -> int:
    """1 for the 1.x result (it has `.messages`), 0 for a 0.x AgentHistoryList (it has `.history`)."""
    if hasattr(type(result), "model_fields") and "history" in type(result).model_fields:
        return 0
    if hasattr(result, "messages") and hasattr(result, "usage"):
        return 1
    raise TypeError(f"Not a Browser Use result: {type(result).__name__}")


# ---------------------------------------------------------------- Pydantic AI messages (1.x)

def _media(item: Any) -> tuple[bytes, str] | None:
    data, media_type = getattr(item, "data", None), getattr(item, "media_type", None)
    if isinstance(data, (bytes, bytearray)) and isinstance(media_type, str):
        return bytes(data), media_type
    return None


def _content_parts(trace: Trace, content: Any) -> list[dict]:
    items = content if isinstance(content, (list, tuple)) else [content]
    parts: list[dict] = []
    for item in items:
        media = _media(item)
        if media and media[1].startswith("image/"):
            parts.append({"type": "image", "artifact": trace.save_image(media[0], media[1]), "mimeType": media[1], "bytes": len(media[0])})
        elif media:
            parts.append({"type": "text", "text": f"[{media[1]} attachment, {len(media[0])} bytes]"})
        elif hasattr(item, "url") and "Image" in type(item).__name__:
            parts.append({"type": "image", "note": "Image passed by URL; not stored."})
        elif isinstance(item, str):
            parts.append({"type": "text", "text": item})
        else:
            parts.append({"type": "text", "text": json.dumps(item, default=str) if not hasattr(item, "__dict__") else str(item)})
    return parts


def _text(parts: list[dict]) -> str:
    return "\n".join(p.get("text", "") for p in parts if p["type"] == "text")


def _args(part: Any) -> Any:
    args = getattr(part, "args", None)
    if isinstance(args, str):
        try:
            return json.loads(args)
        except ValueError:
            return args
    return args


def convert_pydantic_message(trace: Trace, message: Any) -> list[dict]:
    """One Pydantic AI ModelRequest/ModelResponse as trace messages (several roles can share one request)."""
    out: list[dict] = []
    instructions = getattr(message, "instructions", None)
    if instructions:
        out.append({"role": "system", "parts": [{"type": "text", "text": instructions}]})
    for part in getattr(message, "parts", []):
        kind = type(part).__name__
        if kind == "SystemPromptPart":
            out.append({"role": "system", "parts": [{"type": "text", "text": part.content}]})
        elif kind == "UserPromptPart":
            out.append({"role": "user", "parts": _content_parts(trace, part.content)})
        elif kind == "ToolReturnPart":
            parts = _content_parts(trace, part.content)
            out.append({"role": "tool", "parts": [{"type": "tool-result", "name": part.tool_name, "id": part.tool_call_id, "content": _text(parts)}] + [p for p in parts if p["type"] == "image"]})
        elif kind == "RetryPromptPart":
            content = part.content if isinstance(part.content, str) else json.dumps(part.content, default=str)
            out.append({"role": "tool", "parts": [{"type": "tool-result", "name": getattr(part, "tool_name", None), "id": getattr(part, "tool_call_id", None), "content": f"Retry: {content}"}]})
        elif kind == "TextPart":
            out.append({"role": "assistant", "parts": [{"type": "text", "text": part.content}]})
        elif kind == "ThinkingPart":
            # Thinking the provider returned as part of the response. Hidden reasoning is never in the transcript.
            if part.content:
                out.append({"role": "assistant", "parts": [{"type": "reasoning", "text": part.content}]})
        elif kind in ("ToolCallPart", "BuiltinToolCallPart"):
            out.append({"role": "assistant", "parts": [{"type": "tool-call", "name": part.tool_name, "id": getattr(part, "tool_call_id", None), "args": _args(part)}]})
        elif kind == "BuiltinToolReturnPart":
            out.append({"role": "tool", "parts": [{"type": "tool-result", "name": part.tool_name, "content": json.dumps(part.content, default=str)[:20000]}]})
    # Adjacent messages of the same role read better merged.
    merged: list[dict] = []
    for message_out in out:
        if merged and merged[-1]["role"] == message_out["role"] and message_out["role"] != "tool":
            merged[-1]["parts"].extend(message_out["parts"])
        else:
            merged.append(message_out)
    return merged


def _usage(usage: Any, reported_by: str) -> dict | None:
    if usage is None:
        return None
    get = lambda name: getattr(usage, name, None)
    if not any(get(n) for n in ("input_tokens", "output_tokens")):
        return None
    details = getattr(usage, "details", None) or {}
    return {"inputTokens": get("input_tokens"), "outputTokens": get("output_tokens"), "cacheReadTokens": get("cache_read_tokens"),
            "cacheWriteTokens": get("cache_write_tokens"), "reasoningTokens": details.get("reasoning_tokens") if isinstance(details, dict) else None,
            "source": "measured", "reportedBy": reported_by}


def record_model(trace: Trace, model: Any, *, name: str | None = None):
    """Wraps a Pydantic AI model (or model string such as 'openai:gpt-5.4-mini') for Browser Use 1.x so every
    request is recorded exactly as sent: messages, images and tool names. Pass the result as `Agent(llm=...)`."""
    from contextlib import asynccontextmanager
    from pydantic_ai.models import infer_model
    from pydantic_ai.models.wrapper import WrapperModel

    base = infer_model(model) if isinstance(model, str) else model
    state = {"sent": []}  # serialized messages of the previous request and its response
    trace._exact_model_calls = getattr(trace, "_exact_model_calls", 0)

    def record(messages: list, parameters: Any, response: Any, started: float, failure: BaseException | None) -> None:
        converted = [m for message in messages for m in convert_pydantic_message(trace, message)]
        serialized = [json.dumps(m, sort_keys=True, default=str) for m in converted]
        prior = state["sent"]
        same_prefix = len(prior) <= len(serialized) and serialized[:len(prior)] == prior
        delivered = converted[len(prior):] if same_prefix else converted
        reply = convert_pydantic_message(trace, response) if response is not None else []
        state["sent"] = serialized + [json.dumps(m, sort_keys=True, default=str) for m in reply]
        tools = [t.name for t in (getattr(parameters, "function_tools", None) or [])] + [t.name for t in (getattr(parameters, "output_tools", None) or [])]
        trace._exact_model_calls += 1
        trace.model({
            "provider": getattr(base, "system", None), "model": name or getattr(response, "model_name", None) or getattr(base, "model_name", None),
            "operation": "browser-use model request", "fidelity": "exact",
            "fidelityNote": "Every message Pydantic AI sent for this request. When earlier messages are unchanged, they are counted in priorMessages and shown in the previous model calls."
            if same_prefix and prior else "Every message Pydantic AI sent for this request.",
            "request": {"messages": delivered, "tools": tools or None, "priorMessages": len(prior) if same_prefix and prior else None},
            "response": {"messages": reply} if reply else None,
            "usage": _usage(getattr(response, "usage", None), getattr(response, "provider_name", None) or "model provider"),
        }, ts=started, duration_ms=(time.time() - started) * 1000)
        if failure is not None:
            trace.emit("error", {"message": f"Model request failed: {failure}", "where": "model"})

    class RecordingModel(WrapperModel):
        async def request(self, messages, model_settings, model_request_parameters):
            started = time.time()
            try:
                response = await super().request(messages, model_settings, model_request_parameters)
            except BaseException as error:
                record(messages, model_request_parameters, None, started, error)
                raise
            record(messages, model_request_parameters, response, started, None)
            return response

        @asynccontextmanager
        async def request_stream(self, messages, model_settings, model_request_parameters, run_context=None):
            started = time.time()
            async with super().request_stream(messages, model_settings, model_request_parameters, run_context) as stream:
                yield stream
            record(messages, model_request_parameters, stream.get(), started, None)

    return RecordingModel(base)


def _cell_error(text: str) -> str | None:
    marker = "Traceback (most recent call last)"
    if marker in text:
        return text[text.index(marker):]
    for line in text.splitlines():
        if line.startswith(("Error:", "TimeoutError", "Exception:")):
            return line
    return None


def record_result(trace: Trace, result: Any, *, agent: Any = None, copy_workspace: bool = True) -> None:
    """Records a Browser Use 1.x result: model calls (reconstructed from the transcript unless `record_model`
    already recorded them exactly), every Python cell with its output, run usage and cost, the judge's verdict
    and the files the agent left in its workspace."""
    if generation(result) != 1:
        raise TypeError("record_result expects a Browser Use 1.x result; use record_history for 0.x")
    exact = getattr(trace, "_exact_model_calls", 0) > 0
    messages = list(result.messages or [])
    workspace = Path(agent.workspace) if agent is not None and getattr(agent, "workspace", None) else None
    cell_files = sorted((workspace / ".browser-use" / "cells").glob("*.txt")) if workspace else []
    cells = 0
    returns: dict[str, tuple[Any, Any]] = {}
    for message in messages:
        for part in getattr(message, "parts", []):
            if type(part).__name__ in ("ToolReturnPart", "RetryPromptPart") and getattr(part, "tool_call_id", None):
                returns[part.tool_call_id] = (part, message)
    previous = 0
    step = 0
    for position, message in enumerate(messages):
        if type(message).__name__ != "ModelResponse":
            continue
        step += 1
        trace.step = step
        started = getattr(message, "timestamp", None)
        converted = convert_pydantic_message(trace, message)
        goal = next((p["text"] for m in converted for p in m["parts"] if p["type"] == "text"), None)
        trace.emit("agent.step", {"index": step, "goal": (goal or "")[:300] or None}, ts=started)
        if not exact:
            request = [m for earlier in messages[previous:position] for m in convert_pydantic_message(trace, earlier)]
            trace.model({
                "provider": getattr(message, "provider_name", None), "model": getattr(message, "model_name", None),
                "operation": "browser-use model request", "fidelity": "reconstructed",
                "fidelityNote": "Rebuilt from result.messages: the messages new since the previous call. Browser Use may trim or compact context before sending, and the transcript has secrets redacted; wrap the model with imge.browser_use.record_model for the exact request.",
                "request": {"messages": request, "priorMessages": previous or None},
                "response": {"messages": converted},
                "usage": _usage(getattr(message, "usage", None), getattr(message, "provider_name", None) or "model provider"),
            }, ts=started)
        previous = position + 1
        for part in message.parts:
            if type(part).__name__ != "ToolCallPart" or part.tool_name != "python":
                continue
            args = _args(part)
            code = args.get("code", "") if isinstance(args, dict) else str(args)
            returned = returns.get(part.tool_call_id)
            output_parts = _content_parts(trace, returned[0].content) if returned else []
            output = _text(output_parts)
            ended = getattr(returned[0], "timestamp", None) if returned else None
            duration = (ended - started).total_seconds() * 1000 if isinstance(ended, datetime) and isinstance(started, datetime) else None
            data = {"language": "python", "code": code, "output": output or None, "error": _cell_error(output) if returned else "No result: the run ended before this cell returned."}
            if cells < len(cell_files):
                artifact = trace.save_file(f"cell-{cells + 1:04d}.txt", cell_files[cells])
                data["outputArtifact"] = artifact["artifact"]
            cells += 1
            trace.emit("code.cell", data, ts=started, duration_ms=duration)
            for image in (p for p in output_parts if p["type"] == "image"):
                trace.emit("browser.observation", {"name": "screenshot", "screenshot": image["artifact"]}, ts=ended or started)
    trace.step = None
    judgement = getattr(result, "judgement", None)
    if judgement is not None:
        details = judgement.model_dump() if hasattr(judgement, "model_dump") else dict(judgement)
        trace.emit("judgement", {"success": details.get("success"), "reason": details.get("failure_reason") or details.get("description"), "details": details, "reportedBy": "browser-use judge"})
    if copy_workspace and workspace and workspace.exists():
        for path in sorted(workspace.rglob("*")):
            relative = path.relative_to(workspace)
            if not path.is_file() or relative.parts[0] == ".browser-use" or path.stat().st_size > MAX_ARTIFACT_BYTES:
                continue
            saved = trace.save_file("ws-" + "-".join(relative.parts), path)
            trace.emit("artifact", {"name": str(relative).replace("\\", "/"), "artifact": saved["artifact"], "bytes": saved["bytes"], "origin": "browser-use workspace"})
    usage = dict(result.usage or {})
    status = _STATUS.get(result.status, "unknown")
    if status == "completed" and result.success is False:
        status = "failed"
    trace.end(status, error=result.error, output=result.text or None,
              usage={"inputTokens": usage.get("input"), "outputTokens": usage.get("output"), "cacheReadTokens": usage.get("cache_read"),
                     "cacheWriteTokens": usage.get("cache_write"), "requests": usage.get("requests"), "source": "measured", "reportedBy": "browser-use"} if usage else None,
              cost={"usd": result.cost_usd, "source": "framework", "reportedBy": "browser-use"} if result.cost_usd is not None else None)


# ---------------------------------------------------------------- 0.x

def _message_v0(trace: Trace, message: Any) -> dict:
    role = {"SystemMessage": "system", "UserMessage": "user", "AssistantMessage": "assistant"}.get(type(message).__name__, getattr(message, "role", "user"))
    content = getattr(message, "content", "")
    items = content if isinstance(content, list) else [content]
    parts: list[dict] = []
    for item in items:
        if isinstance(item, str):
            parts.append({"type": "text", "text": item})
        elif getattr(item, "type", None) == "text":
            parts.append({"type": "text", "text": item.text})
        elif getattr(item, "type", None) == "image_url":
            url = getattr(item.image_url, "url", "")
            if url.startswith("data:"):
                import base64
                mime = url[5:url.index(";")]
                data = base64.b64decode(url[url.index(",") + 1:])
                parts.append({"type": "image", "artifact": trace.save_image(data, mime), "mimeType": mime, "bytes": len(data)})
            else:
                parts.append({"type": "image", "note": "Image passed by URL; not stored."})
        elif item is not None:
            parts.append({"type": "text", "text": str(item)})
    for call in getattr(message, "tool_calls", None) or []:
        function = getattr(call, "function", None)
        parts.append({"type": "tool-call", "name": getattr(function, "name", "tool"), "id": getattr(call, "id", None), "args": getattr(function, "arguments", None)})
    return {"role": role, "parts": parts}


class _RecordingChatModel:
    """Delegates to a Browser Use 0.x chat model and records each ainvoke exactly."""

    def __init__(self, trace: Trace, llm: Any):
        self._trace, self._llm = trace, llm
        trace._exact_model_calls = getattr(trace, "_exact_model_calls", 0)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._llm, name)

    async def ainvoke(self, messages, output_format=None, **kwargs):
        started = time.time()
        request = [_message_v0(self._trace, m) for m in messages]
        response = await self._llm.ainvoke(messages, output_format, **kwargs)
        completion = response.completion
        text = completion if isinstance(completion, str) else completion.model_dump_json(exclude_none=True) if hasattr(completion, "model_dump_json") else str(completion)
        usage = response.usage
        self._trace._exact_model_calls += 1
        self._trace.model({
            "provider": getattr(self._llm, "provider", None), "model": getattr(self._llm, "model", None),
            "operation": getattr(output_format, "__name__", None) or "browser-use model request", "fidelity": "exact",
            "fidelityNote": "The messages Browser Use passed to the chat model, before the provider SDK formats them.",
            "request": {"messages": request}, "response": {"messages": [{"role": "assistant", "parts": [{"type": "text", "text": text}]}]},
            "usage": {"inputTokens": usage.prompt_tokens, "outputTokens": usage.completion_tokens, "cacheReadTokens": usage.prompt_cached_tokens,
                      "cacheWriteTokens": usage.prompt_cache_creation_tokens, "source": "measured", "reportedBy": getattr(self._llm, "provider", None) or "chat model"} if usage else None,
        }, ts=started, duration_ms=(time.time() - started) * 1000)
        return response


def record_chat_model(trace: Trace, llm: Any) -> Any:
    """Wraps a Browser Use 0.x chat model (ChatOpenAI, ChatAnthropic, ...) so every request is recorded exactly."""
    return _RecordingChatModel(trace, llm)


def record_history(trace: Trace, history: Any, *, screenshots: bool = True) -> None:
    """Records a Browser Use 0.x AgentHistoryList: per step the goal, the state message the model was shown, the
    actions with their targets and results, and the screenshot after them; then usage, cost and the judge."""
    if generation(history) != 0:
        raise TypeError("record_history expects a Browser Use 0.x AgentHistoryList; use record_result for 1.x")
    exact = getattr(trace, "_exact_model_calls", 0) > 0
    items = list(history.history)
    for i, item in enumerate(items):
        meta, output, state = item.metadata, item.model_output, item.state
        started = meta.step_start_time if meta else None
        duration = (meta.step_end_time - meta.step_start_time) * 1000 if meta else None
        trace.begin_step(output.next_goal if output else None, index=i + 1, ts=started,
                         evaluation=getattr(output, "evaluation_previous_goal", None), memory=getattr(output, "memory", None), url=state.url)
        actions = [a.model_dump(exclude_none=True) for a in (output.action if output else [])]
        if output and not exact:
            parts: list[dict] = []
            if getattr(output, "thinking", None):
                parts.append({"type": "reasoning", "text": output.thinking})
            parts += [{"type": "tool-call", "name": next(iter(a), "action"), "args": next(iter(a.values()), None)} for a in actions]
            trace.model({
                "operation": "browser-use step", "fidelity": "reconstructed" if item.state_message else "unavailable",
                "fidelityNote": "0.x history keeps the browser state message of each step, not the full request (system prompt, earlier steps, screenshot). Wrap the model with imge.browser_use.record_chat_model for the exact request.",
                "request": {"messages": [{"role": "user", "parts": [{"type": "text", "text": item.state_message}]}]} if item.state_message else None,
                "response": {"messages": [{"role": "assistant", "parts": parts}]},
            }, ts=started)
        after = items[i + 1].state.screenshot_path if i + 1 < len(items) else None
        shot = trace.save_image(Path(after).read_bytes()) if screenshots and after and Path(after).exists() else None
        for j, action in enumerate(actions):
            name = next(iter(action), "action")
            result = item.result[j] if j < len(item.result) else None
            element = state.interacted_element[j] if j < len(state.interacted_element or []) else None
            target = None
            if element is not None:
                attributes = element.attributes or {}
                target = {"selector": f"xpath={element.x_path}" if element.x_path else None, "role": (attributes.get("role") or element.node_name or "").lower() or None,
                          "name": getattr(element, "ax_name", None) or attributes.get("aria-label") or attributes.get("name")}
            error = getattr(result, "error", None)
            trace.emit("browser.action", {
                "name": name, "args": action.get(name) if isinstance(action.get(name), dict) else {"value": action.get(name)},
                "target": target, "urlBefore": state.url, "urlAfter": items[i + 1].state.url if i + 1 < len(items) else None,
                "ok": not error, "error": error, "screenshot": shot if j == len(actions) - 1 else None,
                "delivered": {"text": result.extracted_content, "chars": len(result.extracted_content)} if result is not None and result.extracted_content else None,
            }, ts=started, duration_ms=duration if len(actions) == 1 else None)
    trace.step = None
    judgement = history.judgement() if hasattr(history, "judgement") else None
    if judgement:
        trace.emit("judgement", {"success": judgement.get("verdict"), "reason": judgement.get("failure_reason") or judgement.get("reasoning"), "details": judgement, "reportedBy": "browser-use judge"})
    usage = getattr(history, "usage", None)
    done = history.is_done()
    trace.end("completed" if done and history.is_successful() is not False else "failed" if done else "max_steps",
              output=history.final_result(),
              usage={"inputTokens": usage.total_prompt_tokens, "outputTokens": usage.total_completion_tokens, "cacheReadTokens": usage.total_prompt_cached_tokens,
                     "requests": usage.entry_count, "source": "measured", "reportedBy": "browser-use"} if usage else None,
              cost={"usd": usage.total_cost, "source": "framework", "reportedBy": "browser-use"} if usage and usage.total_cost else None)
