import { CdpAttachment } from '../cdp/attach.js';
import type { Trace } from '../sdk/trace.js';
import { BrowserbaseProvider } from './browserbase.js';
import { BrowserUseCloudProvider } from './browser-use-cloud.js';
import { KernelProvider } from './kernel.js';
import type { BrowserProvider } from './types.js';

export const PROVIDERS = { browserbase: BrowserbaseProvider, kernel: KernelProvider, 'browser-use-cloud': BrowserUseCloudProvider } as const;
export type ProviderName = keyof typeof PROVIDERS;
export function createProvider(name: string, options: { apiKey?: string; baseUrl?: string } = {}): BrowserProvider {
  const Provider = PROVIDERS[name as ProviderName];
  if (!Provider) throw new Error(`Unknown provider "${name}". Use one of: ${Object.keys(PROVIDERS).join(', ')}`);
  return new Provider(options);
}

export type RecordOptions = {
  // Attach over CDP to record console errors, exceptions and failed requests (default true).
  cdp?: boolean;
  // Keep recording until the session ends or `signal` aborts: the provider's event stream when it has one,
  // and CDP page events either way (default false: take what exists now).
  follow?: boolean;
  recordings?: boolean;
  signal?: AbortSignal;
  log?: (message: string) => void;
};
export type RecordResult = { capabilities: Record<string, boolean>; skipped: string[]; events: number; recordings: number };

// Records one existing provider session into a trace: metadata and metrics, live view availability, logs,
// the event stream, CDP page events and recordings, each only when the provider supports it.
// It never ends the provider session: the CDP connection it opens is its own and is closed on return.
export async function recordProviderSession(trace: Trace, provider: BrowserProvider, sessionId: string, options: RecordOptions = {}): Promise<RecordResult> {
  const capabilities = provider.capabilities();
  const result: RecordResult = { capabilities, skipped: [], events: 0, recordings: 0 };
  const log = options.log || (() => {});
  const note = (what: string, error: unknown) => { result.skipped.push(`${what}: ${(error as Error).message}`); log(`${provider.name}: ${what} unavailable (${(error as Error).message})`); };
  const emit = async (category: string, type: string, payload: unknown, ts?: string, providerSeq?: number | string | null) => {
    result.events++;
    await trace.emit('provider.event', { provider: provider.name, category, type, payload, providerSeq: providerSeq ?? null }, ts ? { ts } : {});
  };

  if (capabilities.metadata) {
    try { const meta = await provider.metadata(sessionId); await emit('session', 'metadata', meta, meta.createdAt || undefined); }
    catch (error) { note('metadata', error); }
  }
  if (capabilities.liveView) {
    try { await emit('session', 'live-view', await provider.liveView(sessionId)); } catch (error) { note('live view', error); }
  }
  let attachment: CdpAttachment | null = null;
  let pump: ReturnType<typeof setInterval> | null = null;
  const drain = async () => { for (const event of attachment?.events.drain() || []) { result.events++; await trace.emit('browser.event', { kind: event.type, text: event.text, url: event.url }, { ts: event.at }); } };
  if (capabilities.attach && options.cdp !== false) {
    try {
      const endpoint = await provider.cdpEndpoint(sessionId);
      if (endpoint) { attachment = await CdpAttachment.connect(endpoint.url, { headers: endpoint.headers }); pump = setInterval(() => { void drain(); }, 1000); }
    } catch (error) { note('CDP attach', error); }
  }
  try {
    if (capabilities.logs) {
      try { for (const entry of await provider.logs(sessionId)) await emit(entry.category, entry.type, entry.payload, entry.ts, entry.providerSeq); }
      catch (error) { note('logs', error); }
    }
    if (capabilities.events && options.follow) {
      try { await provider.events(sessionId, { signal: options.signal, replay: true, onEvent: entry => emit(entry.category, entry.type, entry.payload, entry.ts, entry.providerSeq) }); }
      catch (error) { note('event stream', error); }
    } else if (options.follow && attachment) {
      // No provider stream: CDP is the live source until the browser goes away or the caller stops.
      await new Promise<void>(resolve => {
        const check = setInterval(() => { if (options.signal?.aborted || !attachment!.connected) { clearInterval(check); resolve(); } }, 250);
      });
    }
  } finally {
    if (pump) clearInterval(pump);
    await drain();
    await attachment?.disconnect();
  }
  if (capabilities.recordings && options.recordings !== false) {
    try {
      for (const recording of await provider.recordings(sessionId)) {
        try {
          const saved = await trace.saveFile(`${provider.name}-${recording.id}.mp4`, await recording.fetch());
          result.recordings++;
          await trace.emit('recording', { format: recording.format, artifact: saved.artifact, bytes: saved.bytes, provider: provider.name, pageId: recording.pageId ?? null,
            offsetMs: recording.offsetMs ?? null, durationMs: recording.durationMs ?? null, note: 'Video of the browser session, kept as its own track.' });
        } catch (error) { note(`recording ${recording.id}`, error); }
      }
    } catch (error) { note('recordings', error); }
  }
  return result;
}
