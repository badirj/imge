import { downloadFmp4, parsePlaylist } from './hls.js';
import { apiKey, requestJson, UnsupportedCapability, type BrowserProvider, type Capability, type LiveView, type ProviderEvent, type RecordingRef, type SessionMetadata } from './types.js';

// Browserbase REST API (docs.browserbase.com): base https://api.browserbase.com, header X-BB-API-Key.
//   GET /v1/sessions/{id}                  session (status, region, connectUrl, proxyBytes, ...)
//   GET /v1/sessions/{id}/logs             CDP request/response log entries
//   GET /v1/sessions/{id}/replays          replay pages {pageId, url, startTimeMs, endTimeMs}
//   GET /v1/sessions/{id}/replays/{page}   HLS media playlist; fMP4 segments on a CDN, signed for 6 hours
//   GET /v1/sessions/{id}/debug            live view URLs (only their existence and the page list are kept)
// Without keepAlive a Browserbase session ends when its last CDP connection closes; that is the provider's
// behaviour, and imge's disconnect only closes imge's own connection.
type Session = { id: string; status?: string; createdAt?: string; startedAt?: string; endedAt?: string; expiresAt?: string; region?: string; projectId?: string; keepAlive?: boolean; proxyBytes?: number; avgCpuUsage?: number; memoryUsage?: number; connectUrl?: string; contextId?: string; userMetadata?: unknown };
type LogEntry = { method?: string; pageId?: number; sessionId?: string; frameId?: string; loaderId?: string; timestamp?: number; request?: { timestamp?: number; params?: unknown }; response?: { timestamp?: number; result?: unknown } };
type ReplayPages = { pages?: { pageId: string | number; url?: string; startTimeMs?: number; endTimeMs?: number }[] };

export class BrowserbaseProvider implements BrowserProvider {
  readonly name = 'browserbase';
  private headers: Record<string, string>;
  constructor(options: { apiKey?: string; baseUrl?: string; fetchSegment?: (url: string) => Promise<Buffer> } = {}, private baseUrl = options.baseUrl || process.env.BROWSERBASE_API_URL || 'https://api.browserbase.com') {
    this.headers = { 'X-BB-API-Key': apiKey('BROWSERBASE_API_KEY', options.apiKey) };
    this.fetchSegment = options.fetchSegment;
  }
  private fetchSegment?: (url: string) => Promise<Buffer>;
  private get<T>(path: string) { return requestJson<T>(this.name, `${this.baseUrl}${path}`, this.headers); }

  capabilities(): Record<Capability, boolean> {
    return { attach: true, metadata: true, logs: true, events: false, recordings: true, liveView: true, metrics: true };
  }

  async metadata(sessionId: string): Promise<SessionMetadata> {
    const session = await this.get<Session>(`/v1/sessions/${encodeURIComponent(sessionId)}`);
    const metrics: Record<string, number> = {};
    for (const key of ['proxyBytes', 'avgCpuUsage', 'memoryUsage'] as const) if (typeof session[key] === 'number') metrics[key] = session[key] as number;
    return {
      id: session.id, status: session.status ?? null, createdAt: session.createdAt ?? session.startedAt ?? null, endedAt: session.endedAt ?? null, region: session.region ?? null, metrics,
      details: { projectId: session.projectId, keepAlive: session.keepAlive, expiresAt: session.expiresAt, contextId: session.contextId, userMetadata: session.userMetadata },
    };
  }

  async cdpEndpoint(sessionId: string) {
    const session = await this.get<Session>(`/v1/sessions/${encodeURIComponent(sessionId)}`);
    return session.connectUrl ? { url: session.connectUrl } : null;
  }

  async logs(sessionId: string): Promise<ProviderEvent[]> {
    const entries = await this.get<LogEntry[]>(`/v1/sessions/${encodeURIComponent(sessionId)}/logs`);
    return (Array.isArray(entries) ? entries : []).map((entry, index) => ({
      provider: this.name, category: 'cdp', type: entry.method || 'log', providerSeq: index,
      ts: new Date(entry.timestamp ?? entry.request?.timestamp ?? Date.now()).toISOString(),
      // Bodies can hold page content and cookies; keep the parameters and results, which are scrubbed on write.
      payload: { pageId: entry.pageId, frameId: entry.frameId, params: entry.request?.params, result: entry.response?.result,
        durationMs: entry.request?.timestamp && entry.response?.timestamp ? entry.response.timestamp - entry.request.timestamp : undefined },
    }));
  }

  async events(): Promise<void> { throw new UnsupportedCapability(this.name, 'events'); }

  async recordings(sessionId: string): Promise<RecordingRef[]> {
    const id = encodeURIComponent(sessionId);
    const { pages = [] } = await this.get<ReplayPages>(`/v1/sessions/${id}/replays`);
    return pages.map(page => ({
      id: `page-${page.pageId}`, format: 'fmp4' as const, pageId: String(page.pageId), offsetMs: page.startTimeMs ?? null,
      durationMs: page.startTimeMs != null && page.endTimeMs != null ? page.endTimeMs - page.startTimeMs : null,
      fetch: async () => {
        const url = `${this.baseUrl}/v1/sessions/${id}/replays/${encodeURIComponent(String(page.pageId))}`;
        const text = await requestJson<string>(this.name, url, { ...this.headers, accept: 'application/vnd.apple.mpegurl, text/plain, */*' });
        return downloadFmp4(parsePlaylist(String(text), url), this.fetchSegment);
      },
    }));
  }

  async liveView(sessionId: string): Promise<LiveView> {
    const debug = await this.get<{ debuggerFullscreenUrl?: string; pages?: { title?: string; url?: string }[] }>(`/v1/sessions/${encodeURIComponent(sessionId)}/debug`);
    return { available: Boolean(debug.debuggerFullscreenUrl), pages: (debug.pages || []).map(page => ({ title: page.title ?? null, url: page.url ?? null })), note: 'Live view links are time-limited credentials and are not stored.' };
  }
}
