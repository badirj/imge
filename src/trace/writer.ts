import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, rename, writeFile, copyFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { VERSION } from '../config.js';
import { newSessionId, sessionPath } from '../storage.js';
import { scrubValue } from '../security.js';
import { TRACE_VERSION, TraceEvent, type DataOf, type TraceEventType, type TraceSource } from './schema.js';
import { summarizeTrace, type TraceSummaryState } from './summary.js';

const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp' };

export type TraceWriterOptions = {
  source: TraceSource;
  sessionId?: string;
  // Values that must be masked wherever they appear: typed passwords, keys the agent was given.
  secrets?: Iterable<string>;
  start?: DataOf<'session.start'>;
};
export type EmitOptions = { step?: number | null; durationMs?: number | null; ts?: string | Date; parentId?: string | null; source?: TraceSource };

// Writes one session in trace format v1. Writes are queued, so callers may emit without awaiting.
// Every event is scrubbed of secrets and validated against the schema before it reaches the disk.
export class TraceWriter {
  readonly sessionId: string;
  readonly directory: string;
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private secrets = new Set<string>();
  private images = new Map<string, string>();
  private summary: TraceSummaryState;
  private ended = false;
  readonly invalid: string[] = [];

  private constructor(private options: TraceWriterOptions) {
    this.sessionId = options.sessionId || newSessionId();
    this.directory = sessionPath(this.sessionId);
    for (const secret of options.secrets || []) this.addSecret(secret);
    this.summary = summarizeTrace(this.sessionId);
  }

  static async create(options: TraceWriterOptions): Promise<TraceWriter> {
    const writer = new TraceWriter(options);
    await mkdir(writer.directory, { recursive: true, mode: 0o700 });
    await writer.emit('session.start', { ...(options.start || {}), metadata: { ...(options.start?.metadata || {}), imgeVersion: VERSION } });
    return writer;
  }

  addSecret(secret: string | null | undefined) { if (secret && secret.length >= 4) this.secrets.add(secret); }

  emit<T extends TraceEventType>(type: T, data: DataOf<T>, options: EmitOptions = {}): Promise<TraceEvent | null> {
    const ts = options.ts instanceof Date ? options.ts.toISOString() : options.ts || new Date().toISOString();
    const candidate = scrubValue({
      v: TRACE_VERSION, seq: this.seq++, id: randomUUID(), ts, type,
      durationMs: options.durationMs ?? null, source: options.source || this.options.source,
      step: options.step ?? null, parentId: options.parentId ?? null, data,
    }, this.secrets);
    const parsed = TraceEvent.safeParse(candidate);
    if (!parsed.success) {
      const message = `${type}: ${parsed.error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join('; ')}`;
      this.invalid.push(message);
      return this.enqueue(() => this.write({ ...candidate, type: 'error', data: { message: `Invalid ${type} event was not recorded: ${message}`, where: 'imge' } } as TraceEvent)).then(() => null);
    }
    return this.enqueue(() => this.write(parsed.data)).then(() => parsed.data);
  }

  // Stores an image once per distinct content and returns its file name in the session directory.
  saveImage(data: Buffer, mimeType = 'image/png'): Promise<string> {
    const extension = IMAGE_EXT[mimeType] || 'png';
    const hash = createHash('sha256').update(data).digest('hex').slice(0, 16);
    const name = `${hash}.${extension}`;
    if (this.images.has(hash)) return Promise.resolve(name);
    this.images.set(hash, name);
    return this.enqueue(async () => { await writeFile(join(this.directory, name), data, { mode: 0o600 }); return name; });
  }

  // Copies a file (a recording, a workspace artifact) into the session under a safe name.
  saveFile(name: string, source: Buffer | string): Promise<{ artifact: string; bytes: number }> {
    const safe = name.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'artifact';
    return this.enqueue(async () => {
      const target = join(this.directory, safe);
      if (typeof source === 'string') await copyFile(source, target);
      else await writeFile(target, source, { mode: 0o600 });
      return { artifact: safe, bytes: (await stat(target)).size };
    });
  }

  async end(data: DataOf<'session.end'> = { status: 'completed' }): Promise<void> {
    if (this.ended) return this.flush();
    this.ended = true;
    await this.emit('session.end', data);
    await this.flush();
  }

  flush(): Promise<void> { return this.queue.then(() => undefined); }

  private enqueue<R>(work: () => Promise<R>): Promise<R> {
    const next = this.queue.then(work);
    this.queue = next.catch(error => { console.error(`imge: could not write trace: ${(error as Error).message}`); });
    return next;
  }

  private async write(event: TraceEvent) {
    await appendFile(join(this.directory, 'trace.jsonl'), `${JSON.stringify(event)}\n`, { mode: 0o600 });
    this.summary = this.summary.add(event);
    const file = join(this.directory, 'summary.json');
    const json = JSON.stringify(this.summary.value);
    await writeFile(`${file}.tmp`, json, { mode: 0o600 });
    await rename(`${file}.tmp`, file).catch(() => writeFile(file, json, { mode: 0o600 }));
  }
}
