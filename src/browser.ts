import { createServer, type Server } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Frame, type Locator, type Page } from 'playwright';
import sharp from 'sharp';
import { PageEvents } from './cdp-extension.js';
import { isSensitiveField, type FieldDescriptor } from './security.js';
import { ENV_PREFIX, PRODUCT_NAME } from './config.js';
import type { ClickPoint, Step, TargetInfo } from './schema.js';

// Holds a free port open until Chrome is ready to take it, so nothing else grabs it in between.
async function reservePort(): Promise<{ server: Server; port: number }> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No free CDP port');
  return { server, port: address.port };
}

type FieldSnapshot = FieldDescriptor & { value: string; x: number; y: number; width: number; height: number };

// Runs in the page. Walks open shadow roots too, as Playwright's CSS locators do.
function readFields(): FieldSnapshot[] {
  const found: FieldSnapshot[] = [];
  const visit = (root: Document | ShadowRoot) => {
    for (const element of root.querySelectorAll('*')) {
      if (element.matches('input, textarea, select')) {
        const rect = element.getBoundingClientRect();
        found.push({
          type: element.getAttribute('type'), autocomplete: element.getAttribute('autocomplete'), name: element.getAttribute('name'), id: element.id,
          placeholder: element.getAttribute('placeholder'), ariaLabel: element.getAttribute('aria-label'), value: (element as HTMLInputElement).value || '',
          x: rect.x, y: rect.y, width: rect.width, height: rect.height,
        });
      }
      if (element.shadowRoot) visit(element.shadowRoot);
    }
  };
  visit(document);
  return found;
}

// Where a frame's viewport starts in the page screenshot; null when the frame is not on screen.
async function frameOffset(page: Page, frame: Frame): Promise<{ x: number; y: number } | null> {
  if (frame === page.mainFrame()) return { x: 0, y: 0 };
  try {
    const element = await frame.frameElement();
    try {
      const box = await element.boundingBox();
      if (!box) return null;
      const inset = await element.evaluate(value => {
        const node = value as Element, style = getComputedStyle(node);
        return { x: node.clientLeft + parseFloat(style.paddingLeft), y: node.clientTop + parseFloat(style.paddingTop) };
      });
      return { x: box.x + inset.x, y: box.y + inset.y };
    } finally { await element.dispose(); }
  } catch { return null; }
}

// A viewport screenshot with every sensitive field painted over, plus the values those fields hold.
export async function captureMasked(page: Page): Promise<{ png: Buffer | null; secrets: string[]; width: number; height: number }> {
  try {
    const png = await page.screenshot({ type: 'png', animations: 'disabled', timeout: 5000 });
    const metadata = await sharp(png).metadata();
    const width = metadata.width || 0, height = metadata.height || 0;
    const secrets: string[] = [], overlays: sharp.OverlayOptions[] = [];
    for (const frame of page.frames()) {
      // One round trip per frame: reading each field separately costs a CDP call per input.
      let fields: FieldSnapshot[];
      try { fields = (await frame.evaluate(readFields)).filter(isSensitiveField); }
      catch { continue; /* A detached frame is absent from the captured page. */ }
      if (!fields.length) continue;
      for (const field of fields) if (field.value) secrets.push(field.value);
      const offset = await frameOffset(page, frame);
      if (!offset || !width || !height) continue;
      for (const field of fields) {
        if (!field.width || !field.height) continue;
        const x = field.x + offset.x, y = field.y + offset.y;
        const left = Math.max(0, Math.floor(x)); const top = Math.max(0, Math.floor(y));
        const right = Math.min(width, Math.ceil(x + field.width)); const bottom = Math.min(height, Math.ceil(y + field.height));
        if (right > left && bottom > top) overlays.push({
          input: { create: { width: right-left, height: bottom-top, channels: 4, background: '#111111' } }, left, top,
        });
      }
    }
    return { png: overlays.length ? await sharp(png).composite(overlays).png().toBuffer() : png, secrets, width, height };
  } catch { return { png: null, secrets: [], width: 0, height: 0 }; }
}

export class BrowserBridge {
  readonly events = new PageEvents();
  private owner: BrowserContext | null = null;
  private observer: Browser | null = null;
  private profileDir: string | null = null;
  private starting: Promise<void> | null = null;
  private constructor(private reserved: Server | null, private port: number, readonly endpoint: string) {}

