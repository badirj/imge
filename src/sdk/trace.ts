import { VERSION } from '../config.js';
import { TraceWriter, type EmitOptions } from '../trace/writer.js';
import type { DataOf, TraceEventType, TraceSource } from '../trace/schema.js';

export type TraceOptions = {
  task?: string;
  agent?: string;
  framework?: { name: string; version?: string | null };
  provider?: { name: string; sessionId?: string | null };
  // IDs that tie the trace to other systems, e.g. { browserbaseSessionId: '…' }.
  correlation?: Record<string, string>;
  metadata?: Record<string, unknown>;
  // Values to mask wherever they appear (passwords the agent was given, tokens in URLs).
  secrets?: string[];
  sessionId?: string;
  source?: TraceSource;
};

// A recording in progress. Everything is written locally to the imge sessions directory.
export class Trace {
  private stepIndex: number | null = null;
  private constructor(readonly writer: TraceWriter) {}

  static async start(options: TraceOptions = {}): Promise<Trace> {
    const writer = await TraceWriter.create({
      source: options.source || { kind: 'sdk', name: 'imge-ts', version: VERSION },
      sessionId: options.sessionId,
      secrets: options.secrets,
      start: {
        task: options.task ?? process.env.IMGE_TASK ?? null, agent: options.agent ?? null, framework: options.framework ?? null,
        provider: options.provider ?? null, correlation: options.correlation ?? null, metadata: options.metadata ?? null,
      },
    });
    return new Trace(writer);
  }

  get sessionId() { return this.writer.sessionId; }
  get directory() { return this.writer.directory; }
  // The agent step that new events belong to, or null before the first step.
  get step() { return this.stepIndex; }

  // Starts a new agent step. Later events are tied to it until the next call.
  beginStep(data: Partial<DataOf<'agent.step'>> = {}, options: EmitOptions = {}): number {
    this.stepIndex = data.index ?? (this.stepIndex ?? 0) + 1;
    void this.writer.emit('agent.step', { ...data, index: this.stepIndex }, options);
    return this.stepIndex;
  }

  emit<T extends TraceEventType>(type: T, data: DataOf<T>, options: EmitOptions = {}) {
    return this.writer.emit(type, data, { step: this.stepIndex, ...options });
  }

  // Records a model call. Pass `fidelity: 'exact'` only for the request exactly as it was sent.
  model(data: DataOf<'model.call'>, options: EmitOptions = {}) { return this.emit('model.call', data, options); }

  addSecret(value: string) { this.writer.addSecret(value); }
  saveImage(data: Buffer, mimeType?: string) { return this.writer.saveImage(data, mimeType); }
  saveFile(name: string, source: Buffer | string) { return this.writer.saveFile(name, source); }
  flush() { return this.writer.flush(); }
  end(data?: DataOf<'session.end'>) { return this.writer.end(data); }
}

export const createTrace = (options?: TraceOptions) => Trace.start(options);
