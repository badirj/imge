import type { BrowserContext, Locator, Page } from 'playwright';
import { captureMasked } from '../browser.js';
import { PageEvents } from '../cdp-extension.js';
import { isSensitiveField, type FieldDescriptor } from '../security.js';
import type { DataOf } from '../trace/schema.js';
import type { Trace } from './trace.js';

export type InstrumentOptions = {
  // Take a masked screenshot after every action (default true). Costs one screenshot per action.
  screenshots?: boolean;
  // Record console errors, uncaught exceptions and failed requests between actions (default true).
  events?: boolean;
  // How long to spend locating the target before the action; the action itself still waits normally.
  inspectTimeoutMs?: number;
};

const PAGE_ACTIONS = new Set(['goto', 'click', 'dblclick', 'fill', 'type', 'press', 'check', 'uncheck', 'setChecked', 'selectOption', 'hover', 'tap', 'setInputFiles', 'goBack', 'goForward', 'reload', 'dragAndDrop', 'focus']);
const LOCATOR_ACTIONS = new Set(['click', 'dblclick', 'fill', 'type', 'pressSequentially', 'press', 'check', 'uncheck', 'setChecked', 'selectOption', 'hover', 'tap', 'setInputFiles', 'clear', 'dragTo', 'focus', 'selectText']);
const LOCATOR_FACTORIES = new Set(['locator', 'getByRole', 'getByText', 'getByLabel', 'getByPlaceholder', 'getByAltText', 'getByTitle', 'getByTestId', 'first', 'last', 'nth', 'filter', 'and', 'or', 'frameLocator', 'contentFrame', 'owner']);
const INPUT_ACTIONS: Record<string, Set<string>> = { keyboard: new Set(['press', 'type', 'insertText']), mouse: new Set(['click', 'dblclick', 'wheel']) };
// Actions whose first string argument is the selector (page-level API) and whose value argument is typed text.
const SELECTOR_FIRST = new Set(['click', 'dblclick', 'fill', 'type', 'press', 'check', 'uncheck', 'setChecked', 'selectOption', 'hover', 'tap', 'setInputFiles', 'focus']);
const TYPES_TEXT = new Set(['fill', 'type', 'pressSequentially']);

type Inspection = { target: NonNullable<DataOf<'browser.action'>['target']>; sensitive: boolean } | null;

