import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext } from 'playwright';

// Contract tests for the provider adapters. No provider API keys are available here, so a local server answers
// with the response shapes in each provider's public API reference (fixtures below, not captured live traffic).
// The CDP side is real: the provider's connect URL points at a real Chrome that "another application" owns.
// Live tests at the end run only when the matching API key and session id are set.
const { createTrace } = await import('../src/sdk/trace.js');
const { recordProviderSession } = await import('../src/providers/session.js');
const { BrowserbaseProvider } = await import('../src/providers/browserbase.js');
const { KernelProvider } = await import('../src/providers/kernel.js');
const { BrowserUseCloudProvider } = await import('../src/providers/browser-use-cloud.js');
const { OtlpReceiver } = await import('../src/providers/otlp.js');
const { parsePlaylist } = await import('../src/providers/hls.js');
const { parseTraceLine } = await import('../src/trace/schema.js');
// Bun loads modules once for all test files: use the data directory the modules resolved, which may come from an earlier file.
const { DATA_HOME } = await import('../src/config.js');
const { readSteps, readTrace } = await import('../src/storage.js');

const KEYS = { browserbase: 'bb_live_testkey1234567890', kernel: 'sk_kernel_testkey1234567890', browserUse: 'bu_testkey1234567890abcd' };
const SECRETS = ['sigsecret123456', 'signkey-abcdef123456', 'livetoken987654', 'abc123secretcookie', ...Object.values(KEYS)];
const INIT = Buffer.from('ftyp-init-'), SEG0 = Buffer.from('moof-seg0-'), SEG1 = Buffer.from('moof-seg1');
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(32)]);

let chrome: BrowserContext, chromePort = 0, base = '', profile = '';
const state = { kernelConnections: 0, lastEventIds: [] as (string | null)[], kernelDeleted: false, replayPolls: 0, unauthorized: 0 };
const server = createServer((request, response) => route(request, response).catch(() => { response.writeHead(500).end(); }));

function json(response: ServerResponse, body: unknown, status = 200) { response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)); }
function authorized(request: IncomingMessage, header: string, value: string) {
  const ok = request.headers[header] === value;
  if (!ok) state.unauthorized++;
  return ok;
}

