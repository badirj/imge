import { chromium, type Browser, type Page } from 'playwright';
import { captureMasked } from '../browser.js';
import { PageEvents } from '../cdp-extension.js';

export type CdpAttachOptions = {
  // Headers for the WebSocket handshake (some providers authenticate this way). Never written to a trace.
  headers?: Record<string, string>;
  timeoutMs?: number;
};

// imge's own connection to a browser someone else owns: local Chrome, Stagehand, Browserbase, Kernel or
// Browser Use Cloud. It only observes. `disconnect()` drops this connection and leaves the browser running.
export class CdpAttachment {
  readonly events = new PageEvents();
  private closed = false;
  private constructor(readonly browser: Browser) {}

  static async connect(endpoint: string, options: CdpAttachOptions = {}): Promise<CdpAttachment> {
    const browser = await chromium.connectOverCDP(endpoint, { headers: options.headers, timeout: options.timeoutMs ?? 30_000 });
    const attachment = new CdpAttachment(browser);
    attachment.events.attach(browser);
    return attachment;
  }

  get connected() { return !this.closed && this.browser.isConnected(); }

  pages(): Page[] { return this.browser.contexts().flatMap(context => context.pages()).filter(page => !page.isClosed()); }

  // The page the agent is most likely using: the most recently opened page that has left about:blank.
  activePage(): Page | null {
    const pages = this.pages();
    return [...pages].reverse().find(page => !/^about:blank$|^chrome-extension:/.test(page.url())) || pages.at(-1) || null;
  }

  async capture(page = this.activePage()) {
    if (!page) return { png: null, secrets: [] as string[], width: 0, height: 0, viewport: null };
    const shot = await captureMasked(page);
    const viewport = page.viewportSize() || await page.evaluate(() => ({ width: innerWidth, height: innerHeight })).catch(() => null);
    return { ...shot, viewport };
  }

  // Closes only imge's CDP connection. For a browser reached with connectOverCDP, Playwright's
  // Browser.close() disconnects without closing the remote browser or its default context;
  // test/cdp.test.ts checks that the browser is still reachable afterwards.
  async disconnect(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.browser.close().catch(() => {});
  }
}
