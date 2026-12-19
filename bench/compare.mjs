// Fair comparison of imge builds and the Playwright MCP versions under them.
//
//   node bench/compare.mjs pw050=direct:<path to @playwright/mcp/cli.js> github=imge:<path to imge cli.js>~pw050 \
//                          pw087=direct:node_modules/@playwright/mcp/cli.js new=imge:dist/cli.js~pw087
//
// direct:<cli> runs Playwright MCP alone on its own Chrome; imge:<cli> runs that imge build's `mcp` command.
// ~name names the direct run an imge run is measured against. Every mode drives the same pages with the
// same calls, as an agent would: when navigate does not return element refs, it asks for a snapshot.
// Modes run in alternating order over ROUNDS rounds. Results go to stdout and to bench/results.json.
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from 'playwright';

const ROUNDS = Number(process.env.ROUNDS || 2), N = Number(process.env.N || 10), WARM = 2, LIST_SESSIONS = Number(process.env.LIST_SESSIONS || 300);
const modes = process.argv.slice(2).map(arg => {
  const [name, rest] = arg.split(/=(.*)/s);
  const [spec, baseline] = rest.split('~');
  const [kind, ...path] = spec.split(':');
  return { name, kind, cli: resolve(path.join(':')), baseline: baseline || null };
});
if (!modes.length || modes.some(mode => !['direct', 'imge'].includes(mode.kind))) { console.error('Usage: node bench/compare.mjs name=direct:<cli.js> name=imge:<cli.js>~baseline ...'); process.exit(1); }

