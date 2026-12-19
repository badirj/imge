# imge improvement plan

This file tracks the work that turns imge from a session replay for Playwright MCP into a local
debugging platform for browser agents. Every item has a status:

- **planned**: not started.
- **partial**: some of it works; the item says what is missing.
- **implemented**: the code exists, but no automated test or real run covers it yet.
- **verified**: an automated test or a real run covers it, and the item names that test or run.

An item reaches "verified" only through a test or run that this file names. Work that has not been tested is never marked "verified".

## 1. Audit (December 2026)

The repository has no AGENTS.md or CLAUDE.md. The README, the CHANGELOG and the source code are the
only documentation.

### What exists

| Area | State before this plan |
|---|---|
| Recording | `imge mcp` is an MCP stdio proxy in front of `@playwright/mcp`. It records one step per tool call to `~/.imge/mcp/sessions/<id>/steps.jsonl`, plus screenshots. |
| Privacy | Masks password, card and CVC fields in screenshots (including iframes and shadow DOM) and masks the values typed into them in the stored text. |
| Replay | A Hono server on 127.0.0.1:4747 serves a React UI with a timeline, screenshots, click points and the snapshot the agent saw. |
| Setup | Edits the configuration of Claude Code, Claude Desktop, Cursor, VS Code and Codex. |
| Tests | Bun unit tests, plus integration tests that drive a real Chrome through the proxy. |

### Gaps against the platform spec

| Spec item | Before |
|---|---|
| Versioned trace schema | Missing. `Step` had no version number, and only the MCP proxy could write it. |
| SDKs (TypeScript, Python) | Missing. Agents that do not use MCP could not record at all. |
| Browser Use, Stagehand | Missing. |
| Model observation capture | Partial. It showed the MCP response, which is what the agent received from the browser tool, but nothing about model input. |
| Action inspector | Partial. It showed the target role and name, the match count and the click point. |
| Visual element mapping | Partial. Click points only. |
| Token and cost profiler | Missing. |
| Latency profiler | Missing. Only a per-step duration was recorded. |
| Browser providers (Browserbase, Kernel, Browser Use Cloud) | Missing. |

## 2. Architecture decisions

**D1. Trace v1 is a JSONL event log next to the legacy steps.**
- SDK and provider sessions write `trace.jsonl`.
- Each line is one `TraceEvent` with `v: 1`, a per-session `seq`, a `type`, a `source` and `data`. The schema is in `src/trace/schema.ts` and is validated with zod. The Python writer emits the same format.
- MCP sessions keep writing `steps.jsonl`, so recordings made by older versions stay readable. The reader converts them to trace events (`stepsToTrace`), so every session can be read as a trace.
- The replay UI keeps one timeline: the reader also converts trace events to steps (`traceToSteps`), in time order.
- An event that fails validation is never written as such: the writer records an `error` event in its place.

**D2. Browser state is kept apart from what the model received.**
- `browser.observation` and `browser.action` record what imge or the framework saw in the browser.
- `model.call` records what was sent to the model and what came back. `fidelity` says how faithfully:
  - `exact`: recorded at the model client, as sent (Stagehand client wrapper, Browser Use `record_model` / `record_chat_model`).
  - `reconstructed`: rebuilt after the run from what the framework kept (Browser Use `result.messages`, 0.x state messages).
  - `unavailable`: only the result and usage are known (Stagehand calls made with a model name, not a client).
- The UI labels the two differently. imge never claims to show hidden model reasoning. It shows reasoning only when the model returned it as visible output, labelled "Returned reasoning".

**D3. Measured and estimated numbers are never mixed.**
- `usage.source` is `measured` when the model provider or the framework reported the tokens, and `estimated` when imge counted characters.
- Run totals (for example Browser Use `result.usage`) count only when no call reported its own usage, so tokens are never counted twice.
- `cost.source` is `provider`, `framework` or `price-config`.
- imge ships no price table. A cost is shown only when the provider or framework reported it, or when the user wrote prices in `~/.imge/prices.json` (or `IMGE_PRICES`), and price-config costs apply only to measured usage.

