import { CdpAttachment } from '../cdp/attach.js';
import type { DataOf, TraceMessage } from '../trace/schema.js';
import type { Trace } from './trace.js';

// Stagehand is an optional peer: imge never imports it. These are the parts both v3 and v4 expose.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type StagehandLike = Record<string, any>;

type Usage = { inputTokens: number; outputTokens: number; reasoningTokens: number; cachedInputTokens: number; inferenceTimeMs: number };
const ZERO: Usage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cachedInputTokens: 0, inferenceTimeMs: 0 };

export type StagehandOptions = {
  // Attach over CDP for masked screenshots and page events after each act (default true).
  cdp?: boolean;
  screenshots?: boolean;
};

export function stagehandVersion(stagehand: StagehandLike): 3 | 4 | null {
  if (typeof stagehand.metrics === 'function' && 'browser' in stagehand) return 4;
  if ('llmClient' in stagehand && typeof stagehand.connectURL === 'function') return 3;
  return null;
}

// Usage totals as Stagehand reports them: v4 `await metrics()`, v3 `await metrics` (a getter returning a promise).
async function totals(stagehand: StagehandLike, version: 3 | 4): Promise<Usage | null> {
  try {
    const metrics = version === 4 ? await stagehand.metrics() : await stagehand.metrics;
    if (!metrics) return null;
    return { inputTokens: metrics.totalPromptTokens || 0, outputTokens: metrics.totalCompletionTokens || 0, reasoningTokens: metrics.totalReasoningTokens || 0,
      cachedInputTokens: metrics.totalCachedInputTokens || 0, inferenceTimeMs: metrics.totalInferenceTimeMs || 0 };
  } catch { return null; }
}
const minus = (a: Usage | null, b: Usage | null): Usage | null => a && b ? {
  inputTokens: a.inputTokens - b.inputTokens, outputTokens: a.outputTokens - b.outputTokens, reasoningTokens: a.reasoningTokens - b.reasoningTokens,
  cachedInputTokens: a.cachedInputTokens - b.cachedInputTokens, inferenceTimeMs: a.inferenceTimeMs - b.inferenceTimeMs,
} : null;

// Messages in the shapes Stagehand hands to a model: v4 client LLM content parts, v3 chat messages.
type AnyPart = { type?: string; text?: string; data?: string; mimeType?: string; image_url?: { url?: string }; source?: { data?: string; media_type?: string }; name?: string; id?: string; input?: unknown; toolUseId?: string; content?: unknown };
async function toMessages(trace: Trace, messages: { role: string; content: unknown }[], system?: string): Promise<TraceMessage[]> {
  const out: TraceMessage[] = [];
  if (system) out.push({ role: 'system', parts: [{ type: 'text', text: system }] });
  for (const message of messages || []) {
    const parts: TraceMessage['parts'] = [];
    const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : Array.isArray(message.content) ? message.content : [message.content];
    for (const raw of content as AnyPart[]) {
      if (!raw) continue;
      if (raw.type === 'text' && typeof raw.text === 'string') parts.push({ type: 'text', text: raw.text });
      else if (raw.type === 'image' || raw.type === 'image_url') {
        const dataUrl = raw.image_url?.url || '';
        const base64 = raw.data || raw.source?.data || (dataUrl.startsWith('data:') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : '');
        const mimeType = raw.mimeType || raw.source?.media_type || /^data:([^;]+)/.exec(dataUrl)?.[1] || 'image/png';
        if (base64) {
          const bytes = Buffer.from(base64, 'base64');
          parts.push({ type: 'image', artifact: await trace.saveImage(bytes, mimeType), mimeType, bytes: bytes.length });
        } else parts.push({ type: 'image', note: 'Image passed by URL; not stored.', mimeType });
      } else if (raw.type === 'tool_use') parts.push({ type: 'tool-call', name: raw.name || 'tool', id: raw.id, args: raw.input });
      else if (raw.type === 'tool_result') parts.push({ type: 'tool-result', id: raw.toolUseId, content: JSON.stringify(raw.content) });
      else parts.push({ type: 'text', text: JSON.stringify(raw) });
    }
    out.push({ role: message.role, parts });
  }
  return out;
}

