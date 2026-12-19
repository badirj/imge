import { readFile, stat } from 'node:fs/promises';
import { join, resolve, extname, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { listSessions, readSteps, readTrace, sessionPath } from './storage.js';
import { profileTrace, type PriceTable } from './trace/profile.js';
import { sessionToTest } from './insights.js';
import { DATA_HOME, ENV_PREFIX, PLAYER_PORT, PLAYER_URL, PRODUCT_NAME } from './config.js';

const app = new Hono();
const uiRoot = resolve(fileURLToPath(new URL('../ui/dist/', import.meta.url)));
const mime: Record<string, string> = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.woff2':'font/woff2', '.svg':'image/svg+xml', '.png':'image/png', '.ico':'image/x-icon' };

app.get('/api/meta', c => c.json({ name: PRODUCT_NAME }));
app.get('/api/sessions', async c => c.json(await listSessions()));
app.get('/api/sessions/:id/steps', async c => {
  try { return c.json(await readSteps(c.req.param('id'))); }
  catch { return c.json({ error: 'Session not found' }, 404); }
});
app.get('/api/sessions/:id/trace', async c => {
  try { return c.json(await readTrace(c.req.param('id'))); }
  catch { return c.json({ error: 'Session not found' }, 404); }
});
// Prices are the user's own: imge ships none, so costs are never guessed.
async function readPrices(): Promise<PriceTable> {
  const file = process.env[`${ENV_PREFIX}_PRICES`] || join(DATA_HOME, 'prices.json');
  try { return JSON.parse(await readFile(file, 'utf8')) as PriceTable; } catch { return {}; }
}
app.get('/api/sessions/:id/profile', async c => {
  try { return c.json(profileTrace((await readTrace(c.req.param('id'))).events, await readPrices())); }
  catch { return c.json({ error: 'Session not found' }, 404); }
});
// Recordings and other session files (MP4 video, workspace artifacts), with byte ranges so video can seek.
const SESSION_FILE = /^[\w][\w.-]{0,119}$/;
const FILE_TYPES: Record<string, string> = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.md': 'text/plain; charset=utf-8' };
app.get('/api/sessions/:id/files/:file', async c => {
  const file = c.req.param('file');
  if (!SESSION_FILE.test(file) || ['steps.jsonl', 'trace.jsonl', 'summary.json'].includes(file)) return c.notFound();
  try {
    const path = join(sessionPath(c.req.param('id')), file);
    const data = await readFile(path);
    // Unknown types are downloaded, never rendered: an artifact may hold page content.
    const type = FILE_TYPES[extname(file).toLowerCase()] || 'application/octet-stream';
    const headers: Record<string, string> = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    if (type === 'application/octet-stream') headers['content-disposition'] = `attachment; filename="${file}"`;
    const range = /^bytes=(\d*)-(\d*)$/.exec(c.req.header('range') || '');
    if (range) {
      const start = range[1] ? Number(range[1]) : Math.max(0, data.length - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
      if (start >= data.length || start > end) return c.body(null, 416, { 'content-range': `bytes */${data.length}` });
      return c.body(data.subarray(start, end + 1), 206, { ...headers, 'content-range': `bytes ${start}-${end}/${data.length}` });
    }
    return c.body(data, 200, headers);
  } catch { return c.notFound(); }
});
const IMAGE_FILE = /^(?:\d{4,}|[a-f0-9]{16})\.(png|jpeg|webp)$/;
const imageType = (file: string) => `image/${extname(file).slice(1)}`;
app.get('/api/sessions/:id/images/:file', async c => {
  const file = c.req.param('file');
  if (!IMAGE_FILE.test(file)) return c.notFound();
  try { return c.body(await readFile(join(sessionPath(c.req.param('id')), file)), 200, { 'content-type': imageType(file), 'cache-control': 'no-store' }); }
  catch { return c.notFound(); }
});
app.get('/api/sessions/:id/test.spec.ts', async c => {
  const id = c.req.param('id');
  try {
    const steps = await readSteps(id);
    const title = steps[0]?.task || steps[0]?.firstUrl || id;
    return c.body(sessionToTest(steps, title), 200, { 'content-type': 'text/plain; charset=utf-8', 'content-disposition': `attachment; filename="${id}.spec.ts"` });
  } catch { return c.notFound(); }
});
// One HTML file with the replay UI, the steps and every image inlined, to attach to a bug report.
app.get('/api/sessions/:id/export.html', async c => {
  const id = c.req.param('id');
  try {
    const steps = await readSteps(id);
    const session = (await listSessions()).find(item => item.id === id);
    const images: Record<string, string> = {};
    for (const step of steps) {
      if (!step.screenshot || !IMAGE_FILE.test(step.screenshot)) continue;
      const data = await readFile(join(sessionPath(id), step.screenshot)).catch(() => null);
      if (data) images[step.screenshot] = `data:${imageType(step.screenshot)};base64,${data.toString('base64')}`;
    }
    return c.body(await exportPage({ sessions: session ? [session] : [], steps, images }), 200, {
      'content-type': 'text/html; charset=utf-8', 'content-disposition': `attachment; filename="${PRODUCT_NAME}-${id}.html"`,
    });
  } catch { return c.notFound(); }
});

async function exportPage(data: unknown): Promise<string> {
  let html = await readFile(join(uiRoot, 'index.html'), 'utf8');
  const asset = async (path: string) => readFile(join(uiRoot, path.replace(/^\//, '')));
  for (const match of html.matchAll(/<link rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/g)) {
    let css = (await asset(match[1])).toString('utf8');
    for (const font of css.matchAll(/url\(([^)]+\.woff2)\)/g)) {
      const fontPath = font[1].replace(/^['"]|['"]$/g, '');
      css = css.replace(font[0], `url(data:font/woff2;base64,${(await asset(fontPath)).toString('base64')})`);
    }
    html = html.replace(match[0], () => `<style>${css}</style>`);
  }
  for (const match of html.matchAll(/<script type="module"[^>]*src="([^"]+)"[^>]*><\/script>/g)) {
    const js = (await asset(match[1])).toString('utf8').replace(/<\/script/gi, '<\\/script');
    const payload = JSON.stringify(data).replace(/</g, '\\u003c');
    html = html.replace(match[0], () => `<script>window.__IMGE_EXPORT__=${payload}</script><script type="module">${js}</script>`);
  }
  return html;
}
app.get('*', async c => {
  const requested = c.req.path === '/' ? '/index.html' : c.req.path;
  const file = resolve(uiRoot, `.${requested}`);
  const inside = relative(uiRoot, file);
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return c.notFound();
  try {
    if (!(await stat(file)).isFile()) return c.notFound();
    return c.body(await readFile(file), 200, { 'content-type': mime[extname(file)] || 'application/octet-stream' });
  } catch { return c.notFound(); }
});

function openBrowser(url: string) {
  if (process.env[`${ENV_PREFIX}_NO_OPEN`] === '1') return;
  const platform = process.platform;
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const child = spawn(command, args, { detached: true, stdio: 'ignore' });
  child.unref();
}

export async function startPlayer(options: { quiet?: boolean } = {}): Promise<() => Promise<void>> {
  const url = PLAYER_URL;
  const log = (message: string) => options.quiet ? console.error(message) : console.log(message);
  try {
    const response = await fetch(`http://127.0.0.1:${PLAYER_PORT}/api/meta`, { signal: AbortSignal.timeout(300) });
    if (response.ok && (await response.json() as {name?: string}).name === PRODUCT_NAME) { openBrowser(url); log(`${PRODUCT_NAME} replay: ${url}`); return async () => {}; }
  } catch { /* Start the local server. */ }
  let server: ReturnType<typeof serve>;
  await new Promise<void>((resolve, reject) => {
    server = serve({ fetch: app.fetch, port: PLAYER_PORT, hostname: '127.0.0.1' }, () => resolve());
    server.once('error', reject);
  });
  openBrowser(url);
  log(`${PRODUCT_NAME} replay: ${url}`);
  return () => new Promise(resolve => server.close(() => resolve()));
}