**D4. Framework adapters are separate from browser provider adapters.**
- Framework adapters translate what an agent framework produces into trace events: Playwright (`instrumentPage`), Stagehand v3/v4, Browser Use 0.x, Browser Use 1.x and Browser Use Cloud runs.
- Provider adapters read infrastructure: Browserbase, Kernel and Browser Use Cloud browsers. They implement `BrowserProvider` in `src/providers/types.ts`:
  - `capabilities()`: which of attach, metadata, logs, events, recordings, liveView and metrics it supports
  - `metadata()`: status, times, region and resource metrics, without credentials
  - `cdpEndpoint()`: where to attach
  - `logs()`, `events()`: provider records, already normalized to `provider.event`
  - `recordings()`: video references whose `fetch()` keeps signed URLs inside the call
  - `liveView()`: whether a live view exists and its pages, without the link
- An unsupported method throws `UnsupportedCapability`. `recordProviderSession()` (`src/providers/session.ts`) checks `capabilities()` first, and records what fails as skipped instead of failing the whole import.

**D5. One CDP instrumentation layer.**
- Local Chrome, Browserbase, Kernel and Browser Use Cloud browsers all expose CDP.
- `src/cdp/attach.ts` connects to any of them with Playwright `connectOverCDP` and listens with the existing `PageEvents`.
- `disconnect()` closes only imge's own connection. imge has no code path that closes a remote browser or ends a provider session.

**D6. Video is an artifact, not an event stream.**
- MP4 files, and HLS replays imported as fragmented MP4, are stored as `recording` events with their own time offset.
- The UI plays them in the Profile view. It never turns video into DOM events.

**D7. Secrets stay out of traces.**
- `scrubSecrets()` and `scrubValue()` (`src/security.ts`, mirrored in `python/imge/security.py`) run on everything before it is written:
  - API keys by prefix, bearer and basic tokens, JWTs, `key: value` credential headers
  - signed URL parameters such as `X-Amz-*`, `Signature`, `signingKey`, `jwt`, `token` and `sig`
  - credentials in URLs, and object keys named like secrets (cookie, authorization, password, token, signingKey)
  - any value the caller registered as a secret
- Provider API keys are read from the environment, sent only in headers to the provider's API (never to storage hosts that serve signed media), and never written.
- Live view links are not stored.

**D8. Local first.**
- Telemetry is pulled with outbound connections (SSE, polling), so no local collector has to be exposed publicly.
- The optional OTLP receiver (`imge otlp`) listens only on 127.0.0.1.
- Nothing is sent to a remote service unless the user configures it explicitly.

## 3. Checklist

### P0

