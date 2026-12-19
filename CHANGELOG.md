# Changelog

## Unreleased

- Add `imge debug-mcp`, a read-only MCP server that lets coding agents list sessions, diagnose failed runs, read what the agent saw at any step, and compare two runs.
- Classify failed steps by likely cause (stale ref, missing, ambiguous or covered element, dialog, navigation, timeout, script error, lost login, bot check) with the evidence for each.
- Add trace v1: a versioned, validated event log (`trace.jsonl`) for sessions recorded from code and cloud providers. Older sessions open unchanged.
- Add a TypeScript SDK (`@imge/cli/sdk`) with Playwright instrumentation and Stagehand v3/v4 adapters.
- Add a Python SDK (`python/`) with Browser Use 1.x, Browser Use 0.x and Browser Use Cloud adapters.
- Record what was sent to the model, labelled exact, reconstructed or not recorded, apart from browser state.
- Add an action inspector (element, selector, match count, box, URL before and after, time split) and draw the target box on screenshots for every action.
- Add a Profile view: time split, tool latency p50/p95, tokens labelled measured or estimated, cost only from the provider, the framework or your own prices, and session videos.
- Add `imge attach` for Browserbase, Kernel and Browser Use Cloud sessions, and `imge otlp`, a local OTLP/HTTP receiver.
- Mask API keys, bearer tokens, cookies, signed URL parameters and CDP credentials in everything imge writes.
- Store unchanged page snapshots and identical screenshots once: recordings are about half the size of 0.1.3.
- Update Playwright MCP from 0.0.50 to 0.0.87. Clicks no longer wait a fixed second and typing returns at once; action responses link to the page snapshot instead of including it.
- Read the snapshot file Playwright MCP writes and show it as Page state; Agent view shows the full response and says when the agent received only a link.
- Record snapshot, screenshot, console and network calls as observation steps. Keep the screenshot the agent received unless the page holds a secret.
- Record console errors, uncaught exceptions, failed requests and HTTP errors for each step.
- Flag steps whose target does not match the element the agent described, calls repeated three times, and repeated failures.
- Show an estimate of the tokens each step and session sent to the agent.
- Download a session as a Playwright test or as a single HTML file.
- Start Chrome on the first browser call instead of at startup.
- List sessions from a small summary file instead of re-reading every step.
- Find sensitive fields with one query per frame instead of one call per field; masking is unchanged.
- Serve the replay page on Windows.

## 0.1.3

- Start the local replay interface after the first recorded browser action.
- Refresh sessions and steps while the replay page is open.
- Stop the replay server when the MCP session ends; keep recordings on disk.
- Include a clickable replay link in MCP instructions and the setup prompt.
- Choose a recordings directory with `--data-dir` or change it later with `IMGE_HOME`.
- Document setup, use, storage, and uninstall in a shorter README.

## 0.1.0

- Initial public scoped CLI release with MCP setup, local recording, and session replay.
