# imge

![A recorded browser agent session](assets/demo.gif)

**See what your agent saw.** imge records browser sessions locally and replays screenshots beside the accessibility text your agent received.

## Install

Requires Node.js 20+ and an MCP client.

```bash
npx --yes @imge/cli@latest setup --client codex
```

Choose `cursor`, `claude-code`, `claude-desktop`, or `vs-code` for another client. Omit `--client` to configure all supported clients. Restart the client after setup.

To ask your coding agent to install imge, copy this prompt:

> Install imge for this agent. Identify the client and run `npx --yes @imge/cli@latest setup --client <client> --yes`. After using imge, include a clickable [Open the imge session replay](http://localhost:4747) link in your final answer. The replay server closes with the MCP session; recordings stay on disk.

## Use

Ask the agent to use the **imge browser tools** to visit a site. After its first browser action, imge opens the replay at [http://localhost:4747](http://localhost:4747). The page updates as the session is recorded. It stops when the MCP session ends.

Each step shows the screenshot and three views of the call:

- **Agent view**: the full response the agent received. When Playwright MCP wrote the page snapshot to a file and sent only a link, the step says so.
- **Page state**: the page snapshot after the call, with lines that changed since the previous step marked.
- **Events**: console errors, uncaught exceptions, failed requests and HTTP errors during the call, which the agent does not see.

Snapshot, screenshot, console and network calls are recorded too, as observations. Steps are flagged when the element the agent described shares no words with the element it acted on, when the same call repeats three times, or when a failure repeats. Each step shows an estimate of the tokens the agent received.

From a session you can download a Playwright test built from the code Playwright MCP reported for each successful action, or a single HTML file of the replay to attach to a bug report.

By default, recordings are saved under `~/.imge/mcp/sessions/`. Choose another directory during setup:

```bash
npx --yes @imge/cli@latest setup --client codex --data-dir "/path/to/imge sessions"
```

To change it later, update `IMGE_HOME` in the imge MCP entry for that client, then restart the client. imge leaves existing recordings where they are; it does not move them.

## Record from code

Agents that do not use MCP can write the same recordings with the SDKs. Sessions appear in the same replay.

**Playwright** (TypeScript):

```ts
import { createTrace, instrumentPage } from '@imge/cli/sdk';

const trace = await createTrace({ task: 'Buy the item', secrets: [process.env.SHOP_PASSWORD!] });
const page = instrumentPage(trace, await browser.newPage());
await page.getByRole('button', { name: 'Buy now' }).click();   // recorded with its element, box, URLs and timing
await trace.end({ status: 'completed' });
```

**Stagehand** v3 or v4: wrap the model with `recordStagehandModel` to record every request exactly as sent, pass `stagehandLogger(trace)` as the logger, and call `instrumentStagehand(trace, stagehand)` to record `act`, `observe`, `extract` and `agent` calls with their usage.

**Browser Use** (Python, `pip install ./python`): 1.x and 0.x are both supported.

```python
from imge import Trace
from imge.browser_use import record_model, record_result

trace = Trace.start("Buy the item", framework="browser-use")
agent = Agent("Buy the item", llm=record_model(trace, model))  # model: a Pydantic AI model or "provider:name"; requests recorded exactly
result = await agent.run()
record_result(trace, result, agent=agent)   # Python cells, usage, cost, judge verdict, workspace files
```

For Browser Use 0.x use `record_chat_model` and `record_history`. `imge.browser_use_cloud.follow_run` follows a hosted Browser Use Cloud run and imports its events and recording.

Each step of the replay then shows the action and the element it targeted. Model calls show what was sent and what came back, labelled *exact*, *reconstructed* or *not recorded*. Python cells show their code and output. **Profile** shows where the time went, tool latency (p50/p95), tokens labelled measured or estimated, cost when the provider or framework reported one, and any session video. imge never shows hidden model reasoning: only reasoning text the model returned.

## Cloud browsers

Record an existing Browserbase, Kernel or Browser Use Cloud session:

```bash
BROWSERBASE_API_KEY=... npx --yes @imge/cli@latest attach browserbase <session-id> --follow
```

imge records the provider's metadata, logs or telemetry, console and network errors over CDP, and the session video. It connects outward only, never ends the session, and does not store API keys, signed URLs or live view links. Kernel telemetry can also be sent to a local OTLP/HTTP receiver: `imge otlp --port 4318`.

## Debug runs from your coding agent

`imge debug-mcp` is a second, read-only MCP server that lets Claude Code, Cursor or Codex read your recordings: list sessions, get a diagnosis of a failed run (each failed step with a likely cause, the evidence and a hint), see exactly what the agent received and the page state at any step (with the screenshot), and compare two runs of the same task.

It is not in the npm release yet. From a build of this repository, add it next to imge, for example in `~/.claude.json`:

```json
"imge-debug": { "command": "node", "args": ["/path/to/imge/dist/cli.js", "debug-mcp"] }
```

Then ask your agent things like "why did the last browser run fail?" or "compare the last two runs". The diagnosis comes from rules over the recording, not from a model. Text from web pages is returned as data, marked as untrusted.

## Uninstall

Remove imge from one client and restart it:

```bash
npx --yes @imge/cli@latest uninstall --client codex
```

Use the same client names as above, or omit `--client` to remove imge from all of them. To delete recordings, run `npx --yes @imge/cli@latest clear` and confirm. Uninstalling imge does not delete recordings.

## Development

```bash
bun install
bun run check
bun run build
bun test
```

`bench/compare.mjs` measures what imge adds on top of Playwright MCP and compares builds; see the comment at its top.

imge runs on Node.js 20+ without Bun. Password and payment fields are masked in saved text and screenshots. MIT licensed. Source: [imge-ai/cli](https://github.com/imge-ai/cli).