| # | Item | Status | Evidence |
|---|---|---|---|
| 0.1 | Recording size regression (+57% against 0.1.3) | verified | `bench/compare.mjs` (`ROUNDS=1 N=10`): 1388 KB against 2534 KB for 0.1.3 on the same calls; images 733 KB against 1660 KB. Snapshots are stored once, or as a line patch when that is under half the size; identical screenshots are stored once. `test/integration.mjs pass` asserts no image is written twice; `insights` asserts deduplicated snapshots are restored by the API; `test/recording.test.ts` covers `linePatch`/`applyPatch`. |
| 0.2 | Trace schema v1, writer and reader | verified | `test/trace.test.ts` (writer, scrubbing, summary, legacy round-trip, unreadable lines). `test/python.test.ts` validates every line the Python SDK writes, in all four scenarios, with the TS schema. `test/integration.mjs insights` reads legacy MCP sessions through `/api/sessions/:id/trace`. |
| 0.3 | Latency profiler | verified | `profileTrace()`: wall time split into model, browser, code, imge and untracked time (overlaps not counted twice), p50/p95/max/failures per tool, slowest events. `test/trace.test.ts` checks the split; `test/integration.mjs insights` checks `/profile` on a real MCP session; the Profile view was checked in the browser on Browser Use and Kernel sessions. |
| 0.4 | Action inspector | verified | Per action: selector or ref, role, name, match count, box, URL before and after, time split (action, inspect, capture), arguments, events, error; page diff in Page state. `test/sdk.test.ts` and `test/integration.mjs insights` assert the recorded fields; the Inspector tab was checked in the browser. |
| 0.5 | Visual element mapping | verified | The target box is drawn for every action that recorded one (every MCP action that names an element, and the first field of fill_form; every SDK locator action), not only clicks. Checked in the browser: the box lands on the clicked button. A misalignment when the screenshot panel was shorter than the image was found and fixed. |
| 0.6 | TypeScript SDK and Playwright instrumentation | verified | `import { createTrace, instrumentPage } from '@imge/cli/sdk'` (built to `dist/sdk`, types in `dist/types`). `test/sdk.test.ts` records real Playwright actions, including masking a password fill. Overhead on a real app: section 6. |
| 0.7 | Stagehand v3/v4 adapter | verified | `test/stagehand.test.ts` runs Stagehand 4.5.0 and 3.7.5 locally against Chrome with a scripted model client: exact model calls, `act` as an action, `observe`/`extract` as observations, Stagehand log lines, password masked. |
| 0.8 | Python SDK | verified | `pip install ./python` in a clean venv installs `imge` (no dependencies). `test/python.test.ts` (writer scenario) validates its output with the TS schema and checks masking. |
| 0.9 | Browser Use 0.x adapter | verified | `test/python.test.ts` runs a real Browser Use 0.13.14 agent on Chrome with a scripted chat model: goals, actions with element targets (xpath, role, name), screenshots, judge verdict, run usage; exact requests with `record_chat_model`, reconstructed without. Runs when `IMGE_BU0_PYTHON` points to a Python with that version. |
| 0.10 | Browser Use 1.x adapter | verified | `test/python.test.ts` runs a real Browser Use 1.0.12 agent (REPL over CDP) with a scripted Pydantic AI model: Python cells with output and a real traceback, workspace file, measured usage per call and per run, exact requests with `record_model`, reconstructed from `result.messages` without. Runs when `IMGE_BU1_PYTHON` is set. |
| 0.11 | Model observation capture | verified | `model.call` with fidelity (D2). Covered by the Stagehand and Browser Use tests; the Model call view (fidelity label, messages by role, images, tool calls, returned reasoning, usage) was checked in the browser. |
| 0.12 | Token and cost profiler | verified | Totals, per model and per step, each labelled measured or estimated; run totals only without per-call usage. Cost from provider, framework or price config only. `test/trace.test.ts` (provider + price-config, framework run totals), `test/python.test.ts` (Browser Use usage, Cloud provider cost). |

### Browser providers

All provider contract tests run against a local server that answers with the response shapes from each provider's public API reference (December 2026). These fixtures are built from the documentation, not captured from live traffic: no provider API keys were available. The CDP side of each test is real (a real Chrome owned by the test). Live tests run only when a key and session id are set.

| # | Item | Status | Evidence |
|---|---|---|---|
| B.1 | Provider interface and capabilities | verified | `BrowserProvider` (D4), `recordProviderSession`. `test/providers.test.ts`: each provider through the same function; a refused key is recorded as skipped capabilities, not a crash; unsupported calls throw `UnsupportedCapability`. |
| B.2 | Shared CDP attachment | verified | `test/cdp.test.ts` and the Browserbase/Kernel contract tests: attach to a browser another process owns, record its console errors, disconnect, browser and page still work. |
| B.3 | Browserbase | verified on fixtures | Session metadata and metrics (no `connectUrl` or `signingKey` stored), CDP log entries with durations, live view metadata without links, CDP attach with live recording until stopped (`--follow`), HLS media playlist imported as one fragmented MP4 (init + segments), signed segment URLs never stored and no API key sent to the CDN. Live test: `BROWSERBASE_API_KEY` + `IMGE_TEST_BROWSERBASE_SESSION`. |
| B.4 | Stagehand observability | verified | Stagehand log lines (v3 and v4 shapes) and per-call usage go into the trace (`test/stagehand.test.ts`). Stagehand OpenTelemetry spans can go to `imge otlp` (`test/providers.test.ts`, OTLP test); a Stagehand run exporting to it was not tested. |
| B.5 | Kernel | verified on fixtures | SSE telemetry: keepalive comments, id-only frames advancing the cursor, reconnect with `Last-Event-ID` after a dropped connection, `seq` deduplication, gap counting, µs timestamps, category mapping, stop when the session ends; MP4 replay with `202 Retry-After` then download; optional OTLP/HTTP JSON receiver on 127.0.0.1 with `kernel.event.seq` deduplication. Live test: `KERNEL_API_KEY` + `IMGE_TEST_KERNEL_SESSION`. OTLP protobuf encoding is refused (415), not parsed. |
| B.6 | Browser Use Cloud v4 | verified on fixtures | Browser metadata and costs, presigned MP4 download without sending the API key to storage (`test/providers.test.ts`); hosted run following with cursor polling (`after`, `nextAfter`, `hasMore`), event deduplication by id, `browser.ready` correlation, live view link removed, run cost from the provider (`test/python.test.ts`, cloud scenario). Live test: `BROWSER_USE_API_KEY` + `IMGE_TEST_BROWSER_USE_SESSION`. |

