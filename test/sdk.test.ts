import { expect, test } from 'bun:test';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const { createTrace, instrumentPage, profileTrace } = await import('../src/sdk/index.js');
const { readSteps, readTrace } = await import('../src/storage.js');

const html = `<form onsubmit="event.preventDefault(); location.hash='done'">
  <label>Email <input name="email"></label><label>Password <input type="password" name="password"></label>
  <button>Sign in</button></form><button onclick="fetch('/missing'); console.error('sdk-test-error')">Broken</button>`;

test('instrumentPage records real Playwright actions with targets, boxes, masking and events', async () => {
  const server = createServer((request, response) => {
    if (request.url === '/missing') { response.statusCode = 404; response.end(); return; }
    response.setHeader('content-type', 'text/html'); response.end(html);
  }).listen(0);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const trace = await createTrace({ task: 'Sign in', framework: { name: 'playwright' } });
  try {
    const raw = await browser.newPage({ viewport: { width: 800, height: 600 } });
    const page = instrumentPage(trace, raw);
    trace.beginStep({ goal: 'Open the sign-in page' });
    await page.goto(url);
    trace.beginStep({ goal: 'Fill in the form' });
    await page.getByLabel('Email').fill('ada@example.com');
    await page.getByLabel('Password').fill('correct-horse-42');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.click('text=Broken');
    await page.keyboard.press('Tab');
    // Calls that are not actions pass straight through.
    expect(await page.getByLabel('Email').inputValue()).toBe('ada@example.com');
    expect(page.url()).toBe(`${url}#done`);
    await expect(page.getByRole('button', { name: 'Missing' }).click({ timeout: 300 })).rejects.toThrow();
  } finally { await browser.close(); server.close(); }
  await trace.end({ status: 'completed' });

  const file = await readFile(join(trace.directory, 'trace.jsonl'), 'utf8');
  expect(file).not.toContain('correct-horse-42');
  const { events } = await readTrace(trace.sessionId);
  const actions = events.filter(event => event.type === 'browser.action').map(event => event.data as any);
  expect(actions.map(action => action.name)).toEqual(['goto', 'fill', 'fill', 'click', 'click', 'keyboard.press', 'click']);
  const [goto, email, password, signIn, broken, , missing] = actions;
  expect(goto.args).toEqual({ url });
  expect(email).toMatchObject({ args: { value: 'ada@example.com' }, target: { selector: "getByLabel('Email')", matchCount: 1 } });
  expect(password.args.value).toBe('••••');
  expect(signIn.target).toMatchObject({ role: 'button', name: 'Sign in', matchCount: 1 });
  expect(signIn.target.box.width).toBeGreaterThan(0);
  expect(signIn.viewport).toEqual({ width: 800, height: 600 });
  expect(signIn.urlBefore).toBe(url);
  expect(signIn.urlAfter).toBe(`${url}#done`);
  expect(broken.args.selector).toBe('text=Broken');
  expect(missing).toMatchObject({ ok: false, target: { matchCount: 0 } });
  expect(actions.every(action => action.timings.actionMs >= 0 && action.screenshot)).toBe(true);
  const kinds = events.filter(event => event.type === 'browser.event').map(event => (event.data as any).kind);
  expect(kinds).toContain('console-error');
  expect(kinds).toContain('http-error');
  expect(events.filter(event => event.type === 'agent.step').map(event => (event.data as any).goal)).toEqual(['Open the sign-in page', 'Fill in the form']);

  // The replay UI reads the same session as steps, with the target box for every targeted action.
  const steps = await readSteps(trace.sessionId);
  expect(steps).toHaveLength(7);
  expect(steps[3]).toMatchObject({ toolName: 'click', intent: 'Fill in the form', target: { role: 'button', name: 'Sign in' } });
  expect(steps[3].clickPoint).not.toBeNull();
  expect(steps[1].targetBox?.viewportWidth).toBe(800);
  const images = (await readdir(trace.directory)).filter(name => name.endsWith('.png'));
  expect(images.length).toBeGreaterThan(0);
  expect(images.length).toBeLessThanOrEqual(7);

  const profile = profileTrace(events);
  expect(profile.tools.find(tool => tool.name === 'click')).toMatchObject({ count: 3, failures: 1 });
  expect(profile.time.imgeMs).toBeGreaterThan(0);
}, 60_000);
