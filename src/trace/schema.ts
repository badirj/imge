import { z } from 'zod';

// imge trace format, version 1. One JSON object per line in `trace.jsonl`.
// The Python SDK writes the same format; test/trace.test.ts checks its output against this schema.
export const TRACE_VERSION = 1;

export const Box = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });
export const Viewport = z.object({ width: z.number(), height: z.number() });

// Who produced an event. `kind` separates the agent's tooling (mcp, sdk, framework) from infrastructure (provider).
export const Source = z.object({
  kind: z.enum(['mcp', 'sdk', 'framework', 'provider', 'imge']),
  name: z.string(),
  version: z.string().nullish(),
});

// Tokens are `measured` when the model provider or framework reported them, `estimated` when imge counted characters.
export const Usage = z.object({
  inputTokens: z.number().nullish(),
  outputTokens: z.number().nullish(),
  cacheReadTokens: z.number().nullish(),
  cacheWriteTokens: z.number().nullish(),
  reasoningTokens: z.number().nullish(),
  requests: z.number().nullish(),
  source: z.enum(['measured', 'estimated']),
  reportedBy: z.string().nullish(),
});
// A cost exists only when someone reported it or the user configured prices; imge ships no price table.
export const Cost = z.object({ usd: z.number(), source: z.enum(['provider', 'framework', 'price-config']), reportedBy: z.string().nullish() });

// One part of a message as it was delivered to the model.
export const MessagePart = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('image'), artifact: z.string().nullish(), mimeType: z.string().nullish(), bytes: z.number().nullish(), note: z.string().nullish() }),
  z.object({ type: z.literal('tool-call'), name: z.string(), id: z.string().nullish(), args: z.unknown() }),
  z.object({ type: z.literal('tool-result'), name: z.string().nullish(), id: z.string().nullish(), content: z.string() }),
  // Reasoning the model returned as visible output. Hidden reasoning is never available to imge.
  z.object({ type: z.literal('reasoning'), text: z.string() }),
]);
export const Message = z.object({ role: z.string(), parts: z.array(MessagePart) });

export const Target = z.object({
  selector: z.string().nullish(),
  ref: z.string().nullish(),
  role: z.string().nullish(),
  name: z.string().nullish(),
  description: z.string().nullish(),
  matchCount: z.number().nullish(),
  box: Box.nullish(),
});

const Artifact = z.string().describe('A file name inside the session directory');

// What the agent's client received back from a browser tool call (MCP): the exact tool result text.
// This is browser output delivered to the agent, not the full model request.
export const Delivered = z.object({
  text: z.string(),
  chars: z.number(),
  images: z.number().nullish(),
  snapshot: z.enum(['inline', 'file', 'none']).nullish(),
});