const fields = (n, prefix = 'Field') => Array.from({ length: n }, (_, i) => `<label>${prefix} ${i}<input name="${prefix}${i}"></label>`).join('');
const control = '<button onclick="o.textContent=o.textContent===\'On\'?\'Off\':\'On\'">Toggle</button><p id=o>Off</p><label>Name<input name="name"></label>';
const scenarios = {
  light: control,
  'form-200': control + `<form>${fields(200)}</form>`,
  'table-400': control + `<table>${Array.from({ length: 400 }, (_, i) => `<tr><td>Row ${i}</td><td>${i * 7}</td><td><a href="#${i}">Open</a></td></tr>`).join('')}</table>`,
  'iframes-5x20': control + Array.from({ length: 5 }, (_, i) => `<iframe style="width:300px;height:80px" srcdoc='${fields(20, `F${i}`)}'></iframe>`).join(''),
  password: control.replace('<label>Name<input name="name"></label>', '<label>Name<input type=password name="name"></label>') + `<form>${fields(30)}</form>`,
  // Every click logs a console error and requests a missing URL: the failures an agent never sees.
  noisy: control.replace('<button onclick="', '<button onclick="console.error(\'save failed\');fetch(\'/missing\');') ,
};
const site = createServer((req, res) => {
  if (req.url === '/missing') { res.statusCode = 404; return res.end('missing'); }
  res.setHeader('content-type', 'text/html'); res.end(`<!doctype html><title>Bench</title>${scenarios[req.url.slice(1)] || ''}`);
});
await new Promise(done => site.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${site.address().port}`;

const text = result => result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
const refOf = (snapshot, pattern) => { const match = pattern.exec(snapshot); if (!match) throw new Error(`No ref for ${pattern} in:\n${snapshot.slice(0, 800)}`); return match[1]; };
const median = values => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : NaN; };
async function timed(fn) { const start = performance.now(); const out = await fn(); return [performance.now() - start, out]; }
const port = () => 40000 + Math.floor(Math.random() * 20000);

const calls = [];   // { mode, round, scenario, action, ms, chars, measured }
const runs = [];    // { mode, round, handshakeMs, firstCallMs, recording, fidelity }

async function runMode(mode, round) {
  const work = await mkdtemp(join(tmpdir(), 'imge-compare-'));
  let browser = null;
  const client = new Client({ name: 'bench-agent', version: '1' });
  const [handshakeMs] = await timed(async () => {
    if (mode.kind === 'imge') {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [mode.cli, 'mcp'], cwd: work, stderr: 'pipe',
        env: { ...process.env, IMGE_HOME: work, IMGE_NO_OPEN: '1', IMGE_PLAYER_PORT: String(port()) } }));
    } else {
      const cdp = port();
      browser = await chromium.launchPersistentContext(join(work, 'profile'), { channel: 'chrome', headless: true, args: [`--remote-debugging-port=${cdp}`] });
      for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${cdp}/json/version`)).ok) break; } catch { await new Promise(r => setTimeout(r, 100)); } }
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [mode.cli, `--cdp-endpoint=http://127.0.0.1:${cdp}`], cwd: work, stderr: 'pipe' }));
    }
  });
  const call = async (scenario, action, name, args, measured = true) => {
    const [ms, result] = await timed(() => client.callTool({ name, arguments: args }));
    if (result.isError) throw new Error(`${mode.name} ${name}: ${text(result)}`);
    calls.push({ mode: mode.name, round, scenario, action, ms, chars: text(result).length, measured });
    return result;
  };
  let firstCallMs = 0, callCount = 0;
  try {
    const element = (await client.listTools()).tools.find(tool => tool.name === 'browser_click')?.inputSchema?.properties?.target ? 'target' : 'ref';
    for (const scenario of Object.keys(scenarios)) {
      let snapshot = '';
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        snapshot = text(await call(scenario, 'navigate', 'browser_navigate', { url: `${base}/${scenario}` }));
        if (!firstCallMs) firstCallMs = performance.now() - start;
        callCount++;
      }
      // An agent needs element refs before it can act. Newer Playwright MCP sends them only on request.
      if (!/\[ref=[\w-]*e\d+\]/.test(snapshot)) { snapshot = text(await call(scenario, 'snapshot-for-refs', 'browser_snapshot', {})); callCount++; }
      const button = refOf(snapshot, /- button "Toggle"[^\n]*\[ref=([\w-]*e\d+)\]/);
      const input = refOf(snapshot, /- textbox "Name"[^\n]*\[ref=([\w-]*e\d+)\]/);
      for (let i = 0; i < N + WARM; i++) { await call(scenario, 'click', 'browser_click', { element: 'Toggle', [element]: button }, i >= WARM); callCount++; }
      for (let i = 0; i < N + WARM; i++) { await call(scenario, 'type', 'browser_type', { element: 'Name', [element]: input, text: `value-${i}` }, i >= WARM); callCount++; }
    }
    for (let i = 0; i < N; i++) { await call('table-400', 'snapshot', 'browser_snapshot', {}); callCount++; }
  } finally {
    await client.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
  const run = { mode: mode.name, round, handshakeMs, firstCallMs, callCount, work };
  if (mode.kind === 'imge') {
    const id = (await readdir(join(work, 'sessions')))[0];
    const dir = join(work, 'sessions', id);
    const files = await readdir(dir);
    let bytes = 0, imageBytes = 0;
    for (const file of files) { const size = (await stat(join(dir, file))).size; bytes += size; if (/\.(png|jpeg|webp)$/.test(file)) imageBytes += size; }
    const steps = (await readFile(join(dir, 'steps.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    run.sessionDir = dir;
    run.recording = { bytes, imageBytes, screenshots: files.filter(file => /\.(png|jpeg|webp)$/.test(file)).length, steps: steps.length };
    run.fidelity = {
      callsRecorded: steps.length,
      observationsRecorded: steps.filter(step => step.kind === 'observation').length,
      stepsWithPageState: steps.filter(step => (step.agentView || step.pageSnapshot || '').trim()).length,
      stepsWhereAgentSawSnapshot: steps.filter(step => (step.agentView || '').trim()).length,
      pageErrorsRecorded: steps.reduce((sum, step) => sum + (step.events?.length || 0), 0),
      warnings: steps.reduce((sum, step) => sum + step.warnings.length, 0),
      knowsWhatAgentReceived: steps.every(step => typeof step.responseChars === 'number'),
    };
  }
  runs.push(run);
}

for (let round = 0; round < ROUNDS; round++) {
  const order = round % 2 ? [...modes].reverse() : modes;
  for (const mode of order) { process.stderr.write(`round ${round + 1}: ${mode.name}\n`); await runMode(mode, round); }
}
site.close();

// Session list: each imge build lists LIST_SESSIONS copies of a session it recorded itself.
async function listTiming(mode) {
  const sample = runs.find(run => run.mode === mode.name && run.sessionDir);
  const home = await mkdtemp(join(tmpdir(), 'imge-list-'));
  for (let i = 0; i < LIST_SESSIONS; i++) await cp(sample.sessionDir, join(home, 'sessions', `2026-01-01T00-00-00-000Z-${String(i).padStart(8, '0')}`), { recursive: true, filter: source => !/\.(png|jpeg|webp)$/.test(source) });
  const playerPort = port();
  const child = spawn(process.execPath, [mode.cli], { env: { ...process.env, IMGE_HOME: home, IMGE_NO_OPEN: '1', IMGE_PLAYER_PORT: String(playerPort) }, stdio: 'ignore' });
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${playerPort}/api/meta`); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
    const times = [];
    for (let i = 0; i < 7; i++) { const [ms, response] = await timed(() => fetch(`http://127.0.0.1:${playerPort}/api/sessions`)); await response.text(); times.push(ms); }
    return median(times.slice(1));
  } finally { child.kill(); await rm(home, { recursive: true, force: true }).catch(() => {}); }
}
const listing = {};
for (const mode of modes.filter(mode => mode.kind === 'imge')) listing[mode.name] = await listTiming(mode);
for (const run of runs) await rm(run.work, { recursive: true, force: true }).catch(() => {});

// Reports.
const measured = calls.filter(item => item.measured);
const pick = (mode, scenario, action, key = 'ms') => measured.filter(item => item.mode === mode && item.scenario === scenario && item.action === action).map(item => item[key]);
const latency = [];
for (const scenario of Object.keys(scenarios)) for (const action of ['navigate', 'snapshot-for-refs', 'click', 'type', 'snapshot']) {
  if (!modes.some(mode => pick(mode.name, scenario, action).length)) continue;
  const row = { scenario, action };
  for (const mode of modes) {
    const value = median(pick(mode.name, scenario, action));
    row[mode.name] = Number.isNaN(value) ? '-' : Math.round(value);
    if (mode.baseline && !Number.isNaN(value)) row[`${mode.name} +ms`] = Math.round(value - median(pick(mode.baseline, scenario, action)));
  }
  latency.push(row);
}
// One agent task per scenario: 3 navigates, the snapshot it needs for refs, N clicks and N types.
const workflow = Object.keys(scenarios).map(scenario => {
  const row = { scenario };
  for (const mode of modes) {
    const perRound = [...new Set(calls.map(item => item.round))].map(round => calls.filter(item => item.mode === mode.name && item.round === round && item.scenario === scenario && (item.measured || item.action !== 'click' && item.action !== 'type') && item.action !== 'snapshot'));
    row[`${mode.name} ms`] = Math.round(median(perRound.map(items => items.reduce((sum, item) => sum + item.ms, 0))));
    row[`${mode.name} ~tok`] = Math.round(median(perRound.map(items => items.reduce((sum, item) => sum + item.chars, 0))) / 4);
  }
  return row;
});
const perMode = modes.map(mode => {
  const own = runs.filter(run => run.mode === mode.name);
  const row = { mode: mode.name, 'handshake ms': Math.round(median(own.map(run => run.handshakeMs))), 'first call ms': Math.round(median(own.map(run => run.firstCallMs))), calls: own[0].callCount };
  if (own[0].recording) Object.assign(row, { 'recording KB': Math.round(median(own.map(run => run.recording.bytes)) / 1024), 'images KB': Math.round(median(own.map(run => run.recording.imageBytes)) / 1024), screenshots: own[0].recording.screenshots, 'list ms': Math.round(listing[mode.name]) });
  return row;
});
const fidelity = modes.filter(mode => mode.kind === 'imge').map(mode => ({ mode: mode.name, ...runs.find(run => run.mode === mode.name).fidelity }));

console.log('\nLatency per call, median ms (+ms = over its own Playwright MCP)');
console.table(latency);
console.log(`\nOne agent task per scenario: 3 navigates, refs, ${N} clicks, ${N} types (total tool time, tokens received ≈ chars/4)`);
console.table(workflow);
console.log(`\nStartup, recording and the session list (${LIST_SESSIONS} sessions)`);
console.table(perMode);
console.log('\nWhat each recording knows');
console.table(fidelity);
await writeFile(resolve('bench/results.json'), JSON.stringify({ date: new Date().toISOString(), rounds: ROUNDS, n: N, modes, latency, workflow, perMode, fidelity, listing }, null, 2));
