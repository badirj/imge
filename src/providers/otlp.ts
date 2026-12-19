import { createServer, type Server } from 'node:http';
import { VERSION } from '../config.js';
import { TraceWriter } from '../trace/writer.js';

// Optional OTLP/HTTP receiver (JSON encoding) on 127.0.0.1 for Kernel telemetry export (logs) and Stagehand
// traces. Kernel only exports to public endpoints, so reaching this needs a tunnel; `imge attach kernel` pulls
// the same telemetry over an outbound SSE connection and is the default.
type AnyValue = { stringValue?: string; intValue?: string | number; doubleValue?: number; boolValue?: boolean; kvlistValue?: { values?: KeyValue[] }; arrayValue?: { values?: AnyValue[] } };
type KeyValue = { key: string; value?: AnyValue };
const value = (item: AnyValue | undefined): unknown => {
  if (!item) return null;
  if ('stringValue' in item) return item.stringValue;
  if ('intValue' in item) return Number(item.intValue);
  if ('doubleValue' in item) return item.doubleValue;
  if ('boolValue' in item) return item.boolValue;
  if (item.kvlistValue) return attributes(item.kvlistValue.values);
  if (item.arrayValue) return (item.arrayValue.values || []).map(value);
  return null;
};
const attributes = (list: KeyValue[] | undefined) => Object.fromEntries((list || []).map(entry => [entry.key, value(entry.value)]));
const nanos = (time: string | number | undefined) => new Date(Number(time || 0) / 1e6 || Date.now()).toISOString();

export class OtlpReceiver {
  private writers = new Map<string, Promise<TraceWriter>>();
  private seen = new Map<string, Set<string>>();
  private server: Server | null = null;
  received = 0;
  duplicates = 0;

  private writer(key: string, service: string) {
    let writer = this.writers.get(key);
    if (!writer) {
      writer = TraceWriter.create({ source: { kind: 'provider', name: service, version: null }, start: { task: `${service} telemetry`, provider: { name: service, sessionId: key }, metadata: { receiver: `imge ${VERSION} OTLP` } } });
      this.writers.set(key, writer);
    }
    return writer;
  }

  async logs(body: { resourceLogs?: { resource?: { attributes?: KeyValue[] }; scopeLogs?: { logRecords?: { timeUnixNano?: string; body?: AnyValue; attributes?: KeyValue[] }[] }[] }[] }) {
    for (const resourceLog of body.resourceLogs || []) {
      const resource = attributes(resourceLog.resource?.attributes);
      const service = String(resource['service.name'] || 'otlp');
      for (const scope of resourceLog.scopeLogs || []) for (const record of scope.logRecords || []) {
        const attrs = attributes(record.attributes);
        const session = String(attrs['kernel.session_id'] || resource['kernel.session_id'] || 'unknown');
        const seq = attrs['kernel.event.seq'];
        const seen = this.seen.get(session) || new Set<string>();
        this.seen.set(session, seen);
        if (seq !== undefined && seen.has(String(seq))) { this.duplicates++; continue; }
        if (seq !== undefined) seen.add(String(seq));
        this.received++;
        const writer = await this.writer(session, service);
        await writer.emit('provider.event', { provider: service === 'kernel-browser' ? 'kernel' : service, category: String(attrs['kernel.event.category'] || 'log'),
          type: String(attrs['kernel.event.type'] || 'log'), providerSeq: typeof seq === 'number' || typeof seq === 'string' ? seq : null, payload: { body: value(record.body), attributes: attrs } }, { ts: nanos(record.timeUnixNano) });
      }
    }
  }

  async traces(body: { resourceSpans?: { resource?: { attributes?: KeyValue[] }; scopeSpans?: { spans?: { traceId?: string; spanId?: string; name?: string; startTimeUnixNano?: string; endTimeUnixNano?: string; attributes?: KeyValue[]; status?: { code?: number; message?: string } }[] }[] }[] }) {
    for (const resourceSpan of body.resourceSpans || []) {
      const service = String(attributes(resourceSpan.resource?.attributes)['service.name'] || 'otlp');
      for (const scope of resourceSpan.scopeSpans || []) for (const span of scope.spans || []) {
        this.received++;
        const writer = await this.writer(span.traceId || 'unknown-trace', service);
        // Nanosecond timestamps exceed double precision; subtract them exactly.
        const start = BigInt(span.startTimeUnixNano || 0), end = BigInt(span.endTimeUnixNano || 0);
        await writer.emit('provider.event', { provider: service, category: 'span', type: span.name || 'span', providerSeq: span.spanId ?? null,
          payload: { attributes: attributes(span.attributes), status: span.status } }, { ts: nanos(span.startTimeUnixNano), durationMs: end > start ? Number(end - start) / 1e6 : null });
      }
    }
  }

  async listen(port = 4318): Promise<number> {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', async () => {
        if (request.method !== 'POST' || !['/v1/logs', '/v1/traces'].includes(request.url || '')) { response.writeHead(404).end(); return; }
        if (!(request.headers['content-type'] || '').includes('json')) { response.writeHead(415, { 'content-type': 'text/plain' }).end('imge accepts OTLP/HTTP with JSON encoding only'); return; }
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (request.url === '/v1/logs') await this.logs(body); else await this.traces(body);
          response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        } catch { response.writeHead(400).end(); }
      });
    });
    await new Promise<void>((resolve, reject) => { this.server!.once('error', reject); this.server!.listen(port, '127.0.0.1', () => resolve()); });
    return (this.server.address() as { port: number }).port;
  }

  async close() {
    await new Promise<void>(resolve => this.server ? this.server.close(() => resolve()) : resolve());
    for (const writer of this.writers.values()) await (await writer).end({ status: 'completed' });
  }
  sessions() { return Promise.all([...this.writers.values()]).then(writers => writers.map(writer => writer.sessionId)); }
}