async function route(request: IncomingMessage, response: ServerResponse) {
  const url = new URL(request.url!, base);
  const path = url.pathname;
  // ---- CDN for signed media (no API key expected or allowed)
  if (path.startsWith('/cdn/')) {
    if (request.headers['x-bb-api-key'] || request.headers.authorization || request.headers['x-browser-use-api-key']) return json(response, { error: 'API key sent to CDN' }, 400);
    if (url.searchParams.get('Signature') !== 'sigsecret123456') return json(response, {}, 403);
    const body = path.endsWith('init.mp4') ? INIT : path.endsWith('seg0.m4s') ? SEG0 : path.endsWith('seg1.m4s') ? SEG1 : MP4;
    response.writeHead(200, { 'content-type': 'video/mp4' }).end(body);
    return;
  }
  // ---- Browserbase (docs.browserbase.com/reference/api)
  if (path.startsWith('/bb/')) {
    if (!authorized(request, 'x-bb-api-key', KEYS.browserbase)) return json(response, {}, 401);
    const sub = path.slice('/bb/v1/sessions/bb_sess_1'.length);
    if (sub === '') return json(response, { id: 'bb_sess_1', createdAt: '2026-12-19T10:00:00.000Z', startedAt: '2026-12-19T10:00:00.000Z', endedAt: null, expiresAt: '2026-12-19T11:00:00.000Z',
      projectId: 'proj_1', status: 'RUNNING', proxyBytes: 2048, avgCpuUsage: 12, memoryUsage: 300, keepAlive: true, region: 'us-west-2', contextId: null, userMetadata: { team: 'qa' },
      connectUrl: `http://127.0.0.1:${chromePort}`, signingKey: 'signkey-abcdef123456' });
    if (sub === '/logs') return json(response, [
      { method: 'Page.navigate', pageId: 0, sessionId: 'bb_sess_1', frameId: 'F1', loaderId: 'L1', timestamp: 1797674400100,
        request: { timestamp: 1797674400100, params: { url: 'https://shop.test/', headers: { Cookie: 'session=abc123secretcookie' } } }, response: { timestamp: 1797674400350, result: { frameId: 'F1' } } },
      { method: 'Runtime.evaluate', pageId: 0, sessionId: 'bb_sess_1', timestamp: 1797674401000, request: { timestamp: 1797674401000, params: { expression: '1+1' } }, response: { timestamp: 1797674401004, result: { result: { value: 2 } } } },
    ]);
    if (sub === '/replays') return json(response, { pages: [{ pageId: 0, url: 'https://shop.test/', startTimeMs: 0, endTimeMs: 4000 }], pageCount: 1 });
    if (sub === '/replays/0') {
      const signed = (file: string) => `${base}/cdn/bb/${file}?Expires=1797696000&Signature=sigsecret123456`;
      response.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      response.end(['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:2', '#EXT-X-PLAYLIST-TYPE:VOD', `#EXT-X-MAP:URI="${signed('init.mp4')}"`,
        '#EXTINF:2.000,', signed('seg0.m4s'), '#EXTINF:1.500,', signed('seg1.m4s'), '#EXT-X-ENDLIST', ''].join('\n'));
      return;
    }
    if (sub === '/debug') return json(response, { debuggerFullscreenUrl: 'https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=connect.browserbase.com/debug/bb_sess_1?token=livetoken987654',
      debuggerUrl: 'https://x/?token=livetoken987654', wsUrl: 'wss://x/?token=livetoken987654', pages: [{ id: 'P1', url: 'https://shop.test/', title: 'Shop', faviconUrl: '', debuggerUrl: 'https://x/?token=livetoken987654', debuggerFullscreenUrl: 'https://x/?token=livetoken987654' }] });
    return json(response, {}, 404);
  }
  // ---- Kernel (kernel.sh/docs/api-reference)
  if (path.startsWith('/kernel/')) {
    if (!authorized(request, 'authorization', `Bearer ${KEYS.kernel}`)) return json(response, {}, 401);
    if (path === '/kernel/browsers/k_1') return json(response, { session_id: 'k_1', created_at: '2026-12-19T10:00:00.000Z', deleted_at: state.kernelDeleted ? '2026-12-19T10:05:00.000Z' : null,
      cdp_ws_url: `http://127.0.0.1:${chromePort}`, browser_live_view_url: 'https://live.onkernel.com/k_1?jwt=livetoken987654', headless: false, stealth: true, timeout_seconds: 600 });
    if (path === '/kernel/browsers/k_1/telemetry/stream') return kernelStream(request, response);
    if (path === '/kernel/browsers/k_1/replays') return json(response, [{ replay_id: 'r_1', started_at: '2026-12-19T10:00:00.000Z', finished_at: '2026-12-19T10:00:03.000Z', replay_view_url: 'https://x/?token=livetoken987654' }]);
    if (path === '/kernel/browsers/k_1/replays/r_1') {
      if (state.replayPolls++ === 0) { response.writeHead(202, { 'retry-after': '1', 'content-type': 'application/json' }).end('{"status":"processing"}'); return; }
      response.writeHead(200, { 'content-type': 'video/mp4' }).end(MP4);
      return;
    }
    return json(response, {}, 404);
  }
  // ---- Browser Use Cloud v4 (docs.browser-use.com/cloud)
  if (path.startsWith('/bu/')) {
    if (!authorized(request, 'x-browser-use-api-key', KEYS.browserUse)) return json(response, {}, 401);
    if (path === '/bu/api/v4/browsers/bs_1') return json(response, { id: 'bs_1', status: 'stopped', liveUrl: 'https://live.browser-use.com/bs_1?token=livetoken987654', cdpUrl: `http://127.0.0.1:${chromePort}`,
      timeoutAt: '2026-12-19T11:00:00.000Z', startedAt: '2026-12-19T10:00:00.000Z', finishedAt: '2026-12-19T10:03:00.000Z', proxyUsedMb: '1.5', proxyCost: '0.01', browserCost: '0.02',
      recordingUrl: `${base}/cdn/bu/bs_1.mp4?X-Amz-Signature=sigsecret123456&Signature=sigsecret123456` });
    return json(response, {}, 404);
  }
  json(response, {}, 404);
}