// Wraps a Stagehand v4 client LLM ({ generate }) so every request is recorded exactly as Stagehand sent it.
// Pass the result as `model` to Stagehand.create.
export function recordStagehandModel<M extends { generate: (request: any) => Promise<any> }>(trace: Trace, model: M, name?: string): M {
  return { ...model, generate: async (request: any) => {
    const started = Date.now();
    const messages = await toMessages(trace, request.messages, request.systemPrompt);
    tally.exact++;
    let response: any, failure: unknown = null;
    try { response = await model.generate(request); } catch (error) { failure = error; }
    const output = response?.outputFormat === 'json_schema' ? JSON.stringify(response.structuredContent) : null;
    const responseMessages = response ? await toMessages(trace, [{ role: 'assistant', content: response.content }]) : [];
    if (output) responseMessages.push({ role: 'assistant', parts: [{ type: 'text', text: output }] });
    await trace.model({
      model: name ?? null, operation: request.responseFormat?.name ? `stagehand ${request.responseFormat.name}` : 'stagehand model call',
      fidelity: 'exact', fidelityNote: 'The request Stagehand passed to the client model callback, before any provider SDK formatting.',
      request: { messages }, response: { messages: responseMessages },
      usage: response?.usage ? { inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens, reasoningTokens: response.usage.reasoningTokens ?? null, cacheReadTokens: response.usage.cachedInputTokens ?? null, source: 'measured', reportedBy: 'client model callback' } : null,
    }, { ts: new Date(started), durationMs: Date.now() - started });
    if (failure) throw failure;
    return response;
  } };
}
const tally = { exact: 0 };

// Records the request Stagehand v3 passes to its LLMClient, by wrapping that client's createChatCompletion.
function recordV3Client(trace: Trace, client: any) {
  if (!client || client.__imge) return;
  const original = client.createChatCompletion.bind(client);
  client.__imge = true;
  client.createChatCompletion = async (args: any) => {
    const started = Date.now();
    const options = args?.options || {};
    const messages = await toMessages(trace, options.messages || []);
    if (options.image?.buffer) messages.push({ role: 'user', parts: [{ type: 'image', artifact: await trace.saveImage(Buffer.from(options.image.buffer), 'image/png'), mimeType: 'image/png', bytes: options.image.buffer.length }] });
    tally.exact++;
    let response: any, failure: unknown = null;
    try { response = await original(args); } catch (error) { failure = error; }
    const usage = response?.usage;
    const body = response?.data !== undefined ? JSON.stringify(response.data) : response?.choices?.[0]?.message?.content ?? null;
    await trace.model({
      model: client.modelName ?? null, operation: options.response_model?.name ? `stagehand ${options.response_model.name}` : 'stagehand model call',
      fidelity: 'exact', fidelityNote: "The request Stagehand passed to its LLMClient, before the provider SDK formats it.",
      request: { messages, tools: Array.isArray(options.tools) ? options.tools.map((tool: any) => String(tool.name || tool.function?.name || 'tool')) : null },
      response: body ? { messages: [{ role: 'assistant', parts: [{ type: 'text', text: typeof body === 'string' ? body : JSON.stringify(body) }] }] } : null,
      usage: usage ? { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens, reasoningTokens: usage.reasoning_tokens ?? null, cacheReadTokens: usage.cached_input_tokens ?? null, source: 'measured', reportedBy: 'stagehand llm client' } : null,
    }, { ts: new Date(started), durationMs: Date.now() - started });
    if (failure) throw failure;
    return response;
  };
}

// Turns Stagehand log lines (v4 `logging.onLog`, v3 `logger`) into trace events. Debug lines are skipped
// unless asked for: at that level Stagehand logs every CDP message.
export function stagehandLogger(trace: Trace, options: { level?: 'debug' | 'info' | 'warn' | 'error' } = {}) {
  const order = { debug: 0, info: 1, warn: 2, error: 3 } as const;
  const min = order[options.level || 'info'];
  return (line: { level?: string | number; message: string; data?: Record<string, unknown>; category?: string; auxiliary?: Record<string, { value: string }> }) => {
    const level = typeof line.level === 'number' ? (['error', 'info', 'debug'] as const)[line.level] || 'info' : (line.level as keyof typeof order) || 'info';
    if ((order[level as keyof typeof order] ?? 1) < min) return;
    const payload: Record<string, unknown> = { level, message: line.message };
    if (line.data) payload.data = line.data;
    if (line.auxiliary) payload.data = Object.fromEntries(Object.entries(line.auxiliary).map(([key, value]) => [key, value?.value]));
    void trace.emit('provider.event', { provider: 'stagehand', category: String(line.category || line.data?.category || 'log'), type: level, payload });
  };
}

