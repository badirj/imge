# imge for Python

Records browser agent runs in imge's local trace format (v1). The `imge` replay UI shows them next to
MCP sessions. Nothing leaves your machine.

```python
from imge import Trace
from imge.browser_use import record_result, record_model

trace = Trace.start(task="Buy the item", framework="browser-use")
agent = Agent(task, llm=record_model(trace, "openai:gpt-5.4-mini"))   # exact model requests (1.x)
result = await agent.run()
record_result(trace, result, agent=agent)                              # cells, usage, cost, judgement, files
trace.end()
```

Then run `npx @imge/cli` and open http://localhost:4747.

| Browser Use | What is recorded |
|---|---|
| 1.x (tested 1.0.12) | `result.messages` (model calls, Python cells and their output), `result.usage`, `result.cost_usd`, `result.judgement`, workspace files and downloads. `record_model` records every request exactly. |
| 0.x (tested 0.13.14) | `AgentHistoryList`: goals, actions, results, URLs, screenshots, timing, `usage`, the judge. `record_chat_model` records every request exactly. |
| Cloud v4 | Run events through cursor polling (`GET /runs/{id}/events?after=`), the browser session, the MP4 recording. |
