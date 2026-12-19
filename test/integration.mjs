import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from 'playwright';
import sharp from 'sharp';

const mode = process.argv[2];
const page = '<!doctype html><html><head><title>Store</title></head><body><h1>Shop</h1><button id="wrong">Add to cart</button><button id="right" onclick="document.querySelector(\'#cart\').textContent=\'1 item\'">Add to cart</button><p id="cart">Cart empty</p><form><input type="password" aria-label="Password" autocomplete="current-password"><input aria-label="Card number" autocomplete="cc-number"><input aria-label="CVC" autocomplete="cc-csc"><input aria-label="Expiry" autocomplete="cc-exp"></form><button id="nameless"></button></body></html>';
const noisy = '<!doctype html><title>Noisy</title><button onclick="console.error(\'boom\');fetch(\'/missing\')">Save</button><button>Cancel</button>';
const site = createServer((req, res) => {
  if (req.url === '/missing') { res.statusCode = 404; return res.end('missing'); }
  res.setHeader('content-type', 'text/html'); res.end(req.url === '/noisy' ? noisy : page);
});
await new Promise(done => site.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${site.address().port}/`;
const home = await mkdtemp(join(tmpdir(), 'imge-integration-'));
const clients = [];
let browser = null;

function resultText(result) { return result.content.filter(item => item.type === 'text').map(item => item.text).join('\n'); }
// Playwright MCP returns a full snapshot only when asked for one; actions get a file link.
async function snapshot(client) { return resultText(await client.callTool({ name: 'browser_snapshot', arguments: {} })); }
function ref(text, name, nth = 0) { const matches = [...text.matchAll(new RegExp(`- (?:button|textbox) "${name}"[^\\n]*?\\[ref=([\\w-]*e\\d+)\\]`, 'g'))]; assert.ok(matches[nth], `${name} ref`); return matches[nth][1]; }
// Output file names carry timestamps; everything else must match between direct and proxied calls.
const normalize = result => JSON.parse(JSON.stringify(result).replace(/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z/g, 'TIME'));
async function connect(command, args, env = process.env) {
  const cwd = await mkdtemp(join(tmpdir(), 'imge-cwd-'));
  const client = new Client({ name: 'test-agent', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command, args, env, cwd, stderr: 'pipe' }));
  clients.push(client); return client;
}
async function savedSteps() { const id = (await readdir(join(home, 'sessions')))[0]; const dir = join(home, 'sessions', id); const json = await readFile(join(dir, 'steps.jsonl'), 'utf8'); return { id, dir, json, steps: json.trim().split('\n').map(line => JSON.parse(line)) }; }
const imgeEnv = extra => ({ ...process.env, IMGE_HOME: home, IMGE_NO_OPEN: '1', IMGE_PLAYER_PORT: String(48000 + Math.floor(Math.random() * 10000)), ...extra });

try {
  if (mode === 'pass') {
    const profile = await mkdtemp(join(tmpdir(), 'imge-direct-'));
    const port = 39000 + Math.floor(Math.random() * 10000);
    browser = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, args: [`--remote-debugging-port=${port}`] });
    const direct = await connect('node', [resolve('node_modules/@playwright/mcp/cli.js'), `--cdp-endpoint=http://127.0.0.1:${port}`]);
    const proxy = await connect('node', [resolve('dist/cli.js'), 'mcp'], imgeEnv({ IMGE_TASK: 'Try to add a product to cart' }));
    assert.deepEqual(await proxy.listTools(), await direct.listTools());
    const directNav = await direct.callTool({ name:'browser_navigate', arguments:{url} });
    const proxyNav = await proxy.callTool({ name:'browser_navigate', arguments:{url} });
    assert.deepEqual(normalize(proxyNav), normalize(directNav), 'navigate result unchanged');
    const directView = await snapshot(direct), proxyView = await snapshot(proxy);
    assert.equal(proxyView, directView, 'snapshot unchanged');
    const proxyRef = ref(proxyView, 'Add to cart');
    assert.equal(proxyRef, ref(directView, 'Add to cart'));
    const directClick = await direct.callTool({ name:'browser_click', arguments:{element:'Add to cart',target:proxyRef} });
    const proxyClick = await proxy.callTool({ name:'browser_click', arguments:{element:'Add to cart',target:proxyRef} });
    assert.deepEqual(normalize(proxyClick), normalize(directClick), 'click result unchanged');
    const unnamed = /- button \[ref=([\w-]*e\d+)\]/.exec(proxyView);
    assert.ok(unnamed);
    await proxy.callTool({ name:'browser_click', arguments:{element:'unnamed button',target:unnamed[1]} });
    const failure = await proxy.callTool({ name:'browser_click', arguments:{element:'missing button',target:'e999'} });
    assert.ok(failure.isError);
    const saved = await savedSteps();
    const actions = saved.steps.filter(step => step.kind === 'action');
    assert.equal(actions.length, 4);
    assert.equal(saved.steps.filter(step => step.kind === 'observation').length, 1, 'the snapshot call is recorded');
    assert.deepEqual(actions[1].target, { ref: proxyRef, role:'button', name:'Add to cart', matchCount:2 });
    assert.ok(actions[1].warnings.includes('same-name'));
    assert.ok(actions[1].clickPoint?.x > 0);
    assert.ok(actions[2].warnings.includes('unnamed'));
    assert.ok(actions[3].failureReason && actions[3].failureReason !== 'Action failed');
    assert.equal(actions[0].snapshotDelivery, 'file');
    assert.match(actions[0].pageSnapshot, /button "Add to cart"/, 'the snapshot file is read into the step');
    // Identical screenshots are written once and shared by the steps that show them.
    const images = (await readdir(saved.dir)).filter(name => name.endsWith('.png'));
    assert.ok(saved.steps.every(step => step.screenshot && images.includes(step.screenshot)), 'every step points to an image on disk');
    assert.equal(images.length, new Set(saved.steps.map(step => step.screenshot)).size, 'no image is written twice');
  } else if (mode === 'privacy') {
    const proxy = await connect('node', [resolve('dist/cli.js'), 'mcp'], imgeEnv());
    await proxy.callTool({name:'browser_navigate',arguments:{url}});
    const view = await snapshot(proxy);
    const password = 'secret-password-9341', card = '4111111111111111', cvc = '9186', expiry = '11/29';
    const typed = await proxy.callTool({name:'browser_type',arguments:{element:'Password',target:ref(view,'Password'),text:password}});
    assert.equal(typed.isError, undefined, resultText(typed));
    const filled = await proxy.callTool({name:'browser_fill_form',arguments:{fields:[
      {name:'Card number',target:ref(view,'Card number'),type:'textbox',value:card},
      {name:'CVC',target:ref(view,'CVC'),type:'textbox',value:cvc},
      {name:'Expiry',target:ref(view,'Expiry'),type:'textbox',value:expiry},
    ]}});
    assert.equal(filled.isError, undefined, resultText(filled));
    await proxy.callTool({name:'browser_snapshot',arguments:{}});
    const shot = await proxy.callTool({name:'browser_take_screenshot',arguments:{}});
    assert.ok(shot.content.some(item => item.type === 'image'), 'the agent still receives its screenshot');
    const saved = await savedSteps();
    for (const secret of [password,card,cvc,expiry]) assert.ok(!saved.json.includes(secret), `${secret} found on disk`);
    const typeStep = saved.steps.find(step => step.toolName === 'browser_type');
    const fillStep = saved.steps.find(step => step.toolName === 'browser_fill_form');
    const shotStep = saved.steps.find(step => step.toolName === 'browser_take_screenshot');
    assert.equal(typeStep.arguments.text, '••••');
    for (const field of fillStep.arguments.fields) assert.equal(field.value, '••••');
    assert.equal(shotStep.screenshotSource, 'recorder', 'a page holding secrets is stored masked, not as the agent image');
    for (const step of [fillStep, shotStep]) {
      const {data,info} = await sharp(join(saved.dir,step.screenshot)).raw().toBuffer({resolveWithObject:true});
      let maskedPixels = 0;
      for(let i=0;i<data.length;i+=info.channels) if(data[i]===17 && data[i+1]===17 && data[i+2]===17) maskedPixels++;
      assert.ok(maskedPixels>1000, `Expected solid mask boxes in ${step.toolName}, got ${maskedPixels} pixels`);
    }
  } else if (mode === 'player') {
    const playerPort = 48000 + Math.floor(Math.random() * 10000);
    const proxy = await connect('node', [resolve('dist/cli.js'), 'mcp'], imgeEnv({ IMGE_PLAYER_PORT: String(playerPort) }));
    const nav = await proxy.callTool({name:'browser_navigate',arguments:{url}});
    assert.match(resultText(nav), /Page URL:/);
    let sessions = [];
    for (let attempt=0; attempt<30; attempt++) {
      try { sessions = await fetch(`http://127.0.0.1:${playerPort}/api/sessions`).then(response => response.json()); } catch {}
      if (sessions.length) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(sessions.length, 1, 'replay server exposes the saved session');
    assert.equal(sessions[0].stepCount, 1, 'the session list comes from the summary');
    const steps = await fetch(`http://127.0.0.1:${playerPort}/api/sessions/${encodeURIComponent(sessions[0].id)}/steps`).then(response => response.json());
    assert.equal(steps.length, 1, 'the replay page can load the recorded step');
    const index = await fetch(`http://127.0.0.1:${playerPort}/`);
    assert.equal(index.status, 200, 'the replay page itself is served');
    await proxy.close();
    clients.splice(clients.indexOf(proxy), 1);
    let stopped = false;
    for (let attempt=0; attempt<30; attempt++) {
      try { await fetch(`http://127.0.0.1:${playerPort}/api/meta`); }
      catch { stopped = true; break; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(stopped, 'replay server stops with the MCP process');
    assert.ok((await readdir(join(home, 'sessions'))).length > 0, 'recorded sessions remain on disk');
  } else if (mode === 'insights') {
    const playerPort = 48000 + Math.floor(Math.random() * 10000);
    const proxy = await connect('node', [resolve('dist/cli.js'), 'mcp'], imgeEnv({ IMGE_PLAYER_PORT: String(playerPort), IMGE_TASK: 'Save the form' }));
    await proxy.callTool({ name:'browser_navigate', arguments:{ url: `${url}noisy` } });
    const view = await snapshot(proxy);
    await proxy.callTool({ name:'browser_click', arguments:{ element:'Save button', target: ref(view, 'Save') } });
    await proxy.callTool({ name:'browser_click', arguments:{ element:'Submit order button', target: ref(view, 'Cancel') } });
    for (let i = 0; i < 3; i++) await proxy.callTool({ name:'browser_click', arguments:{ element:'Cancel', target: ref(view, 'Cancel') } });
    const { id, dir, steps: raw } = await savedSteps();
    // On disk, snapshots that repeat are stored by reference; the API restores them.
    assert.ok(raw.some(step => step.agentViewFromResult), 'an inline snapshot is not stored twice');
    assert.ok(raw.some(step => step.pageSnapshotFrom !== undefined), 'an unchanged page state is stored by reference');
    const steps = await fetch(`http://127.0.0.1:${playerPort}/api/sessions/${id}/steps`).then(response => response.json());
    assert.ok(steps.every(step => step.pageSnapshotFrom === undefined && step.agentViewFromResult === undefined));
    assert.ok(steps.filter(step => step.toolName === 'browser_click').every(step => /button "Cancel"/.test(step.pageSnapshot)), 'every click has its page state');
    const [navigate, observed, save, mismatch] = steps;
    assert.equal(observed.kind, 'observation');
    assert.match(observed.agentView, /button "Save"/, 'the snapshot the agent asked for is the agent view');
    assert.equal(navigate.snapshotDelivery, 'file');
    assert.equal(navigate.agentView, '', 'a snapshot sent only as a link is not shown as seen');
    const types = save.events.map(event => event.type);
    assert.ok(types.includes('console-error'), `console error recorded: ${types}`);
    assert.ok(types.includes('http-error'), `404 recorded: ${types}`);
    assert.ok(mismatch.warnings.includes('intent-mismatch'));
    assert.ok(!save.warnings.includes('intent-mismatch'));
    assert.ok(steps.at(-1).warnings.includes('repeated'));
    assert.ok(steps.every(step => step.responseChars > 0));
    const summary = JSON.parse(await readFile(join(dir, 'summary.json'), 'utf8'));
    assert.equal(summary.stepCount, steps.length);
    assert.equal(summary.actionCount, steps.length - 1);
    assert.ok(summary.eventCount >= 2);
    const test = await fetch(`http://127.0.0.1:${playerPort}/api/sessions/${id}/test.spec.ts`).then(response => response.text());
    assert.match(test, /test\("Save the form"/);
    assert.match(test, /getByRole\('button', \{ name: 'Save' \}\)\.click\(\)/);
    // Action inspector: where the time went, the URL around the action and the target's box.
    assert.ok(save.timings.actionMs > 0 && save.timings.captureMs >= 0 && save.timings.inspectMs >= 0, JSON.stringify(save.timings));
    assert.ok(Math.abs(save.timings.actionMs + save.timings.captureMs + save.timings.inspectMs - save.durationMs) <= 2);
    assert.equal(save.urlBefore, `${url}noisy`);
    assert.equal(save.urlAfter, `${url}noisy`);
    assert.ok(save.targetBox.width > 0 && save.targetBox.viewportWidth > 0, JSON.stringify(save.targetBox));
    // The same session read as trace v1, with a latency profile.
    const trace = await fetch(`http://127.0.0.1:${playerPort}/api/sessions/${id}/trace`).then(response => response.json());
    assert.equal(trace.format, 'steps');
    assert.ok(trace.events.find(event => event.type === 'browser.action' && event.data.target?.box), 'trace carries the target box');
    const profile = await fetch(`http://127.0.0.1:${playerPort}/api/sessions/${id}/profile`).then(response => response.json());
    assert.ok(profile.time.browserMs > 0 && profile.time.imgeMs > 0, JSON.stringify(profile.time));
    assert.equal(profile.tools.find(tool => tool.name === 'browser_click').count, 5);
    assert.ok(profile.tokens.deliveredToAgentEstimate > 0 && profile.tokens.measuredCalls === 0);
    const html = await fetch(`http://127.0.0.1:${playerPort}/api/sessions/${id}/export.html`).then(response => response.text());
    assert.ok(html.includes('window.__IMGE_EXPORT__='), 'export embeds the session');
    assert.ok(!/(?:src|href)="\/assets\//.test(html), 'export needs no server');
  } else if (mode === 'debug') {
    // Two real runs recorded by the proxy, then read back through the debug MCP server.
    const good = await connect('node', [resolve('dist/cli.js'), 'mcp'], imgeEnv({ IMGE_TASK: 'Add a product to cart' }));
    await good.callTool({ name:'browser_navigate', arguments:{url} });
    const goodView = await snapshot(good);
    await good.callTool({ name:'browser_click', arguments:{ element:'Add to cart', target: ref(goodView, 'Add to cart', 1) } });
    await good.close();
    const bad = await connect('node', [resolve('dist/cli.js'), 'mcp'], imgeEnv({ IMGE_TASK: 'Add a product to cart' }));
    await bad.callTool({ name:'browser_navigate', arguments:{url} });
    await snapshot(bad);
    assert.ok((await bad.callTool({ name:'browser_click', arguments:{ element:'missing button', target:'e999' } })).isError);
    await bad.callTool({ name:'browser_navigate', arguments:{ url:'http://127.0.0.1:1/' } });
    await bad.callTool({ name:'browser_navigate', arguments:{ url:`${url}noisy` } });
    await bad.callTool({ name:'browser_click', arguments:{ element:'Save', target: ref(await snapshot(bad), 'Save') } });
    await bad.close();

    const debug = await connect('node', [resolve('dist/cli.js'), 'debug-mcp'], imgeEnv());
    const call = async (name, args = {}) => {
      const result = await debug.callTool({ name, arguments: args });
      return { result, data: result.isError ? null : JSON.parse(result.content[0].text) };
    };
    const tools = (await debug.listTools()).tools;
    assert.deepEqual(tools.map(tool => tool.name), ['list_sessions', 'get_session', 'get_step', 'compare_sessions']);
    assert.ok(tools.every(tool => tool.annotations?.readOnlyHint));
    const listed = (await call('list_sessions')).data;
    assert.equal(listed.total, 2);
    assert.equal((await call('list_sessions', { failedOnly: true })).data.matching, 1);

    const failed = (await call('get_session', { session: 'latest-failed' })).data;
    if (process.env.IMGE_DEBUG_DUMP) console.log(JSON.stringify(failed, null, 1));
    assert.equal(failed.diagnosis.status, 'failed');
    const categories = failed.diagnosis.failures.map(failure => failure.category);
    assert.deepEqual(categories, ['stale-ref', 'navigation-failed'], JSON.stringify(failed.diagnosis.failures));
    assert.ok(failed.diagnosis.failures.every(failure => failure.hint && failure.evidence.length));
    assert.match(failed.diagnosis.headline, /First at step 3 \(browser_click\): stale-ref/);
    assert.ok(failed.diagnosis.unseenPageProblems.byType['console-error'] >= 1, JSON.stringify(failed.diagnosis.unseenPageProblems));
    assert.ok(failed.diagnosis.unseenPageProblems.byType['http-error'] >= 1);
    assert.equal(failed.timeline.length, failed.session.steps);
    assert.ok(failed.untrustedContent);

    const passed = (await call('get_session', { session: 'previous' })).data;
    assert.equal(passed.diagnosis.failures.length, 0);
    assert.ok(passed.diagnosis.issues.some(issue => issue.category === 'ambiguous-element' && issue.step === 3), JSON.stringify(passed.diagnosis.issues));

    const step = await call('get_step', { session: passed.session.id, step: 3, screenshot: true });
    assert.equal(step.data.tool, 'browser_click');
    assert.equal(step.data.target.name, 'Add to cart');
    assert.match(step.data.pageState.text, /button "Add to cart"/);
    assert.ok(step.data.response.text.length > 0);
    const image = step.result.content.find(item => item.type === 'image');
    assert.ok(image && (await sharp(Buffer.from(image.data, 'base64')).metadata()).width > 0, 'the screenshot comes back as an image');
    const paged = (await call('get_step', { session: passed.session.id, step: 2, include: ['page'], maxChars: 200 })).data;
    assert.equal(paged.pageState.text.length, 200);
    assert.equal(paged.pageState.nextOffset, 200);
    assert.equal(paged.response, undefined);
    assert.ok((await call('get_step', { session: 'latest', step: 99 })).result.isError);
    assert.ok((await call('get_session', { session: '../etc' })).result.isError);

    const compared = (await call('compare_sessions', { a: 'previous', b: 'latest' })).data;
    if (process.env.IMGE_DEBUG_DUMP) console.log(JSON.stringify(compared, null, 1));
    assert.equal(compared.sharedSteps, 2);
    assert.equal(compared.firstDivergence.a.target, 'button "Add to cart"');
    assert.equal(compared.firstDivergence.b.intent, 'missing button');
    assert.equal(compared.a.failedSteps, 0);
    assert.equal(compared.b.failedSteps, 2);
  } else throw new Error('Unknown mode');
  console.log(`${mode} passed`);
} finally {
  for (const client of clients.reverse()) await client.close().catch(()=>{});
  if (browser) await browser.close().catch(()=>{});
  await new Promise(done => site.close(() => done()));
}
