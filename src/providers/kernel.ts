import { apiKey, requestJson, UnsupportedCapability, type BrowserProvider, type Capability, type LiveView, type ProviderEvent, type RecordingRef, type SessionMetadata, type StreamOptions } from './types.js';

// Kernel (kernel.sh/docs): base https://api.onkernel.com, Authorization: Bearer <key>.
//   GET /browsers/{id}                        session (session_id, created_at, cdp_ws_url, browser_live_view_url, ...)
//   GET /browsers/{id}/telemetry/stream       SSE: `id:` is seq, `data:` is {seq, event: {ts (µs), type, category, source, data}}.
//                                             Resume with Last-Event-ID; id-only frames advance the cursor; 15 s keepalive comments.
//   GET /browsers/{id}/replays                replays; GET /browsers/{id}/replays/{replay_id} → video/mp4 (202 + Retry-After while processing)
// imge pulls telemetry over an outbound connection, so nothing local has to be exposed. An open stream counts
// as activity for the session's inactivity timeout; imge never deletes a Kernel browser.
type Browser = { session_id: string; created_at?: string; deleted_at?: string | null; cdp_ws_url?: string; browser_live_view_url?: string; headless?: boolean; stealth?: boolean; timeout_seconds?: number; region?: string; memory?: number; usage?: Record<string, unknown>; name?: string };
type Replay = { replay_id: string; started_at?: string; finished_at?: string | null };

export type KernelStreamState = { lastSeq: number | null; reconnects: number; duplicates: number; gaps: number };

export class KernelProvider implements BrowserProvider {
  readonly name = 'kernel';
  private headers: Record<string, string>;
  readonly stream: KernelStreamState = { lastSeq: null, reconnects: 0, duplicates: 0, gaps: 0 };
  constructor(options: { apiKey?: string; baseUrl?: string; maxReconnects?: number; reconnectDelayMs?: number } = {}, private baseUrl = options.baseUrl || process.env.KERNEL_API_URL || 'https://api.onkernel.com') {
    this.headers = { authorization: `Bearer ${apiKey('KERNEL_API_KEY', options.apiKey)}` };
    this.maxReconnects = options.maxReconnects ?? 20;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1000;
  }
  private maxReconnects: number;
  private reconnectDelayMs: number;
  private get<T>(path: string) { return requestJson<T>(this.name, `${this.baseUrl}${path}`, this.headers); }

  capabilities(): Record<Capability, boolean> {
    return { attach: true, metadata: true, logs: false, events: true, recordings: true, liveView: true, metrics: true };
  }

  async metadata(sessionId: string): Promise<SessionMetadata> {
    const browser = await this.get<Browser>(`/browsers/${encodeURIComponent(sessionId)}`);
    const metrics: Record<string, number> = {};
    if (typeof browser.memory === 'number') metrics.memory = browser.memory;
    for (const [key, value] of Object.entries(browser.usage || {})) if (typeof value === 'number') metrics[`usage.${key}`] = value;
    return {
      id: browser.session_id, status: browser.deleted_at ? 'deleted' : 'running', createdAt: browser.created_at ?? null, endedAt: browser.deleted_at ?? null, region: browser.region ?? null, metrics,
      details: { name: browser.name, headless: browser.headless, stealth: browser.stealth, timeoutSeconds: browser.timeout_seconds },
    };
  }

  async cdpEndpoint(sessionId: string) {
    const browser = await this.get<Browser>(`/browsers/${encodeURIComponent(sessionId)}`);
    return browser.cdp_ws_url ? { url: browser.cdp_ws_url } : null;
  }

  async logs(): Promise<ProviderEvent[]> { throw new UnsupportedCapability(this.name, 'logs'); }

