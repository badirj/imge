import type { DataOf } from '../trace/schema.js';

export type Capability = 'attach' | 'metadata' | 'logs' | 'events' | 'recordings' | 'liveView' | 'metrics';

// What a provider says about a session. Credentials (connect URLs, signing keys, live view links) are never kept here.
export type SessionMetadata = {
  id: string;
  status: string | null;
  createdAt: string | null;
  endedAt: string | null;
  region: string | null;
  // Resource figures the provider reported (bytes, CPU, memory, cost). Names are the provider's own.
  metrics: Record<string, number>;
  details: Record<string, unknown>;
};
export type CdpEndpoint = { url: string; headers?: Record<string, string> };
export type RecordingRef = {
  id: string;
  format: 'mp4' | 'fmp4';
  pageId?: string | null;
  offsetMs?: number | null;
  durationMs?: number | null;
  // Downloads the video. Signed URLs stay inside this call and are never written to a trace.
  fetch(): Promise<Buffer>;
};
export type LiveView = { available: boolean; pages: { title: string | null; url: string | null }[]; note?: string };
export type ProviderEvent = DataOf<'provider.event'> & { ts: string };
export type StreamOptions = { signal?: AbortSignal; onEvent: (event: ProviderEvent) => void | Promise<void>; replay?: boolean };

// One browser infrastructure provider. Methods a provider lacks report so in capabilities(); callers check
// before calling, and an unsupported call throws UnsupportedCapability rather than pretending to work.
export interface BrowserProvider {
  readonly name: string;
  capabilities(): Record<Capability, boolean>;
  metadata(sessionId: string): Promise<SessionMetadata>;
  cdpEndpoint(sessionId: string): Promise<CdpEndpoint | null>;
  logs(sessionId: string): Promise<ProviderEvent[]>;
  events(sessionId: string, options: StreamOptions): Promise<void>;
  recordings(sessionId: string): Promise<RecordingRef[]>;
  liveView(sessionId: string): Promise<LiveView>;
}

export class UnsupportedCapability extends Error {
  constructor(provider: string, capability: Capability) { super(`${provider} does not support ${capability}`); }
}

export class ProviderHttpError extends Error {
  constructor(readonly provider: string, readonly status: number, path: string) { super(`${provider}: ${path} failed with HTTP ${status}`); }
}

// JSON over HTTPS with retries on 429/5xx. The API key goes in a header and never into a URL or a trace.
export async function requestJson<T>(provider: string, url: string, headers: Record<string, string>, init: RequestInit = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { ...init, headers: { accept: 'application/json', ...headers, ...(init.headers as Record<string, string> || {}) } });
    if (response.ok) return (response.headers.get('content-type') || '').includes('json') ? await response.json() as T : await response.text() as T;
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      const wait = Number(response.headers.get('retry-after')) * 1000 || 500 * 2 ** attempt;
      await new Promise(resolve => setTimeout(resolve, Math.min(wait, 10_000)));
      continue;
    }
    throw new ProviderHttpError(provider, response.status, new URL(url).pathname);
  }
}

export function apiKey(name: string, explicit?: string): string {
  const key = explicit || process.env[name];
  if (!key) throw new Error(`Set ${name} or pass an API key`);
  return key;
}
