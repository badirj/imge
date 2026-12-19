import { apiKey, requestJson, UnsupportedCapability, type BrowserProvider, type Capability, type LiveView, type ProviderEvent, type RecordingRef, type SessionMetadata } from './types.js';

// Browser Use Cloud browsers (API v4): base https://api.browser-use.com/api/v4, header X-Browser-Use-API-Key.
//   GET /browsers/{id}  {id, status, liveUrl, cdpUrl, timeoutAt, startedAt, finishedAt, proxyUsedMb, proxyCost, browserCost, recordingUrl}
// Hosted agent runs and their cursor-polled events are imported by the Python SDK (imge.browser_use_cloud).
type CloudBrowser = { id: string; status?: string; liveUrl?: string; cdpUrl?: string; timeoutAt?: string; startedAt?: string; finishedAt?: string | null; proxyUsedMb?: number; proxyCost?: number | string; browserCost?: number | string; recordingUrl?: string | null; agentSessionId?: string };

export class BrowserUseCloudProvider implements BrowserProvider {
  readonly name = 'browser-use-cloud';
  private headers: Record<string, string>;
  constructor(options: { apiKey?: string; baseUrl?: string } = {}, private baseUrl = options.baseUrl || process.env.BROWSER_USE_API_URL || 'https://api.browser-use.com/api/v4') {
    this.headers = { 'X-Browser-Use-API-Key': apiKey('BROWSER_USE_API_KEY', options.apiKey) };
  }
  private browser(sessionId: string) { return requestJson<CloudBrowser>(this.name, `${this.baseUrl}/browsers/${encodeURIComponent(sessionId)}`, this.headers); }

  capabilities(): Record<Capability, boolean> {
    return { attach: true, metadata: true, logs: false, events: false, recordings: true, liveView: true, metrics: true };
  }

  async metadata(sessionId: string): Promise<SessionMetadata> {
    const browser = await this.browser(sessionId);
    const metrics: Record<string, number> = {};
    for (const key of ['proxyUsedMb', 'proxyCost', 'browserCost'] as const) {
      const value = Number(browser[key]);
      if (browser[key] !== undefined && Number.isFinite(value)) metrics[key] = value;
    }
    return { id: browser.id, status: browser.status ?? null, createdAt: browser.startedAt ?? null, endedAt: browser.finishedAt ?? null, region: null, metrics,
      details: { timeoutAt: browser.timeoutAt, agentSessionId: browser.agentSessionId } };
  }

  async cdpEndpoint(sessionId: string) {
    const browser = await this.browser(sessionId);
    return browser.cdpUrl ? { url: browser.cdpUrl } : null;
  }

  async logs(): Promise<ProviderEvent[]> { throw new UnsupportedCapability(this.name, 'logs'); }
  async events(): Promise<void> { throw new UnsupportedCapability(this.name, 'events'); }

  async recordings(sessionId: string): Promise<RecordingRef[]> {
    const browser = await this.browser(sessionId);
    if (!browser.recordingUrl) return [];
    return [{ id: `recording-${browser.id}`, format: 'mp4', fetch: async () => {
      // A presigned storage URL: no API key goes to the storage host. It is fetched fresh, never stored.
      const fresh = (await this.browser(sessionId)).recordingUrl;
      if (!fresh) throw new Error('browser-use-cloud: the recording is no longer available');
      const response = await fetch(fresh);
      if (!response.ok) throw new Error(`browser-use-cloud: recording download failed with HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } }];
  }

  async liveView(sessionId: string): Promise<LiveView> {
    const browser = await this.browser(sessionId);
    return { available: Boolean(browser.liveUrl) && browser.status === 'active', pages: [], note: 'Live view links grant access to the browser and are not stored.' };
  }
}