### P1 and P2

| Item | Status | Notes |
|---|---|---|
| Capture without changing what the agent sees | planned | Section 6 shows that imge's screenshot and inspection, which run before the proxy returns, give a slow-loading page time to finish. On a real dashboard the agent's next snapshot then shows the loaded page instead of the app shell. A mode that returns first and captures in parallel would remove the effect, at the cost of a screenshot taken slightly after the response. |
| Failure classification | verified | `src/diagnose.ts`: each failed step gets a likely cause (stale ref, element not found, several matches, covered or disabled element, open dialog, navigation error, closed browser, malformed call, timeout, script error, lost login, bot check), the evidence it rests on and a hint. Rules over recorded data, no model. `test/diagnose.test.ts` (error texts in Playwright and Playwright MCP 0.0.87 form, context rules, warnings, page problems the agent never saw); `test/integration.mjs debug` on real recorded runs. On two real sessions recorded before this work it found a stale ref, MCP client timeouts on long `browser_run_code` calls, and a click blocked by the Next.js dev overlay. |
| Debugging MCP server (`imge debug-mcp`) | verified | Read-only tools `list_sessions`, `get_session` (summary, diagnosis, timeline), `get_step` (response the agent received, page state, events, model request and response, code, optional screenshot image, paging) and `compare_sessions` (step alignment, first divergence, time changes). `test/integration.mjs debug` records a passing and a failing run through the real proxy and reads both over stdio. Not yet tried from Claude Code or Cursor themselves. |
| Evaluation and the rest of the spec's P1/P2 | planned | Not started. |
| Live provider verification | planned | Run the gated live tests with real Browserbase, Kernel and Browser Use Cloud keys. |

## 3a. Roadmap: agents that learn from their runs

The next goal is for each run to make the next one cheaper and more reliable. Each step builds on the one before it.

| # | Step | Status | What it means |
|---|---|---|---|
| R.1 | Debugging MCP server and failure classification | verified | Coding agents read recordings as tools: what failed, why it probably failed, what the agent saw. See the two rows above. |
| R.2 | Workflows from successful runs, replayed without a model | planned | Turn a successful session into a parameterised workflow (values typed by the agent become inputs) and run it with `run_workflow`. Elements are found again by role and name, then visible text, then position; when none match, control goes back to the agent. |
| R.3 | Site memory | planned | Per site: how elements are found, which pages load slowly, which errors were seen. Agents read it before visiting the site. |
| R.4 | Recording people | planned | `imge record <url>` opens Chrome and records a person's clicks and typing in the same format, so a workflow can start from a human run. |
| R.5 | Health checks and repair | planned | Run workflows on a schedule; when one breaks, send an outbound webhook and let an agent repair it once with a model, then save the new version. |
| R.6 | Trends across runs | planned | Success rate, time and cost of the same task over time. |

Open problems, in order of difficulty:

- **Which values are inputs.** A recorded value may change every run (an email address) or be fixed (a menu label). Guessing wrong breaks the workflow or leaks data into it.
- **Safe replay.** Steps that cannot be undone (pay, send, delete) must never run without a person's confirmation.
- **Knowing a run succeeded.** A workflow should only come from a run that met its goal; that needs a check or a judge, not just the absence of errors.
- **Local-first scheduling.** Schedules and webhooks run on the user's machine and only call out; nothing needs a public endpoint.

## 4. Compatibility