  // Reserves the CDP port Playwright MCP will connect to. Chrome itself starts on the first browser call.
  static async start(): Promise<BrowserBridge> {
    const { server, port } = await reservePort();
    return new BrowserBridge(server, port, `http://127.0.0.1:${port}`);
  }
  get started(): boolean { return this.observer !== null; }
  async ensure(): Promise<void> {
    if (this.observer) return;
    this.starting ||= this.launch().catch(error => { this.starting = null; throw error; });
    await this.starting;
  }
  private async releasePort() {
    const server = this.reserved; this.reserved = null;
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  }
  private async launch() {
    await this.releasePort();
    const profileDir = await mkdtemp(join(tmpdir(), `${PRODUCT_NAME}-browser-`));
    let owner: BrowserContext | null = null;
    try {
      owner = await chromium.launchPersistentContext(profileDir, {
        channel: process.env[`${ENV_PREFIX}_BROWSER_CHANNEL`] || 'chrome',
        headless: process.env[`${ENV_PREFIX}_HEADLESS`] !== 'false',
        args: [`--remote-debugging-port=${this.port}`],
      });
      for (let attempt = 0; attempt < 50; attempt++) {
        try { if ((await fetch(`${this.endpoint}/json/version`, { signal: AbortSignal.timeout(300) })).ok) break; }
        catch { await new Promise(resolve => setTimeout(resolve, 100)); }
      }
      const observer = await chromium.connectOverCDP(this.endpoint);
      this.events.attach(observer);
      this.owner = owner; this.observer = observer; this.profileDir = profileDir;
    } catch (error) {
      await owner?.close().catch(() => {});
      await rm(profileDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }
  page(): Page | null {
    if (!this.observer) return null;
    const pages = this.observer.contexts().flatMap(context => context.pages()).filter(page => !page.isClosed());
    return [...pages].reverse().find((page: Page) => page.url() !== 'about:blank') || pages.at(-1) || null;
  }
  private locator(page: Page, raw: string, target: TargetInfo | null, occurrence: number): Locator | null {
    if (target?.role) return page.getByRole(target.role as Parameters<Page['getByRole']>[0], { name: target.name || undefined, exact: true }).nth(Math.max(0, occurrence));
    if (/^[\w-]*e\d+$/.test(raw)) return null;
    const roleMatch = /^getByRole\(['"]([^'"]+)['"],\s*\{\s*name:\s*['"]([^'"]+)['"]/.exec(raw);
    if (roleMatch) return page.getByRole(roleMatch[1] as Parameters<Page['getByRole']>[0], { name: roleMatch[2], exact: true });
    try { return page.locator(raw).first(); } catch { return null; }
  }
  async inspectTarget(raw: string, target: TargetInfo | null, occurrence = 0): Promise<{ clickPoint: ClickPoint | null; targetBox: Step['targetBox']; sensitive: boolean; field: FieldDescriptor | null; target: TargetInfo | null }> {
    const page = this.page(); if (!page) return { clickPoint: null, targetBox: null, sensitive: false, field: null, target };
    const locator = this.locator(page, raw, target, occurrence);
    if (!locator) return { clickPoint: null, targetBox: null, sensitive: false, field: null, target };
    try {
      const [box, info] = await Promise.all([
        locator.boundingBox({ timeout: 1000 }),
        locator.evaluate(element => ({
          type: element.getAttribute('type'), autocomplete: element.getAttribute('autocomplete'),
          name: element.getAttribute('name'), id: element.id, placeholder: element.getAttribute('placeholder'), ariaLabel: element.getAttribute('aria-label'),
          tag: element.tagName.toLowerCase(), text: (element.textContent || '').trim().slice(0, 100),
        }), { timeout: 1000 }),
      ]);
      const point = box ? { x: box.x + box.width / 2, y: box.y + box.height / 2, width: 0, height: 0 } : null;
      const viewport = page.viewportSize() || await page.evaluate(() => ({ width: innerWidth, height: innerHeight })).catch(() => null);
      const inferredRole = info.tag === 'button' ? 'button' : info.tag === 'a' ? 'link' : ['input','textarea'].includes(info.tag) ? 'textbox' : info.tag;
      const resolvedTarget = target?.role ? target : { ref: target?.ref || null, role: inferredRole, name: info.ariaLabel || info.text || info.placeholder || info.name || '', matchCount: null };
      const targetBox = box && viewport ? { x: box.x, y: box.y, width: box.width, height: box.height, viewportWidth: viewport.width, viewportHeight: viewport.height } : null;
      return { clickPoint: point, targetBox, sensitive: isSensitiveField(info), field: info, target: resolvedTarget };
    } catch { return { clickPoint: null, targetBox: null, sensitive: false, field: null, target }; }
  }
  async capture(): Promise<{ png: Buffer | null; secrets: string[]; width: number; height: number }> {
    const page = this.page(); if (!page) return { png: null, secrets: [], width: 0, height: 0 };
    return captureMasked(page);
  }
  async close() {
    await this.starting?.catch(() => {});
    await this.observer?.close().catch(() => {});
    await this.owner?.close().catch(() => {});
    if (this.profileDir) await rm(this.profileDir, { recursive: true, force: true }).catch(() => {});
    await this.releasePort();
  }
}
