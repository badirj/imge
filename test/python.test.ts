import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The Python SDK writes trace v1; every line it writes must pass the TypeScript schema.
// Real Browser Use runs need an interpreter with that version installed: set IMGE_BU1_PYTHON / IMGE_BU0_PYTHON.
const { parseTraceLine } = await import('../src/trace/schema.js');
// Bun loads modules once for all test files: use the data directory the modules resolved, which may come from an earlier file.
const { DATA_HOME } = await import('../src/config.js');
const { readSteps, readTrace, listSessions } = await import('../src/storage.js');
const { profileTrace } = await import('../src/trace/profile.js');

function scenario(name: string, python = process.env.IMGE_PYTHON || 'python'): string[] {
  const run = spawnSync(python, ['python/tests/scenarios.py', name], { env: { ...process.env, IMGE_HOME: DATA_HOME, PYTHONIOENCODING: 'utf-8' }, encoding: 'utf8', timeout: 300_000 });
  if (run.status !== 0) throw new Error(`${name} failed: ${run.stderr.slice(-3000)}`);
  return JSON.parse(run.stdout.trim().split('\n').at(-1)!).sessions;
}
async function lines(id: string) {
  const text = await readFile(join(DATA_HOME, 'sessions', id, 'trace.jsonl'), 'utf8');
  const parsed = text.trim().split('\n').map(line => parseTraceLine(line));
  for (const { error } of parsed) expect(error).toBeNull();
  return { text, events: parsed.map(item => item.event!) };
}

test('the Python writer emits valid trace v1 with secrets masked and a summary', async () => {
  const [id] = scenario('writer');
  const { text, events } = await lines(id);
  for (const secret of ['hunter22-secret', 'abcdef123456', 'bu_abcdefghijklmnopqrstu']) expect(text).not.toContain(secret);
  expect(events.map(event => event.type)).toEqual(['session.start', 'agent.step', 'browser.action', 'provider.event', 'model.call', 'session.end']);
  const summary = (await listSessions()).find(item => item.id === id)!;
  expect(summary).toMatchObject({ traceVersion: 1, task: 'Writer check', actionCount: 1, inputTokens: 3, tokenSource: 'measured' });
});

test('Browser Use Cloud v4: cursor polling, deduplication, correlation and the MP4 import', async () => {
  const [id] = scenario('cloud');
  const { text, events } = await lines(id);
  const provider = events.filter(event => event.type === 'provider.event').map(event => event.data as any);
  // Event 2 is served twice and recorded once.
  expect(provider.filter(item => item.providerSeq !== undefined && item.providerSeq !== null).map(item => item.providerSeq)).toEqual([1, 2, 3]);
  expect(provider.find(item => item.type === 'browser.session').payload).toEqual({ browserSessionId: 'bs_1', runId: 'run_1' });
  expect(text).not.toContain('livetoken123456');
  expect(text).not.toContain('sig123456789');
  expect(text).not.toContain('bu_test_key');
  const recording = events.find(event => event.type === 'recording')!.data as any;
  expect(recording).toMatchObject({ format: 'mp4', provider: 'browser-use-cloud' });
  expect((await readdir(join(DATA_HOME, 'sessions', id)))).toContain(recording.artifact);
  expect(profileTrace(events).cost).toEqual({ usd: 0.042, sources: ['provider'], uncostedCalls: 0 });
});

test.skipIf(!process.env.IMGE_BU1_PYTHON)('Browser Use 1.x: real run, exact and reconstructed model input, cells, errors, workspace', async () => {
  const [exact, rebuilt] = scenario('bu1', process.env.IMGE_BU1_PYTHON);
  for (const id of [exact, rebuilt]) {
    const { text, events } = await lines(id);
    expect(text).not.toContain('hunter22-secret');
    const cells = events.filter(event => event.type === 'code.cell').map(event => event.data as any);
    expect(cells).toHaveLength(2);
    expect(cells[0]).toMatchObject({ language: 'python', output: expect.stringContaining('bought') });
    expect(cells[0].error ?? null).toBeNull();
    expect(cells[1].error).toContain('ZeroDivisionError');
    expect(events.find(event => event.type === 'artifact')?.data).toMatchObject({ name: 'notes.txt' });
    const end = events.find(event => event.type === 'session.end')!.data as any;
    expect(end).toMatchObject({ status: 'completed', output: 'Bought it', usage: { inputTokens: 3300, outputTokens: 72, requests: 3, source: 'measured' } });
    const steps = await readSteps(id);
    expect(steps.filter(step => step.kind === 'code')).toHaveLength(2);
    expect(steps.find(step => step.kind === 'code' && step.error)?.failureReason).toContain('ZeroDivisionError');
  }
  const models = (id: string) => readTrace(id).then(trace => trace.events.filter(event => event.type === 'model.call').map(event => event.data as any));
  const exactCalls = await models(exact);
  expect(exactCalls.map(call => call.fidelity)).toEqual(['exact', 'exact', 'exact']);
  expect(exactCalls[0].request.tools).toEqual(expect.arrayContaining(['python', 'finish']));
  expect(exactCalls[1].request.priorMessages).toBeGreaterThan(0);
  expect(exactCalls.map(call => call.usage.inputTokens)).toEqual([900, 1100, 1300]);
  const rebuiltCalls = await models(rebuilt);
  expect(rebuiltCalls.map(call => call.fidelity)).toEqual(['reconstructed', 'reconstructed', 'reconstructed']);
  // Per-call usage is measured, so the run totals are not added a second time.
  expect(profileTrace((await readTrace(rebuilt)).events).tokens).toMatchObject({ input: 3300, output: 72, measuredCalls: 3 });
}, 300_000);

test.skipIf(!process.env.IMGE_BU0_PYTHON)('Browser Use 0.x: real run, goals, actions with targets, screenshots, judge and usage', async () => {
  const [exact, rebuilt] = scenario('bu0', process.env.IMGE_BU0_PYTHON);
  for (const id of [exact, rebuilt]) {
    const { events } = await lines(id);
    const actions = events.filter(event => event.type === 'browser.action').map(event => event.data as any);
    expect(actions.map(action => action.name)).toEqual(['navigate', 'click', 'done']);
    expect(actions[1].target).toMatchObject({ role: 'button', name: 'Buy now' });
    expect(actions[0].screenshot).toBeTruthy();
    expect(events.filter(event => event.type === 'agent.step').map(event => (event.data as any).goal)).toEqual(['Goal 1', 'Goal 2', 'Goal 3']);
    expect(events.find(event => event.type === 'judgement')?.data).toMatchObject({ success: true });
    expect(events.find(event => event.type === 'session.end')?.data).toMatchObject({ status: 'completed', usage: { inputTokens: 3006, outputTokens: 150 } });
  }
  const exactCalls = (await readTrace(exact)).events.filter(event => event.type === 'model.call').map(event => event.data as any);
  expect(exactCalls.every(call => call.fidelity === 'exact')).toBe(true);
  expect(JSON.stringify(exactCalls[1].request)).toContain('Buy now');
  expect(exactCalls[0].request.messages[0].role).toBe('system');
}, 300_000);