  // Follows the telemetry stream until the session ends or the signal aborts. Reconnects with Last-Event-ID
  // after a dropped connection and delivers each seq once, in order.
  async events(sessionId: string, options: StreamOptions): Promise<void> {
    const url = `${this.baseUrl}/browsers/${encodeURIComponent(sessionId)}/telemetry/stream${options.replay ? '?replay=all' : ''}`;
    let failures = 0;
    while (!options.signal?.aborted) {
      const headers: Record<string, string> = { ...this.headers, accept: 'text/event-stream' };
      if (this.stream.lastSeq !== null) headers['last-event-id'] = String(this.stream.lastSeq);
      let response: Response;
      try { response = await fetch(url, { headers, signal: options.signal }); }
      catch (error) { if (options.signal?.aborted) return; if (++failures > this.maxReconnects) throw error; await this.pause(failures); continue; }
      if (response.status === 404) return; // The session is gone.
      if (!response.ok || !response.body) { if (++failures > this.maxReconnects) throw new Error(`kernel: telemetry stream failed with HTTP ${response.status}`); await this.pause(failures); continue; }
      failures = 0;
      try { await this.read(response.body, options); }
      catch (error) { if (options.signal?.aborted) return; /* The connection dropped: reconnect below. */ }
      if (options.signal?.aborted) return;
      // The stream closes when the session terminates; a still-running session means the connection dropped.
      const alive = await this.metadata(sessionId).then(meta => meta.status === 'running', () => false);
      if (!alive) return;
      this.stream.reconnects++;
      await this.pause(1);
    }
  }

  private pause(attempt: number) { return new Promise(resolve => setTimeout(resolve, Math.min(this.reconnectDelayMs * 2 ** (attempt - 1), 15_000))); }

  private async read(body: ReadableStream<Uint8Array>, options: StreamOptions) {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let boundary: number;
      while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + (buffer[boundary] === '\r' ? 4 : 2));
        await this.frame(frame, options);
      }
    }
  }

  private async frame(frame: string, options: StreamOptions) {
    let id: string | null = null;
    const data: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith(':')) continue; // keepalive comment
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    const seq = id !== null && /^\d+$/.test(id) ? Number(id) : null;
    if (seq !== null && this.stream.lastSeq !== null && seq <= this.stream.lastSeq) { if (data.length) this.stream.duplicates++; return; }
    if (seq !== null && this.stream.lastSeq !== null && seq > this.stream.lastSeq + 1) this.stream.gaps++;
    if (seq !== null) this.stream.lastSeq = seq;
    if (!data.length) return; // id-only frame: a filtered or undecodable event; the cursor still advances.
    let parsed: { seq?: number; event?: { ts?: number; type?: string; category?: string; source?: string; data?: unknown; truncated?: boolean } };
    try { parsed = JSON.parse(data.join('\n')); } catch { return; }
    const event = parsed.event || {};
    await options.onEvent({
      provider: this.name, category: event.category || 'unknown', type: event.type || 'event', providerSeq: parsed.seq ?? seq,
      ts: new Date(typeof event.ts === 'number' ? event.ts / 1000 : Date.now()).toISOString(),
      payload: { ...(event.data && typeof event.data === 'object' ? event.data : { value: event.data }), source: event.source, truncated: event.truncated || undefined },
    });
  }

  async recordings(sessionId: string): Promise<RecordingRef[]> {
    const id = encodeURIComponent(sessionId);
    const listed = await this.get<Replay[] | { replays?: Replay[] }>(`/browsers/${id}/replays`);
    const replays = Array.isArray(listed) ? listed : listed.replays || [];
    return replays.map(replay => ({
      id: replay.replay_id, format: 'mp4' as const,
      durationMs: replay.started_at && replay.finished_at ? new Date(replay.finished_at).getTime() - new Date(replay.started_at).getTime() : null,
      fetch: async () => {
        for (let attempt = 0; attempt < 30; attempt++) {
          const response = await fetch(`${this.baseUrl}/browsers/${id}/replays/${encodeURIComponent(replay.replay_id)}`, { headers: { ...this.headers, accept: 'video/mp4' } });
          if (response.status === 202) { await new Promise(resolve => setTimeout(resolve, (Number(response.headers.get('retry-after')) || 2) * 1000)); continue; }
          if (!response.ok) throw new Error(`kernel: replay download failed with HTTP ${response.status}`);
          return Buffer.from(await response.arrayBuffer());
        }
        throw new Error('kernel: the replay was still processing');
      },
    }));
  }

  async liveView(sessionId: string): Promise<LiveView> {
    const browser = await this.get<Browser>(`/browsers/${encodeURIComponent(sessionId)}`);
    return { available: Boolean(browser.browser_live_view_url), pages: [], note: browser.headless ? 'Headless browsers have no live view.' : 'Live view links carry a token and are not stored.' };
  }
}
