import { expect, test } from 'bun:test';
import { classifyFailure, compareRuns, diagnoseSteps } from '../src/diagnose.js';
import type { Step } from '../src/schema.js';

const { TraceWriter } = await import('../src/trace/writer.js');
const { callDebugTool } = await import('../src/debug-mcp.js');

const step = (index: number, extra: Partial<Step> = {}): Step => ({
  index, toolName: 'browser_click', kind: 'action', arguments: {}, resultText: '', agentView: '', pageSnapshot: null, error: null, failureReason: null,
  startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(), endedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index, 500)).toISOString(),
  durationMs: 500, screenshot: null, target: null, clickPoint: null, warnings: [], agent: null, task: null, firstUrl: null, trackingHits: [], ...extra,
});
const failing = (error: string, extra: Partial<Step> = {}) => step(1, { error, failureReason: error.split('\n')[0], ...extra });

// Error texts in the shape Playwright and Playwright MCP 0.0.87 produce them.
test('failures are classified by the first rule their error text matches', () => {
  const cases: [string, string][] = [
    ["### Error\nError: Ref e42 not found in the current page snapshot. Try capturing new snapshot.", 'stale-ref'],
    ["TimeoutError: locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Checkout' })", 'element-not-found'],
    ["locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Pay' })\n  - locator resolved to <button disabled>Pay</button>\n  - element is not enabled", 'not-interactable'],
    ['locator.click: <div class="overlay"></div> intercepts pointer events', 'not-interactable'],
    ['TimeoutError: locator.click: Timeout 5000ms exceeded.\nCall log:\n\u001b[2m  - waiting for locator(\'aria-ref=e6705\')\u001b[22m\n\u001b[2m      - <nextjs-portal></nextjs-portal> from <script data-nextjs-dev-overlay="true">…</script> subtree intercepts pointer events\u001b[22m', 'not-interactable'],
    ["Error: strict mode violation: getByRole('button', { name: 'Add' }) resolved to 2 elements", 'ambiguous-element'],
    ['Error: page.goto: net::ERR_NAME_NOT_RESOLVED at https://shop.invalid/', 'navigation-failed'],
    ['Error: Target page, context or browser has been closed', 'browser-closed'],
    ['Error: Tool "browser_click" does not handle the modal state.', 'blocked-by-dialog'],
    ['MCP error -32602: Invalid arguments for tool browser_click: target: Required', 'invalid-arguments'],
    ['TimeoutError: page.waitForFunction: Timeout 30000ms exceeded.', 'timeout'],
    ["locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for locator('#save')\n  - locator resolved to <button id=\"save\">Save</button>\n  - attempting click action", 'timeout'],
    ['McpError: MCP error -32001: Request timed out', 'timeout'],
    ['Something odd happened', 'unknown'],
  ];
  for (const [error, category] of cases) expect([error, classifyFailure(failing(error)).category]).toEqual([error, category]);
  expect(classifyFailure(failing(cases[1][0])).evidence[0]).toContain('waiting for getBy');
  expect(classifyFailure(failing('Something odd happened')).confidence).toBe('low');
  // The evidence quotes the whole line, without colour codes, so it names what covered the element.
  expect(classifyFailure(failing(cases[4][0])).evidence[0]).toBe('Error says: "<nextjs-portal></nextjs-portal> from <script data-nextjs-dev-overlay="true">…</script> subtree intercepts pointer events"');
  // A long script that the MCP client gave up on is a timeout, not a script error.
  const gaveUp = classifyFailure(failing('McpError: MCP error -32001: Request timed out', { toolName: 'browser_run_code' }));
  expect(gaveUp.category).toBe('timeout');
  expect(gaveUp.hint).toContain('client request timeout');
});

test('context decides when the error text does not', () => {
  const login = failing('TimeoutError: Timeout 5000ms exceeded.', { urlBefore: 'https://app.example/orders', urlAfter: 'https://app.example/login?next=%2Forders' });
  expect(classifyFailure(login).category).toBe('auth-lost');
  const captcha = failing('Timeout 5000ms exceeded.', { pageSnapshot: '- heading "Verify you are human" [level=1]' });
  expect(classifyFailure(captcha).category).toBe('blocked-by-site');
  const script = failing('ReferenceError: total is not defined', { kind: 'code', toolName: 'python cell' });
  expect(classifyFailure(script).category).toBe('script-error');
  const noisy = failing('Timeout 5000ms exceeded.', { events: [{ type: 'http-error', text: 'GET 503 Service Unavailable', url: 'https://app.example/api', at: '' }] });
  expect(classifyFailure(noisy).evidence.join(' ')).toContain('503');
});

