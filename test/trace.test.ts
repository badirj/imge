import { expect, test } from 'bun:test';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { TraceWriter } = await import('../src/trace/writer.js');
const { parseTraceLine } = await import('../src/trace/schema.js');
const { readSteps, readTrace, listSessions } = await import('../src/storage.js');
const { stepsToTrace, traceToSteps } = await import('../src/trace/convert.js');
const { profileTrace } = await import('../src/trace/profile.js');
const { scrubSecrets } = await import('../src/security.js');
type TraceEvent = import('../src/trace/schema.js').TraceEvent;

const source = { kind: 'sdk' as const, name: 'test' };
const at = (ms: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, ms)).toISOString();

test('the writer validates, scrubs and summarizes every event', async () => {
  const writer = await TraceWriter.create({ source, secrets: ['hunter22'], start: { task: 'Sign in', framework: { name: 'playwright', version: '1.65.1' } } });
  await writer.emit('browser.action', { name: 'fill', args: { selector: '#password', value: 'hunter22' }, ok: true }, { step: 1 });
  await writer.emit('provider.event', { provider: 'browserbase', category: 'network', type: 'request', payload: {
    url: 'https://cdn.example/seg.m4s?X-Amz-Signature=abcdef123456&X-Amz-Credential=me', headers: { authorization: 'Bearer abcdefghijkl123' }, apiKey: 'bb_live_abcdefghijklmnop',
  } });
  // An event that breaks the schema is replaced by an error event instead of being written.
  // @ts-expect-error: deliberately invalid
  expect(await writer.emit('browser.action', { name: 'click' })).toBeNull();
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  expect(await writer.saveImage(png)).toBe(await writer.saveImage(png));
  await writer.end({ status: 'completed' });

  const raw = await readFile(join(writer.directory, 'trace.jsonl'), 'utf8');
  for (const secret of ['hunter22', 'abcdef123456', 'abcdefghijkl123', 'bb_live_abcdefghijklmnop']) expect(raw).not.toContain(secret);
  const lines = raw.trim().split('\n');
  expect(lines.every(line => parseTraceLine(line).event !== null)).toBe(true);
  expect(lines.map(line => JSON.parse(line).type)).toEqual(['session.start', 'browser.action', 'provider.event', 'error', 'session.end']);
  expect(lines.map(line => JSON.parse(line).seq)).toEqual([0, 1, 2, 3, 4]);
  expect((await readdir(writer.directory)).filter(name => name.endsWith('.png'))).toHaveLength(1);

  const summary = (await listSessions()).find(item => item.id === writer.sessionId)!;
  expect(summary).toMatchObject({ traceVersion: 1, task: 'Sign in', actionCount: 1, eventCount: 1, failed: true, source: 'playwright' });
  const steps = await readSteps(writer.sessionId);
  expect(steps.map(step => step.toolName)).toEqual(['fill']);
  expect(steps[0].events?.[0]).toMatchObject({ type: 'network', source: 'browserbase' });
});

test('secret patterns cover keys, tokens and signed URLs', () => {
  const text = [
    'curl -H "x-bb-api-key: bb_live_0123456789abcdef"', 'Authorization: Bearer eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl',
    'wss://connect.browserbase.com?signingKey=abc123def456&sessionId=s1', 'https://user:pa55word@host/x', 'key sk-ant-api03-abcdefghijklmnop',
  ].join('\n');
  const scrubbed = scrubSecrets(text);
  for (const secret of ['0123456789abcdef', 'eyJzdWIiOiIx', 'abc123def456', 'pa55word', 'abcdefghijklmnop']) expect(scrubbed).not.toContain(secret);
  expect(scrubbed).toContain('sessionId=s1');
});

test('legacy MCP steps read as trace v1 and back', () => {
  const step = {
    index: 1, toolName: 'browser_click', kind: 'action' as const, arguments: { target: 'e5', element: 'Save' }, resultText: '### Result\nClicked', agentView: '',
    pageSnapshot: '- button "Save" [ref=e5]', error: null, failureReason: null, startedAt: at(0), endedAt: at(120), durationMs: 120, screenshot: '0001.png',
    target: { ref: 'e5', role: 'button', name: 'Save', matchCount: 1 }, clickPoint: { x: 50, y: 20, width: 800, height: 600 },
    targetBox: { x: 40, y: 10, width: 20, height: 20, viewportWidth: 800, viewportHeight: 600 }, warnings: [], agent: 'claude-code', task: null,
    firstUrl: null, trackingHits: [] as [], events: [{ type: 'console-error' as const, text: 'boom', url: null, at: at(50) }],
    timings: { actionMs: 90, captureMs: 30 },
  };
  const events = stepsToTrace([step]);
  expect(events.map(event => event.type)).toEqual(['session.start', 'browser.action', 'browser.event']);
  const [back] = traceToSteps(events);
  expect(back).toMatchObject({ toolName: 'browser_click', target: { role: 'button', name: 'Save' }, targetBox: step.targetBox, resultText: step.resultText, screenshot: '0001.png' });
  expect(back.clickPoint).toEqual({ x: 50, y: 20, width: 800, height: 600 });
  expect(back.events?.[0]).toMatchObject({ type: 'console-error', text: 'boom' });
});

