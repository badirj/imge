// Overhead on a real web app (e.g. a Next.js dashboard), in two parts:
//   1. MCP: an agent's calls through Playwright MCP alone vs through imge's proxy.
//   2. SDK: a Playwright script alone vs the same script with imge's instrumentPage (with and without screenshots).
// Both parts sign in and visit the same pages, in alternating order over ROUNDS rounds, after one warm-up pass
// so a dev server's first-visit compilation is not counted.
//
//   BASE=http://localhost:3000 ROUTES=/,/settings LOGIN='/login|Sign in as demo' node bench/real-app.mjs
//
// LOGIN is the sign-in page and the accessible name of the button that signs in; leave it out for apps without sign-in.
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from 'playwright';

if (!process.env.BASE || !process.env.ROUTES) { console.error('Usage: BASE=<app url> ROUTES=/a,/b [LOGIN="/login|Button name"] node bench/real-app.mjs'); process.exit(1); }
const BASE = process.env.BASE;
const ROUTES = process.env.ROUTES.split(',');
const [LOGIN_PATH, LOGIN_BUTTON] = process.env.LOGIN ? process.env.LOGIN.split('|') : [null, null];
const ROUNDS = Number(process.env.ROUNDS || 3);
const PW_MCP = resolve('node_modules/@playwright/mcp/cli.js'), IMGE = resolve('dist/cli.js');
const port = () => 40000 + Math.floor(Math.random() * 20000);
const median = values => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : NaN; };
const sum = values => values.reduce((a, b) => a + b, 0);
const text = result => result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
async function timed(fn) { const start = performance.now(); const out = await fn(); return [performance.now() - start, out]; }
async function sizeOf(dir) { let bytes = 0; for (const file of await readdir(dir)) bytes += (await stat(join(dir, file))).size; return bytes; }