test('a run without failures reports warnings and page problems the agent never saw', () => {
  const steps = [
    step(1, { warnings: ['same-name'], target: { ref: 'e2', role: 'button', name: 'Add to cart', matchCount: 2 } }),
    step(2, { warnings: ['intent-mismatch'], intent: 'Submit order', target: { ref: 'e5', role: 'button', name: 'Cancel', matchCount: 1 } }),
    step(3, { resultText: 'Console: boom', events: [
      { type: 'console-error', text: 'boom', url: null, at: '' },
      { type: 'http-error', text: 'GET 404 Not Found', url: 'https://app.example/missing', at: '' },
    ] }),
    step(4, { urlBefore: 'https://app.example/inbox', urlAfter: 'https://app.example/sign-in' }),
  ];
  const diagnosis = diagnoseSteps(steps);
  expect(diagnosis.status).toBe('warnings');
  expect(diagnosis.issues.map(issue => issue.category)).toEqual(['ambiguous-element', 'wrong-element', 'auth-lost']);
  // "boom" was in the tool result, the 404 was not.
  expect(diagnosis.unseenPageProblems).toMatchObject({ total: 1, byType: { 'http-error': 1 } });
  expect(diagnoseSteps([step(1)]).status).toBe('clean');
});

test('two runs line up by what was done, and the first difference is found', () => {
  const nav = (index: number) => step(index, { toolName: 'browser_navigate', arguments: { url: 'https://app.example/' } });
  const click = (index: number, name: string, extra: Partial<Step> = {}) => step(index, { target: { ref: 'e1', role: 'button', name, matchCount: 1 }, ...extra });
  const a = [nav(1), click(2, 'Size M'), click(3, 'Add to cart')];
  const b = [nav(1), click(2, 'Size M', { durationMs: 2500 }), click(3, 'Add to cart', { error: 'Timeout 5000ms exceeded.', failureReason: 'Timeout 5000ms exceeded.' })];
  const result = compareRuns({ summary: null, steps: a }, { summary: null, steps: b });
  expect(result.sharedSteps).toBe(3);
  expect(result.firstDivergence?.reason).toBe('The same step failed in B only.');
  expect(result.firstDivergence?.b?.step).toBe(3);
  expect(result.largestTimeChanges[0]).toMatchObject({ stepA: 2, deltaMs: 2000 });
  const extra = compareRuns({ summary: null, steps: a }, { summary: null, steps: [nav(1), click(2, 'Accept cookies'), click(3, 'Size M'), click(4, 'Add to cart')] });
  expect(extra.onlyInB.map(item => item.target)).toEqual(['button "Accept cookies"']);
  expect(extra.firstDivergence?.b?.step).toBe(2);
});

test('the debug tools read SDK traces with model calls and failed code cells', async () => {
  const writer = await TraceWriter.create({ source: { kind: 'sdk', name: 'test' }, start: { task: 'Export the report', agent: 'scripted' } });
  await writer.emit('model.call', {
    provider: 'test', model: 'scripted-1', fidelity: 'exact', operation: 'chat',
    request: { messages: [{ role: 'user', parts: [{ type: 'text', text: 'Export the report. '.repeat(50) }] }] },
    response: { messages: [{ role: 'assistant', parts: [{ type: 'tool-call', name: 'python', args: { code: 'export()' } }] }] },
    usage: { source: 'measured', inputTokens: 120, outputTokens: 8 },
  }, { step: 1 });
  await writer.emit('code.cell', { language: 'python', code: 'export()', error: "Traceback (most recent call last):\n  File \"<cell>\", line 1\nNameError: name 'export' is not defined" }, { step: 1 });
  await writer.end({ status: 'failed' });

  const session = await callDebugTool('get_session', { session: writer.sessionId });
  expect(session.isError).toBeUndefined();
  const data = session.structuredContent as any;
  expect(data.diagnosis.failures).toHaveLength(1);
  expect(data.diagnosis.failures[0]).toMatchObject({ step: 2, category: 'script-error', message: "NameError: name 'export' is not defined" });
  expect(data.timeline[0]).toMatchObject({ kind: 'model', model: 'scripted-1', tokens: { input: 120, output: 8, source: 'measured' } });

  const model = (await callDebugTool('get_step', { session: writer.sessionId, step: 1, maxChars: 200 })).structuredContent as any;
  expect(model.model.fidelity).toBe('exact');
  expect(model.model.request[0].parts[0].text).toHaveLength(200);
  expect(model.model.request[0].parts[0].chars).toBe('Export the report. '.length * 50);
  const cell = (await callDebugTool('get_step', { session: writer.sessionId, step: 2 })).structuredContent as any;
  expect(cell.code.text).toBe('export()');
  expect(cell.error).toContain('NameError');

  const listed = (await callDebugTool('list_sessions', { query: 'export the report' })).structuredContent as any;
  expect(listed.sessions.map((item: any) => item.id)).toContain(writer.sessionId);
  expect((await callDebugTool('get_step', { session: writer.sessionId, step: 0 })).isError).toBe(true);
  expect((await callDebugTool('compare_sessions', { a: writer.sessionId, b: writer.sessionId })).isError).toBe(true);
  expect((await callDebugTool('nope')).isError).toBe(true);
});