test('the profile separates model, browser and imge time and never mixes measured with estimated', () => {
  const base = { v: 1 as const, id: 'x', source, parentId: null };
  const events: TraceEvent[] = [
    { ...base, seq: 0, ts: at(0), type: 'session.start' as const, data: {} },
    { ...base, seq: 1, ts: at(0), durationMs: 1000, step: 1, type: 'model.call' as const, data: { model: 'm1', fidelity: 'exact' as const, usage: { inputTokens: 1000, outputTokens: 100, source: 'measured' as const } } },
    { ...base, seq: 2, ts: at(1000), durationMs: 500, step: 1, type: 'browser.action' as const, data: { name: 'click', ok: true, timings: { actionMs: 400, captureMs: 100 }, delivered: { text: 'x', chars: 400 } } },
    { ...base, seq: 3, ts: at(1500), durationMs: 1000, step: 2, type: 'model.call' as const, data: { model: 'm1', fidelity: 'exact' as const, usage: { inputTokens: 2000, outputTokens: 50, source: 'estimated' as const }, cost: { usd: 0.5, source: 'provider' as const } } },
    { ...base, seq: 4, ts: at(2500), durationMs: 300, step: 2, type: 'browser.action' as const, data: { name: 'click', ok: false, error: 'Timeout' } },
    { ...base, seq: 5, ts: at(3000), type: 'session.end' as const, data: { status: 'failed' as const } },
  ];
  const profile = profileTrace(events, { m1: { inputPerMTok: 3, outputPerMTok: 15 } });
  expect(profile.wallMs).toBe(3000);
  expect(profile.time).toEqual({ modelMs: 2000, browserMs: 700, codeMs: 0, imgeMs: 100, untrackedMs: 200 });
  expect(profile.tools.find(tool => tool.name === 'click')).toMatchObject({ count: 2, failures: 1, maxMs: 500 });
  expect(profile.tokens).toMatchObject({ input: 3000, output: 150, measuredCalls: 1, estimatedCalls: 1, deliveredToAgentEstimate: 100 });
  expect(profile.tokens.byModel[0]).toMatchObject({ model: 'm1', calls: 2, source: 'mixed' });
  // One cost from the provider, one from the user's price table (measured usage only): 1000*3/1e6 + 100*15/1e6.
  expect(profile.cost.usd).toBeCloseTo(0.5 + 0.0045, 6);
  expect(profile.cost.sources.sort()).toEqual(['price-config', 'provider']);
});

test('run totals are used only when no call reported usage', () => {
  const base = { v: 1 as const, id: 'x', source };
  const profile = profileTrace([
    { ...base, seq: 0, ts: at(0), type: 'session.start', data: {} },
    { ...base, seq: 1, ts: at(10), type: 'session.end', data: { status: 'completed', usage: { inputTokens: 5000, outputTokens: 300, requests: 4, source: 'measured', reportedBy: 'browser-use' }, cost: { usd: 0.0123, source: 'framework', reportedBy: 'browser-use' } } },
  ]);
  expect(profile.tokens).toMatchObject({ input: 5000, output: 300, runTotalsOnly: { source: 'measured', reportedBy: 'browser-use', requests: 4 } });
  expect(profile.cost).toEqual({ usd: 0.0123, sources: ['framework'], uncostedCalls: 0 });
});

test('a trace with an unreadable line still opens', async () => {
  const writer = await TraceWriter.create({ source });
  await writer.end();
  const { appendFile } = await import('node:fs/promises');
  await appendFile(join(writer.directory, 'trace.jsonl'), '{"v":1,"broken":\n');
  const trace = await readTrace(writer.sessionId);
  expect(trace.invalid).toBe(1);
  expect(trace.events.map(event => event.type)).toEqual(['session.start', 'session.end']);
});