// Connection 1 sends seq 1, an id-only frame (seq 2), seq 3, then drops. Connection 2 resumes from Last-Event-ID,
// repeats seq 3 and sends 4 and 5; then the session ends and the stream closes.
function kernelStream(request: IncomingMessage, response: ServerResponse) {
  state.kernelConnections++;
  state.lastEventIds.push((request.headers['last-event-id'] as string) ?? null);
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const frame = (seq: number, event?: object) => response.write(`id: ${seq}\n${event ? `data: ${JSON.stringify({ seq, event })}\n` : ''}\n`);
  const us = (ms: number) => (Date.parse('2026-12-19T10:00:00.000Z') + ms) * 1000;
  if (state.kernelConnections === 1) {
    response.write(': keepalive\n\n');
    frame(1, { ts: us(100), type: 'console_error', category: 'console', source: { kind: 'cdp' }, data: { text: 'Uncaught TypeError: x is undefined', url: 'https://shop.test/app.js' } });
    frame(2);
    frame(3, { ts: us(300), type: 'network_response', category: 'network', source: { kind: 'cdp' }, data: { url: 'https://shop.test/api?token=livetoken987654', status: 500, method: 'GET' } });
    setTimeout(() => response.socket?.destroy(), 100);
  } else {
    frame(3, { ts: us(300), type: 'network_response', category: 'network', source: { kind: 'cdp' }, data: { url: 'https://shop.test/api', status: 500 } });
    frame(4, { ts: us(400), type: 'page_navigation', category: 'page', source: { kind: 'cdp' }, data: { url: 'https://shop.test/cart' } });
    frame(5, { ts: us(500), type: 'browser_terminated', category: 'control', source: { kind: 'kernel' }, data: { reason: 'deleted' }, truncated: true });
    state.kernelDeleted = true;
    setTimeout(() => response.end(), 50);
  }
}