export const SessionStart = z.object({
  task: z.string().nullish(),
  agent: z.string().nullish(),
  framework: z.object({ name: z.string(), version: z.string().nullish() }).nullish(),
  provider: z.object({ name: z.string(), sessionId: z.string().nullish() }).nullish(),
  // IDs that tie this trace to other systems: a provider browser session, a hosted run, a CDP target.
  correlation: z.record(z.string(), z.string()).nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
});
export const SessionEnd = z.object({
  status: z.enum(['completed', 'failed', 'error', 'timeout', 'max_steps', 'cancelled', 'unknown']),
  error: z.string().nullish(),
  output: z.string().nullish(),
  // Run totals a framework reported without per-call detail, e.g. Browser Use `result.usage` and `result.cost_usd`.
  usage: Usage.nullish(),
  cost: Cost.nullish(),
});
export const AgentStep = z.object({
  index: z.number(),
  // What the framework reported the agent intended for this step, if anything.
  goal: z.string().nullish(),
  evaluation: z.string().nullish(),
  memory: z.string().nullish(),
  url: z.string().nullish(),
});
export const ModelCall = z.object({
  provider: z.string().nullish(),
  model: z.string().nullish(),
  // The request exactly as the framework delivered it. Images are stored as artifacts.
  // `priorMessages`: how many earlier messages were also sent but are not repeated here (they are the
  // request and response of the previous model calls in this trace).
  request: z.object({ messages: z.array(Message), tools: z.array(z.string()).nullish(), priorMessages: z.number().nullish() }).nullish(),
  response: z.object({ messages: z.array(Message) }).nullish(),
  // Set when the request is not the exact delivered payload, e.g. a framework summary. Explains what is missing.
  fidelity: z.enum(['exact', 'reconstructed', 'unavailable']),
  fidelityNote: z.string().nullish(),
  usage: Usage.nullish(),
  cost: Cost.nullish(),
  operation: z.string().nullish(),
});
export const BrowserAction = z.object({
  name: z.string(),
  args: z.record(z.string(), z.unknown()).nullish(),
  target: Target.nullish(),
  urlBefore: z.string().nullish(),
  urlAfter: z.string().nullish(),
  ok: z.boolean(),
  error: z.string().nullish(),
  screenshot: Artifact.nullish(),
  viewport: Viewport.nullish(),
  // Where the time went: the browser call itself and imge's own capture work.
  timings: z.object({ actionMs: z.number().nullish(), inspectMs: z.number().nullish(), captureMs: z.number().nullish() }).nullish(),
  delivered: Delivered.nullish(),
  pageSnapshot: z.string().nullish(),
  intent: z.string().nullish(),
  warnings: z.array(z.string()).nullish(),
});
export const BrowserObservation = z.object({
  name: z.string(),
  url: z.string().nullish(),
  pageSnapshot: z.string().nullish(),
  screenshot: Artifact.nullish(),
  viewport: Viewport.nullish(),
  delivered: Delivered.nullish(),
  timings: z.object({ actionMs: z.number().nullish(), captureMs: z.number().nullish() }).nullish(),
});
export const BrowserEvent = z.object({
  kind: z.enum(['console-error', 'console', 'page-error', 'request-failed', 'http-error', 'navigation', 'network', 'page', 'system', 'interaction', 'connection', 'other']),
  text: z.string(),
  url: z.string().nullish(),
});
// One Python cell that Browser Use 1.x ran in its REPL.
export const CodeCell = z.object({ language: z.string(), code: z.string(), output: z.string().nullish(), error: z.string().nullish(), outputArtifact: z.string().nullish() });
export const ProviderEvent = z.object({
  provider: z.string(),
  category: z.string(),
  type: z.string(),
  // The provider's own ordering key, kept for deduplication.
  providerSeq: z.union([z.number(), z.string()]).nullish(),
  payload: z.unknown(),
});
// Video belongs to the session as a separate track. It is never turned into DOM events.
export const Recording = z.object({
  format: z.enum(['mp4', 'fmp4', 'webm']),
  artifact: Artifact.nullish(),
  provider: z.string().nullish(),
  pageId: z.string().nullish(),
  // Milliseconds from the session start at which the video starts, when known.
  offsetMs: z.number().nullish(),
  durationMs: z.number().nullish(),
  bytes: z.number().nullish(),
  note: z.string().nullish(),
});
export const ArtifactFile = z.object({ name: z.string(), artifact: Artifact.nullish(), mimeType: z.string().nullish(), bytes: z.number().nullish(), origin: z.string().nullish() });
export const Judgement = z.object({
  success: z.boolean().nullish(),
  reason: z.string().nullish(),
  details: z.record(z.string(), z.unknown()).nullish(),
  reportedBy: z.string().nullish(),
});
export const TraceError = z.object({ message: z.string(), where: z.string().nullish() });

const base = {
  v: z.literal(TRACE_VERSION),
  seq: z.number().int().nonnegative(),
  id: z.string(),
  ts: z.string(),
  durationMs: z.number().nullish(),
  source: Source,
  // The agent step this event belongs to, for correlating model, browser and provider events.
  step: z.number().nullish(),
  parentId: z.string().nullish(),
};
export const TraceEvent = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('session.start'), data: SessionStart }),
  z.object({ ...base, type: z.literal('session.end'), data: SessionEnd }),
  z.object({ ...base, type: z.literal('agent.step'), data: AgentStep }),
  z.object({ ...base, type: z.literal('model.call'), data: ModelCall }),
  z.object({ ...base, type: z.literal('browser.action'), data: BrowserAction }),
  z.object({ ...base, type: z.literal('browser.observation'), data: BrowserObservation }),
  z.object({ ...base, type: z.literal('browser.event'), data: BrowserEvent }),
  z.object({ ...base, type: z.literal('code.cell'), data: CodeCell }),
  z.object({ ...base, type: z.literal('provider.event'), data: ProviderEvent }),
  z.object({ ...base, type: z.literal('recording'), data: Recording }),
  z.object({ ...base, type: z.literal('artifact'), data: ArtifactFile }),
  z.object({ ...base, type: z.literal('judgement'), data: Judgement }),
  z.object({ ...base, type: z.literal('error'), data: TraceError }),
]);

export type TraceEvent = z.infer<typeof TraceEvent>;
export type TraceEventType = TraceEvent['type'];
export type TraceSource = z.infer<typeof Source>;
export type TraceUsage = z.infer<typeof Usage>;
export type TraceCost = z.infer<typeof Cost>;
export type TraceMessage = z.infer<typeof Message>;
export type TraceTarget = z.infer<typeof Target>;
export type DataOf<T extends TraceEventType> = Extract<TraceEvent, { type: T }>['data'];

export function parseTraceLine(line: string): { event: TraceEvent | null; error: string | null } {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch (error) { return { event: null, error: `Invalid JSON: ${(error as Error).message}` }; }
  const parsed = TraceEvent.safeParse(raw);
  return parsed.success ? { event: parsed.data, error: null } : { event: null, error: parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ') };
}
