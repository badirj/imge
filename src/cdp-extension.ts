import type { Browser, BrowserContext, Page } from 'playwright';
import type { StepEvent } from './schema.js';

const MAX_EVENTS = 50, MAX_TEXT = 300;

// Collects what went wrong in the page between two recorded steps: console errors, uncaught
// exceptions, failed requests and HTTP error responses. It only listens; it never changes the page.
export class PageEvents {
  private buffer: StepEvent[] = [];
  private dropped = 0;
  private seenPages = new WeakSet<Page>();
  private seenContexts = new WeakSet<BrowserContext>();

  attach(browser: Browser): void {
    for (const context of browser.contexts()) this.attachContext(context);
  }

  // Events since the previous call, oldest first.
  drain(): StepEvent[] {
    const events = this.buffer;
    if (this.dropped) events.push({ type: 'console-error', text: `${this.dropped} more events not recorded`, url: null, at: new Date().toISOString() });
    this.buffer = []; this.dropped = 0;
    return events;
  }

  attachContext(context: BrowserContext) {
    if (this.seenContexts.has(context)) return;
    this.seenContexts.add(context);
    for (const page of context.pages()) this.attachPage(page);
    context.on('page', page => this.attachPage(page));
  }

  private attachPage(page: Page) {
    if (this.seenPages.has(page)) return;
    this.seenPages.add(page);
    page.on('console', message => { if (message.type() === 'error') this.push('console-error', message.text(), message.location()?.url || null); });
    page.on('pageerror', error => this.push('page-error', error.message || String(error), page.url()));
    page.on('requestfailed', request => this.push('request-failed', `${request.method()} ${request.failure()?.errorText || 'failed'}`, request.url()));
    page.on('response', response => { if (response.status() >= 400) this.push('http-error', `${response.request().method()} ${response.status()} ${response.statusText()}`.trim(), response.url()); });
  }

  private push(type: StepEvent['type'], text: string, url: string | null) {
    if (this.buffer.length >= MAX_EVENTS) { this.dropped++; return; }
    this.buffer.push({ type, text: text.slice(0, MAX_TEXT), url: url ? url.slice(0, MAX_TEXT) : null, at: new Date().toISOString() });
  }
}