async function freePort(): Promise<number> {
  return new Promise(resolve => { const probe = createNetServer().listen(0, () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
}

beforeAll(async () => {
  chromePort = await freePort();
  profile = await mkdtemp(join(tmpdir(), 'imge-provider-chrome-'));
  chrome = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, args: [`--remote-debugging-port=${chromePort}`] });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  server.close();
  await chrome?.close();
  await rm(profile, { recursive: true, force: true }).catch(() => {});
});

async function traceText(sessionId: string) {
  const text = await readFile(join(DATA_HOME, 'sessions', sessionId, 'trace.jsonl'), 'utf8');
  for (const line of text.trim().split('\n')) expect(parseTraceLine(line).error).toBeNull();
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  return text;
}
const browserStillRunning = async () => (await fetch(`http://127.0.0.1:${chromePort}/json/version`)).ok;

test('HLS media playlists resolve init and segment URLs and reject master playlists', () => {
  const playlist = parsePlaylist('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.0,\na.m4s\n#EXTINF:1.25,\nhttps://cdn.test/b.m4s\n', 'https://api.test/v1/s/replays/0');
  expect(playlist).toEqual({ init: 'https://api.test/v1/s/replays/init.mp4', segments: ['https://api.test/v1/s/replays/a.m4s', 'https://cdn.test/b.m4s'], durationMs: 3250 });
  expect(() => parsePlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow.m3u8\n', 'https://a/')).toThrow('Master playlists');
});

test('Browserbase: metadata, CDP logs, live view, CDP attach and the HLS replay as fMP4, without credentials', async () => {
  const trace = await createTrace({ task: 'Browserbase session', provider: { name: 'browserbase', sessionId: 'bb_sess_1' } });
  const provider = new BrowserbaseProvider({ apiKey: KEYS.browserbase, baseUrl: `${base}/bb` });
  const page = chrome.pages()[0] || await chrome.newPage();
  const stop = new AbortController();
  const recording = recordProviderSession(trace, provider, 'bb_sess_1', { follow: true, signal: stop.signal });
  await new Promise(resolve => setTimeout(resolve, 1000));
  await page.setContent('<button onclick="console.error(`bb-page-error`)">Go</button>');
  await page.click('button');
  await new Promise(resolve => setTimeout(resolve, 300));
  stop.abort();
  const result = await recording;
  await trace.end({ status: 'completed' });
  expect(result.skipped).toEqual([]);
  expect(result.recordings).toBe(1);
  const text = await traceText(trace.sessionId);
  const { events } = await readTrace(trace.sessionId);
  const metadata = events.find(event => event.type === 'provider.event' && (event.data as any).type === 'metadata')!.data as any;
  expect(metadata.payload).toMatchObject({ id: 'bb_sess_1', status: 'RUNNING', region: 'us-west-2', metrics: { proxyBytes: 2048, avgCpuUsage: 12, memoryUsage: 300 } });
  expect(text).not.toContain('connectUrl');
  const logs = events.filter(event => event.type === 'provider.event' && (event.data as any).category === 'cdp').map(event => event.data as any);
  expect(logs.map(log => log.type)).toEqual(['Page.navigate', 'Runtime.evaluate']);
  expect(logs[0].payload.durationMs).toBe(250);
  expect(events.find(event => (event.data as any).type === 'live-view')!.data).toMatchObject({ payload: { available: true, pages: [{ title: 'Shop', url: 'https://shop.test/' }] } });
  const video = events.find(event => event.type === 'recording')!.data as any;
  expect(video).toMatchObject({ format: 'fmp4', provider: 'browserbase', pageId: '0', offsetMs: 0, durationMs: 4000, bytes: INIT.length + SEG0.length + SEG1.length });
  expect(await readFile(join(trace.directory, video.artifact))).toEqual(Buffer.concat([INIT, SEG0, SEG1]));
  // Console errors from the owner's page arrive over imge's own CDP connection, and the browser keeps running.
  expect(events.some(event => event.type === 'browser.event' && (event.data as any).text.includes('bb-page-error'))).toBe(true);
  expect(await browserStillRunning()).toBe(true);
  expect(await page.evaluate(() => 2 + 2)).toBe(4);
  // The replay UI's timeline shows provider events as step events.
  expect((await readSteps(trace.sessionId)).length).toBeGreaterThan(0);
}, 60_000);

test('Kernel: SSE telemetry with keepalives, id-only frames, reconnect via Last-Event-ID, dedup, and a 202-then-MP4 replay', async () => {
  const trace = await createTrace({ task: 'Kernel session', provider: { name: 'kernel', sessionId: 'k_1' } });
  const provider = new KernelProvider({ apiKey: KEYS.kernel, baseUrl: `${base}/kernel`, reconnectDelayMs: 50 });
  const result = await recordProviderSession(trace, provider, 'k_1', { follow: true });
  await trace.end({ status: 'completed' });
  expect(result.skipped).toEqual([]);
  expect(state.kernelConnections).toBe(2);
  expect(state.lastEventIds).toEqual([null, '3']);
  expect(provider.stream).toEqual({ lastSeq: 5, reconnects: 1, duplicates: 1, gaps: 0 });
  await traceText(trace.sessionId);
  const { events } = await readTrace(trace.sessionId);
  const telemetry = events.filter(event => event.type === 'provider.event' && typeof (event.data as any).providerSeq === 'number').map(event => event.data as any);
  expect(telemetry.map(item => [item.providerSeq, item.category, item.type])).toEqual([[1, 'console', 'console_error'], [3, 'network', 'network_response'], [4, 'page', 'page_navigation'], [5, 'control', 'browser_terminated']]);
  expect(telemetry[0].payload).toMatchObject({ text: 'Uncaught TypeError: x is undefined', source: { kind: 'cdp' } });
  expect(telemetry[3].payload.truncated).toBe(true);
  // Microsecond timestamps become event times.
  expect(events.find(event => (event.data as any).providerSeq === 4)!.ts).toBe('2026-12-19T10:00:00.400Z');
  expect(events.find(event => event.type === 'recording')!.data).toMatchObject({ format: 'mp4', provider: 'kernel', durationMs: 3000, bytes: MP4.length });
  expect(state.replayPolls).toBe(2);
  expect(await browserStillRunning()).toBe(true);
}, 60_000);

test('Browser Use Cloud: metrics, live view, presigned MP4 without sending the API key to storage', async () => {
  const trace = await createTrace({ task: 'Browser Use Cloud browser', provider: { name: 'browser-use-cloud', sessionId: 'bs_1' } });
  const provider = new BrowserUseCloudProvider({ apiKey: KEYS.browserUse, baseUrl: `${base}/bu/api/v4` });
  expect(provider.capabilities()).toMatchObject({ logs: false, events: false, recordings: true });
  const result = await recordProviderSession(trace, provider, 'bs_1', { cdp: false });
  await trace.end({ status: 'completed' });
  expect(result).toMatchObject({ skipped: [], recordings: 1 });
  await traceText(trace.sessionId);
  const { events } = await readTrace(trace.sessionId);
  expect(events.find(event => (event.data as any).type === 'metadata')!.data).toMatchObject({ payload: { status: 'stopped', metrics: { proxyUsedMb: 1.5, proxyCost: 0.01, browserCost: 0.02 } } });
  expect(events.find(event => (event.data as any).type === 'live-view')!.data).toMatchObject({ payload: { available: false } });
  expect(events.find(event => event.type === 'recording')!.data).toMatchObject({ format: 'mp4', bytes: MP4.length });
  await expect(provider.logs()).rejects.toThrow('does not support logs');
}, 30_000);

test('a provider that refuses a capability is recorded as skipped, not as a failure of the whole import', async () => {
  const trace = await createTrace({ task: 'Wrong key' });
  const result = await recordProviderSession(trace, new BrowserbaseProvider({ apiKey: 'bb_live_wrongkey000000000', baseUrl: `${base}/bb` }), 'bb_sess_1');
  await trace.end({ status: 'failed' });
  expect(result.skipped.length).toBeGreaterThanOrEqual(3);
  expect(result.skipped.join('\n')).toContain('HTTP 401');
  const text = await traceText(trace.sessionId);
  expect(text).not.toContain('bb_live_wrongkey000000000');
});

test('OTLP/HTTP JSON logs and traces on 127.0.0.1, with Kernel seq deduplication', async () => {
  const receiver = new OtlpReceiver();
  const port = await receiver.listen(0);
  const record = (seq: number, type: string) => ({ timeUnixNano: String(Date.parse('2026-12-19T10:00:01.000Z') * 1e6), body: { stringValue: `${type} body` },
    attributes: [{ key: 'kernel.session_id', value: { stringValue: 'k_2' } }, { key: 'kernel.event.seq', value: { intValue: String(seq) } }, { key: 'kernel.event.category', value: { stringValue: 'console' } }, { key: 'kernel.event.type', value: { stringValue: type } }] });
  const logs = { resourceLogs: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'kernel-browser' } }] }, scopeLogs: [{ logRecords: [record(1, 'console_log'), record(2, 'console_error'), record(1, 'console_log')] }] }] };
  const post = (path: string, body: unknown, type = 'application/json') => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) });
  expect((await post('/v1/logs', logs)).status).toBe(200);
  expect((await post('/v1/logs', logs, 'application/x-protobuf')).status).toBe(415);
  expect((await post('/v1/traces', { resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'stagehand' } }] }, scopeSpans: [{ spans: [{ traceId: 't1', spanId: 's1', name: 'act', startTimeUnixNano: '1797674400000000000', endTimeUnixNano: '1797674400250000000', attributes: [] }] }] }] })).status).toBe(200);
  const sessions = await receiver.sessions();
  await receiver.close();
  expect(receiver.received).toBe(3);
  expect(receiver.duplicates).toBe(1);
  const kernel = await readTrace(sessions[0]);
  expect(kernel.events.filter(event => event.type === 'provider.event').map(event => (event.data as any).type)).toEqual(['console_log', 'console_error']);
  const span = (await readTrace(sessions[1])).events.find(event => event.type === 'provider.event')!;
  expect(span.durationMs).toBe(250);
});