// Returns a Stagehand that behaves like `stagehand` and records act, observe, extract and agent runs.
// Works with Stagehand v3 (`new Stagehand(...)` + `init()`) and v4 (`Stagehand.create(...)`).
export async function instrumentStagehand<T extends StagehandLike>(trace: Trace, stagehand: T, options: StagehandOptions = {}): Promise<T> {
  const version = stagehandVersion(stagehand);
  if (!version) throw new Error('imge: this does not look like a Stagehand v3 or v4 instance');
  if (version === 3) recordV3Client(trace, stagehand.llmClient);
  let attachment: CdpAttachment | null = null;
  if (options.cdp !== false) {
    const endpoint = version === 4 ? stagehand.browser?.cdpUrl : (() => { try { return stagehand.connectURL(); } catch { return null; } })();
    if (endpoint) attachment = await CdpAttachment.connect(endpoint).catch(() => null);
  }
  const screenshots = options.screenshots ?? true;

  async function run(method: string, args: unknown[], call: () => Promise<any>) {
    const started = Date.now();
    const exactBefore = tally.exact;
    const before = version === 3 ? await totals(stagehand, 3) : null;
    const page = attachment?.activePage() || null;
    const urlBefore = page?.url() ?? null;
    let result: any, failure: unknown = null;
    const actionStarted = Date.now();
    try { result = await call(); } catch (error) { failure = error; }
    const actionEnded = Date.now();
    // Usage this one call reported: v4 puts it on the result, v3 only keeps running totals.
    const usage: Usage | null = version === 4 ? (result?.metadata?.usage ?? null) : minus(await totals(stagehand, 3), before);
    const hasUsage = usage && (usage.inputTokens || usage.outputTokens);
    if (hasUsage && tally.exact === exactBefore) {
      await trace.model({
        operation: `stagehand.${method}`, fidelity: 'unavailable',
        fidelityNote: 'Stagehand made this model call internally. Pass the model through recordStagehandModel (v4) or use an LLMClient (v3) to record the request.',
        usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, reasoningTokens: usage.reasoningTokens, cacheReadTokens: usage.cachedInputTokens, source: 'measured', reportedBy: `stagehand v${version}` },
      }, { ts: new Date(actionStarted), durationMs: usage.inferenceTimeMs || null });
    }
    let screenshot: string | null = null, viewport: { width: number; height: number } | null = null;
    if (attachment && screenshots) {
      const shot = await attachment.capture().catch(() => null);
      if (shot?.png) { for (const secret of shot.secrets) trace.addSecret(secret); screenshot = await trace.saveImage(shot.png); viewport = shot.viewport; }
    }
    const ended = Date.now();
    const urlAfter = attachment?.activePage()?.url() ?? null;
    const data = version === 4 ? result?.data : result;
    const instruction = typeof args[0] === 'string' ? args[0] : null;
    const timings = { actionMs: actionEnded - actionStarted, captureMs: ended - actionEnded };
    if (method === 'act' || method === 'agent') {
      const action = data?.actions?.[0] || (typeof args[0] === 'object' && args[0] ? args[0] as Record<string, unknown> : null);
      const success = method === 'agent' ? data?.success !== false && data?.completed !== false : data?.success !== false;
      await trace.emit('browser.action', {
        name: `stagehand.${method}`, args: instruction ? { instruction } : { action: args[0] },
        target: action ? { selector: action.selector ?? null, description: action.description ?? null, name: action.description ?? null, role: action.method ?? null } : null,
        ok: !failure && success, error: failure ? (failure as Error).message : success ? null : data?.message || 'Stagehand reported failure',
        urlBefore, urlAfter, screenshot, viewport, timings,
        delivered: data ? { text: JSON.stringify(data).slice(0, 20000), chars: JSON.stringify(data).length } : null,
      }, { ts: new Date(started), durationMs: ended - started });
    } else {
      const text = failure ? (failure as Error).message : JSON.stringify(data ?? null);
      await trace.emit('browser.observation', {
        name: `stagehand.${method}`, url: urlAfter, screenshot, viewport, timings,
        delivered: { text: text.slice(0, 20000), chars: text.length },
      }, { ts: new Date(started), durationMs: ended - started });
    }
    for (const event of attachment?.events.drain() || []) await trace.emit('browser.event', { kind: event.type, text: event.text, url: event.url }, { ts: event.at });
    if (failure) throw failure;
    return result;
  }

  const wrapAgent = (agent: any) => new Proxy(agent, { get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);
    if (property === 'execute' && typeof value === 'function') return (...args: unknown[]) => run('agent', args, () => value.apply(target, args));
    return typeof value === 'function' ? value.bind(target) : value;
  } });

  return new Proxy(stagehand, {
    get(target, property, receiver) {
      const value: any = Reflect.get(target, property, receiver);
      if (typeof property !== 'string' || typeof value !== 'function') return value;
      if (['act', 'observe', 'extract'].includes(property)) return (...args: unknown[]) => run(property, args, () => value.apply(target, args));
      if (property === 'agent') return (...args: unknown[]) => wrapAgent(value.apply(target, args));
      if (property === 'close') return async (...args: unknown[]) => { await attachment?.disconnect(); return value.apply(target, args); };
      return value.bind(target);
    },
  });
}

export type { DataOf };