// ---------------------------------------------------------------- MCP
const mcpRuns = [];
async function mcpRun(kind, round) {
  const work = await mkdtemp(join(tmpdir(), 'imge-realapp-'));
  const client = new Client({ name: 'bench-agent', version: '1' });
  let browser = null;
  if (kind === 'imge') {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [IMGE, 'mcp'], cwd: work, stderr: 'pipe', env: { ...process.env, IMGE_HOME: work, IMGE_NO_OPEN: '1', IMGE_PLAYER_PORT: String(port()) } }));
  } else {
    const cdp = port();
    browser = await chromium.launchPersistentContext(join(work, 'profile'), { channel: 'chrome', headless: true, args: [`--remote-debugging-port=${cdp}`] });
    for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${cdp}/json/version`)).ok) break; } catch { await new Promise(r => setTimeout(r, 100)); } }
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [PW_MCP, `--cdp-endpoint=http://127.0.0.1:${cdp}`], cwd: work, stderr: 'pipe' }));
  }
  const calls = [];
  const call = async (step, name, args) => {
    const [ms, result] = await timed(() => client.callTool({ name, arguments: args }));
    if (result.isError) throw new Error(`${kind} ${name} ${step}: ${text(result).slice(0, 400)}`);
    calls.push({ step, name, ms, chars: text(result).length });
    return text(result);
  };
  // As an agent: open a page, ask for refs when the response has none, act on what it sees.
  const open = async (path) => {
    const body = await call(path, 'browser_navigate', { url: BASE + path });
    return /\[ref=[\w-]*e\d+\]/.test(body) ? body : call(path, 'browser_snapshot', {});
  };
  try {
    if (LOGIN_PATH) await signIn();
    for (const route of ROUTES) await open(route);
  } finally {
    await client.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
  async function signIn() {
    const pattern = new RegExp(`button "${escape(LOGIN_BUTTON)}"[^\\n]*\\[ref=([\\w-]*e\\d+)\\]`);
    let login = await open(LOGIN_PATH);
    // The button can appear after a client-side request: wait for it as an agent would.
    if (!pattern.test(login)) { await call('login', 'browser_wait_for', { text: LOGIN_BUTTON }); login = await call('login', 'browser_snapshot', {}); }
    const ref = pattern.exec(login)?.[1];
    if (!ref) throw new Error(`No "${LOGIN_BUTTON}" button on ${LOGIN_PATH}`);
    // Playwright MCP 0.0.87 names the element argument `target`; older versions call it `ref`.
    const element = (await client.listTools()).tools.find(tool => tool.name === 'browser_click')?.inputSchema?.properties?.target ? 'target' : 'ref';
    await call('login', 'browser_click', { element: LOGIN_BUTTON, [element]: ref });
    await call('login', 'browser_wait_for', { time: 1 });
  }
  const run = { kind, round, calls };
  if (kind === 'imge') {
    const [id] = await readdir(join(work, 'sessions'));
    const dir = join(work, 'sessions', id);
    const steps = (await readFile(join(dir, 'steps.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    run.recording = { kb: Math.round(await sizeOf(dir) / 1024), steps: steps.length, screenshots: (await readdir(dir)).filter(file => /\.(png|jpeg)$/.test(file)).length,
      pageEvents: sum(steps.map(step => step.events?.length || 0)), eventKinds: [...new Set(steps.flatMap(step => (step.events || []).map(event => event.type)))],
      urlChanges: steps.filter(step => step.urlBefore && step.urlAfter && step.urlBefore !== step.urlAfter).length, withTargetBox: steps.filter(step => step.targetBox).length };
  }
  mcpRuns.push(run);
  await rm(work, { recursive: true, force: true }).catch(() => {});
}

// ---------------------------------------------------------------- SDK
const sdkRuns = [];
async function sdkRun(kind, round, sdk) {
  const work = await mkdtemp(join(tmpdir(), 'imge-realapp-sdk-'));
  process.env.IMGE_HOME = work;
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const raw = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const trace = kind === 'plain' ? null : await sdk.createTrace({ task: 'Dashboard tour', framework: { name: 'playwright' } });
  const page = trace ? sdk.instrumentPage(trace, raw, { screenshots: kind === 'sdk' }) : raw;
  const actions = [];
  const act = async (step, fn) => { const [ms] = await timed(fn); actions.push({ step, ms }); };
  try {
    if (LOGIN_PATH) {
      await act('login', () => page.goto(BASE + LOGIN_PATH));
      await act('login', () => page.getByRole('button', { name: LOGIN_BUTTON }).click());
      await raw.waitForTimeout(1000);
    }
    for (const route of ROUTES) {
      await act(route, () => page.goto(BASE + route));
      await act(route, () => page.getByRole('heading').first().hover());
    }
  } finally {
    if (trace) await trace.end({ status: 'completed' });
    await browser.close();
  }
  const run = { kind, round, actions };
  if (trace) {
    const { events } = await sdk.readTrace(trace.sessionId);
    run.recording = { kb: Math.round(await sizeOf(trace.directory) / 1024), actions: events.filter(event => event.type === 'browser.action').length,
      browserEvents: events.filter(event => event.type === 'browser.event').length, eventKinds: [...new Set(events.filter(event => event.type === 'browser.event').map(event => event.data.kind))] };
  }
  sdkRuns.push(run);
  await rm(work, { recursive: true, force: true }).catch(() => {});
}

// ---------------------------------------------------------------- run
process.env.IMGE_HOME = await mkdtemp(join(tmpdir(), 'imge-realapp-home-'));
const sdk = await import(resolve('dist/sdk/index.js').replace(/^([A-Z]):/, 'file:///$1:').replaceAll('\\', '/'));
process.stderr.write('warm-up\n');
await sdkRun('plain', -1, sdk);
sdkRuns.length = 0;
for (let round = 0; round < ROUNDS; round++) {
  for (const kind of round % 2 ? ['imge', 'direct'] : ['direct', 'imge']) { process.stderr.write(`round ${round + 1}: mcp ${kind}\n`); await mcpRun(kind, round); }
  for (const kind of round % 2 ? ['sdk', 'sdk-noshots', 'plain'] : ['plain', 'sdk-noshots', 'sdk']) { process.stderr.write(`round ${round + 1}: ${kind}\n`); await sdkRun(kind, round, sdk); }
}

const byStep = (runs, kind, field) => {
  const steps = [...new Set(runs.flatMap(run => run[field].map(item => item.step)))];
  return Object.fromEntries(steps.map(step => [step, median(runs.filter(run => run.kind === kind).map(run => sum(run[field].filter(item => item.step === step).map(item => item.ms))))]));
};
const mcpDirect = byStep(mcpRuns, 'direct', 'calls'), mcpImge = byStep(mcpRuns, 'imge', 'calls');
const mcpTable = Object.keys(mcpDirect).map(step => ({ page: step, 'direct ms': Math.round(mcpDirect[step]), 'imge ms': Math.round(mcpImge[step]), '+ms': Math.round(mcpImge[step] - mcpDirect[step]) }));
const total = (runs, kind, field) => median(runs.filter(run => run.kind === kind).map(run => sum(run[field].map(item => item.ms))));
mcpTable.push({ page: 'TOTAL', 'direct ms': Math.round(total(mcpRuns, 'direct', 'calls')), 'imge ms': Math.round(total(mcpRuns, 'imge', 'calls')), '+ms': Math.round(total(mcpRuns, 'imge', 'calls') - total(mcpRuns, 'direct', 'calls')) });
const chars = kind => median(mcpRuns.filter(run => run.kind === kind).map(run => sum(run.calls.map(call => call.chars))));
const sdkTable = ['plain', 'sdk-noshots', 'sdk'].map(kind => ({ mode: kind, 'tour ms': Math.round(total(sdkRuns, kind, 'actions')), 'per action ms': Math.round(total(sdkRuns, kind, 'actions') / sdkRuns.find(run => run.kind === kind).actions.length),
  '+ms per action': Math.round((total(sdkRuns, kind, 'actions') - total(sdkRuns, 'plain', 'actions')) / sdkRuns.find(run => run.kind === kind).actions.length) }));
console.log(`\n${BASE}: sign in + ${ROUTES.length} pages, ${ROUNDS} rounds, median per page (navigate + snapshot when needed)`);
console.table(mcpTable);
console.log(`Text returned to the agent: direct ${Math.round(chars('direct') / 4)} ~tokens, imge ${Math.round(chars('imge') / 4)} ~tokens`);
console.log('imge recording:', mcpRuns.find(run => run.recording).recording);
console.log('\nPlaywright script vs imge SDK (goto + hover per page)');
console.table(sdkTable);
console.log('SDK recording:', sdkRuns.find(run => run.kind === 'sdk').recording);
await writeFile(resolve('bench/real-app-results.json'), JSON.stringify({ date: new Date().toISOString(), base: BASE, routes: ROUTES, rounds: ROUNDS, mcp: mcpTable, sdk: sdkTable,
  mcpCalls: Object.fromEntries(['direct', 'imge'].map(kind => [kind, mcpRuns.find(run => run.kind === kind).calls])),
  mcpRecording: mcpRuns.find(run => run.recording).recording, sdkRecording: sdkRuns.find(run => run.kind === 'sdk').recording }, null, 2));