| Dependency | Tested version | How |
|---|---|---|
| @playwright/mcp | 0.0.87 | MCP proxy, integration tests, benches |
| playwright | 1.65.1 | SDK, CDP attachment, tests |
| Chrome | 159 (Windows) | all browser tests |
| @browserbasehq/stagehand | 4.5.0 and 3.7.5 | `test/stagehand.test.ts` (dev dependencies `stagehand-v4`, `stagehand-v3`) |
| browser-use | 1.0.12 and 0.13.14 | `test/python.test.ts` with `IMGE_BU1_PYTHON` / `IMGE_BU0_PYTHON` |
| pydantic-ai-slim | 2.66.0 | Browser Use 1.x `record_model` |
| Python | 3.11.5 | Python SDK (requires ≥ 3.10) |
| Browserbase REST API v1 | docs, December 2026 | fixtures only; imge calls the REST API directly, no SDK |
| Kernel REST API | docs, December 2026 | fixtures only |
| Browser Use Cloud API v4 | docs, December 2026 | fixtures only |
| A local Next.js 16 dashboard | Next 16.5.1 | real-app bench |

## 5. Known limitations

- **Exact model input needs a wrapper.** Without `recordStagehandModel`, `record_model` or `record_chat_model`, model calls are reconstructed (Browser Use) or usage-only (Stagehand with a model name). The UI labels each one.
- **Browser Use 1.x transcripts are post-run.** `result.messages` may differ from what was sent: Browser Use can trim or compact context, and redacts secrets in it.
- **Browser Use 0.x screenshots** are imported from Browser Use's own files and are not masked by imge.
- **Provider adapters are untested against live services.** They follow the documented API shapes; field names that differ in practice will show up as skipped capabilities, not crashes.
- **Stagehand inside Browserbase** is supported through the same adapters (the Stagehand wrappers plus `imge attach browserbase`), but that combination was not run.
- **No video transcoding.** Without ffmpeg, HLS replays are stored as fragmented MP4, which browsers play but some desktop players do not.
- **Observer effect.** See the first P1 item and section 6.

## 6. Benchmarks

### Recording size and synthetic pages: `bench/compare.mjs`

Same calls against 0.1.3 (GitHub `6bb3c39`) and Playwright MCP 0.0.87 (`ROUNDS=1 N=10`): recording 1388 KB against 2534 KB, of which images 733 KB against 1660 KB. Calls recorded, observations, page errors and warnings are unchanged.

### A real app: `bench/real-app.mjs`

A separate Next.js 16.5.1 dashboard with its API, run locally (not part of imge), with its demo account: sign in, then 9 dashboard pages. Three rounds in alternating order after a warm-up, medians. Windows 10, Chrome 159 headless.

**MCP: an agent through Playwright MCP alone vs through imge.** Each page is a navigate, plus a snapshot because navigate responses carry no element refs in 0.0.87.

| | Playwright MCP | imge | Difference |
|---|---|---|---|
| navigate, per page | 284 ms | 617 ms | +333 ms (screenshot, masking and inspection before the response) |
| snapshot, per page | 23 ms | 126 ms | +103 ms (imge also screenshots snapshot calls; the page is larger, see below) |
| 9 pages after sign-in | 2.9 s | 7.0 s | +4.1 s |
| first call | 512 ms | 2367 ms | imge starts Chrome on the first call; in this bench Playwright MCP's Chrome was started before the clock |
| text returned to the agent | ≈10.7k tokens | ≈17.9k tokens | see the observer effect below |

The recording (22 steps, 22 screenshots) took 2.4 MB, about 110 KB per step on this image-heavy dashboard. 10 steps recorded a URL change, the sign-in click recorded its target box, and no page errors occurred at agent speed.

**Observer effect.** Through Playwright MCP alone, the snapshot taken right after navigate showed only the app shell (3543 characters on every page): the page's data had not loaded yet. Through imge, the 300 ms of capture before the response gave the data time to load, so the same snapshot showed the full page (median 6739 characters). Snapshotting `/inbox` directly, once immediately and once a second later, gives 3543 and 5905 characters, the latter exactly what the agent received through imge. imge does not change the text Playwright MCP returns (identical navigate responses were compared byte for byte), but its timing can change what a slow-loading page shows the agent. The planned non-blocking capture mode (P1) addresses this.

**SDK: a Playwright script alone vs with `instrumentPage`** (goto and hover per page, 20 actions):

| | Tour | Per action | Difference per action |
|---|---|---|---|
| Playwright | 8.4 s | 421 ms | |
| imge SDK without screenshots | 8.3 s | 414 ms | within noise (−8 ms) |
| imge SDK with screenshots | 9.9 s | 494 ms | +73 ms |

The SDK recording (20 actions with screenshots) took 1.9 MB and caught one console error, which occurs when the script leaves a page before its requests finish.