function roleFromDescription(description: string): { role: string | null; name: string | null } {
  const match = /getByRole\('([^']+)'(?:,\s*\{\s*name:\s*'((?:[^'\\]|\\.)*)')?/.exec(description);
  return match ? { role: match[1], name: match[2] ?? null } : { role: null, name: null };
}

class Recorder {
  private events = new PageEvents();
  private seen = new WeakSet<BrowserContext>();
  constructor(readonly trace: Trace, readonly options: Required<InstrumentOptions>) {}

  watch(page: Page) {
    const context = page.context();
    if (!this.options.events || this.seen.has(context)) return;
    this.seen.add(context);
    this.events.attachContext(context);
  }

  async inspect(locator: Locator): Promise<Inspection> {
    const description = locator.toString();
    try {
      const count = await locator.count();
      // Nothing to measure yet: the action will wait for the element on its own.
      if (count === 0) return { target: { selector: description, matchCount: 0, ...roleFromDescription(description) }, sensitive: false };
      const first = locator.first();
      const timeout = this.options.inspectTimeoutMs;
      const [box, field] = await Promise.all([
        first.boundingBox({ timeout }).catch(() => null),
        first.evaluate(element => ({
          type: element.getAttribute('type'), autocomplete: element.getAttribute('autocomplete'), name: element.getAttribute('name'),
          id: element.id, placeholder: element.getAttribute('placeholder'), ariaLabel: element.getAttribute('aria-label'),
          text: (element.textContent || '').trim().slice(0, 80),
        }), undefined, { timeout }).catch(() => null),
      ]);
      const parsed = roleFromDescription(description);
      return {
        target: { selector: description, matchCount: count, role: parsed.role, name: parsed.name ?? field?.ariaLabel ?? (field?.text || null), box },
        sensitive: field ? isSensitiveField(field as FieldDescriptor) : false,
      };
    } catch { return { target: { selector: description, ...roleFromDescription(description) }, sensitive: false }; }
  }

  async record<R>(page: Page, name: string, args: unknown[], locator: Locator | null, run: () => Promise<R>, selectorInArgs = false): Promise<R> {
    this.watch(page);
    const started = Date.now();
    const urlBefore = page.url();
    const inspection = locator ? await this.inspect(locator) : null;
    const recordedArgs = this.arguments(name, args, selectorInArgs, inspection?.sensitive ?? false);
    const actionStarted = Date.now();
    let result: R | undefined, failure: unknown = null;
    try { result = await run(); } catch (error) { failure = error; }
    const actionEnded = Date.now();
    let screenshot: string | null = null, viewport: { width: number; height: number } | null = null;
    if (this.options.screenshots && !page.isClosed()) {
      const captured = await captureMasked(page);
      for (const secret of captured.secrets) this.trace.addSecret(secret);
      if (captured.png) screenshot = await this.trace.saveImage(captured.png);
      viewport = page.viewportSize() || await page.evaluate(() => ({ width: innerWidth, height: innerHeight })).catch(() => null);
    }
    const ended = Date.now();
    await this.trace.emit('browser.action', {
      name, args: recordedArgs, target: inspection?.target ?? null, urlBefore, urlAfter: page.isClosed() ? null : page.url(),
      ok: !failure, error: failure ? (failure instanceof Error ? failure.message : String(failure)).split('\n').slice(0, 6).join('\n') : null,
      screenshot, viewport, timings: { inspectMs: actionStarted - started, actionMs: actionEnded - actionStarted, captureMs: ended - actionEnded },
    }, { ts: new Date(started), durationMs: ended - started });
    for (const event of this.events.drain()) {
      await this.trace.emit('browser.event', { kind: event.type === 'console-error' ? 'console-error' : event.type, text: event.text, url: event.url }, { ts: event.at });
    }
    if (failure) throw failure;
    return result as R;
  }

  private arguments(name: string, args: unknown[], selectorInArgs: boolean, sensitive: boolean): Record<string, unknown> {
    const values = [...args];
    const out: Record<string, unknown> = {};
    if (name === 'goto') { out.url = values[0]; return out; }
    if (selectorInArgs) out.selector = values.shift();
    if (TYPES_TEXT.has(name) || name === 'press' || name === 'keyboard.type' || name === 'keyboard.insertText' || name === 'keyboard.press') {
      const value = values.shift();
      if (typeof value === 'string' && sensitive && name !== 'press' && name !== 'keyboard.press') { this.trace.addSecret(value); out.value = '••••'; }
      else out.value = value;
    } else if (name === 'selectOption' || name === 'setChecked') out.value = values.shift();
    else if (name === 'setInputFiles') { const files = values.shift(); out.files = Array.isArray(files) ? files.map(String) : String(files); }
    else if (name.startsWith('mouse.')) { out.x = values.shift(); out.y = values.shift(); }
    return out;
  }
}

function wrapLocator(recorder: Recorder, page: Page, locator: Locator): Locator {
  return new Proxy(locator, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof property !== 'string' || typeof value !== 'function') return value;
      if (LOCATOR_ACTIONS.has(property)) return (...args: unknown[]) => recorder.record(page, property, args, target, () => value.apply(target, args));
      if (LOCATOR_FACTORIES.has(property)) return (...args: unknown[]) => wrapAny(recorder, page, value.apply(target, args));
      return value.bind(target);
    },
  });
}
function wrapAny(recorder: Recorder, page: Page, value: unknown): unknown {
  if (value && typeof value === 'object' && typeof (value as Locator).boundingBox === 'function' && typeof (value as Locator).count === 'function') return wrapLocator(recorder, page, value as Locator);
  if (value && typeof value === 'object' && typeof (value as { locator?: unknown }).locator === 'function') {
    // A FrameLocator: wrap what it returns.
    return new Proxy(value as object, { get(target, property, receiver) {
      const inner = Reflect.get(target, property, receiver);
      if (typeof property === 'string' && typeof inner === 'function' && LOCATOR_FACTORIES.has(property)) return (...args: unknown[]) => wrapAny(recorder, page, inner.apply(target, args));
      return typeof inner === 'function' ? inner.bind(target) : inner;
    } });
  }
  return value;
}

// Returns a page that behaves like `page` and records every action made through it, its locators,
// its keyboard and its mouse. Actions made through the original object, frames or element handles are not recorded.
export function instrumentPage(trace: Trace, page: Page, options: InstrumentOptions = {}): Page {
  const recorder = new Recorder(trace, { screenshots: options.screenshots ?? true, events: options.events ?? true, inspectTimeoutMs: options.inspectTimeoutMs ?? 250 });
  recorder.watch(page);
  return new Proxy(page, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof property !== 'string') return value;
      if (property in INPUT_ACTIONS && value && typeof value === 'object') {
        const actions = INPUT_ACTIONS[property];
        return new Proxy(value as object, { get(device, key, deviceReceiver) {
          const method = Reflect.get(device, key, deviceReceiver);
          if (typeof key === 'string' && typeof method === 'function' && actions.has(key)) return (...args: unknown[]) => recorder.record(target, `${property}.${key}`, args, null, () => method.apply(device, args));
          return typeof method === 'function' ? method.bind(device) : method;
        } });
      }
      if (typeof value !== 'function') return value;
      if (PAGE_ACTIONS.has(property)) return (...args: unknown[]) => {
        const selector = SELECTOR_FIRST.has(property) && typeof args[0] === 'string' ? target.locator(args[0]) : null;
        return recorder.record(target, property, args, selector, () => value.apply(target, args), selector !== null);
      };
      if (LOCATOR_FACTORIES.has(property)) return (...args: unknown[]) => wrapAny(recorder, target, value.apply(target, args));
      return value.bind(target);
    },
  });
}