// ---- Live checks against the real services: set the key and an existing session id to run them.
for (const [name, Provider, key, session] of [
  ['browserbase', BrowserbaseProvider, 'BROWSERBASE_API_KEY', 'IMGE_TEST_BROWSERBASE_SESSION'],
  ['kernel', KernelProvider, 'KERNEL_API_KEY', 'IMGE_TEST_KERNEL_SESSION'],
  ['browser-use-cloud', BrowserUseCloudProvider, 'BROWSER_USE_API_KEY', 'IMGE_TEST_BROWSER_USE_SESSION'],
] as const) {
  test.skipIf(!process.env[key] || !process.env[session])(`live ${name}: records an existing session and leaves it running`, async () => {
    const trace = await createTrace({ task: `Live ${name}` });
    const provider = new Provider();
    const before = await provider.metadata(process.env[session]!);
    const result = await recordProviderSession(trace, provider, process.env[session]!, { recordings: true });
    await trace.end({ status: 'completed' });
    const after = await provider.metadata(process.env[session]!);
    expect(after.status).toBe(before.status);
    const text = await readFile(join(trace.directory, 'trace.jsonl'), 'utf8');
    expect(text).not.toContain(process.env[key]!);
    for (const line of text.trim().split('\n')) expect(parseTraceLine(line).error).toBeNull();
    console.log(name, result);
  }, 300_000);
}
