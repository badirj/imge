export type Warning = 'same-name' | 'unnamed' | 'intent-mismatch' | 'repeated' | 'repeated-error';
export type TargetInfo = {
  ref: string | null;
  role: string | null;
  name: string | null;
  matchCount: number | null;
};
export type ClickPoint = { x: number; y: number; width: number; height: number };
export type StepEvent = {
  type: 'console-error' | 'page-error' | 'request-failed' | 'http-error' | 'console' | 'navigation' | 'network' | 'page' | 'system' | 'interaction' | 'connection' | 'other';
  // Where an event came from when it is not imge's own CDP listener, e.g. 'kernel' telemetry.
  source?: string;
  text: string;
  url: string | null;
  at: string;
};
// How the page snapshot reached the agent: inline in the response, only as a file link, or not at all.
export type SnapshotDelivery = 'inline' | 'file' | 'none';
export type SnapshotPatch = { from: number; keepStart: number; keepEnd: number; insert: string[] };
export type Step = {
  index: number;
  toolName: string;
  // Actions change the page; observations only read it (snapshot, screenshot, console, network).
  kind?: 'action' | 'observation' | 'model' | 'code';
  arguments: Record<string, unknown>;
  // The full text the agent received for this call, with secrets masked.
  resultText: string;
  // The inline page snapshot the agent received, if any.
  agentView: string;
  // The page snapshot Playwright MCP wrote to a file instead of returning it, if any.
  pageSnapshot?: string | null;
  snapshotDelivery?: SnapshotDelivery;
  // On disk only: the page snapshot equals the page state of this earlier step and is not stored again.
  pageSnapshotFrom?: number;
  // On disk only: the page snapshot is the page state of step `from` with lines replaced in one block.
  pageSnapshotPatch?: SnapshotPatch;
  // On disk only: agentView is the snapshot inside resultText and is not stored twice.
  agentViewFromResult?: boolean;
  // The element the agent said it meant (the tool's `element` argument).
  intent?: string | null;
  responseChars?: number;
  responseImages?: number;
  events?: StepEvent[];
  error: string | null;
  failureReason: string | null;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  screenshot: string | null;
  // 'agent' when the stored image is the one the agent received; 'recorder' when imge captured it.
  screenshotSource?: 'agent' | 'recorder';
  target: TargetInfo | null;
  clickPoint: ClickPoint | null;
  // The target element's box in screenshot pixels, measured just before the action.
  targetBox?: { x: number; y: number; width: number; height: number; viewportWidth: number; viewportHeight: number } | null;
  urlBefore?: string | null;
  urlAfter?: string | null;
  // Where the step's time went: the browser call and imge's own inspection and capture.
  timings?: { actionMs?: number | null; inspectMs?: number | null; captureMs?: number | null } | null;
  // Trace sessions only: the model request and response for a model step, and the agent step it belongs to.
  model?: import('./trace/schema.js').DataOf<'model.call'> | null;
  agentStep?: number | null;
  warnings: Warning[];
  agent: string | null;
  task: string | null;
  firstUrl: string | null;
  trackingHits: [];
};
export type SessionSummary = {
  id: string;
  task: string;
  agent: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  stepCount: number;
  actionCount: number;
  failed: boolean;
  warningCount: number;
  eventCount: number;
  responseChars: number;
  // Set for sessions recorded in trace format v1 (SDKs and provider imports).
  traceVersion?: number;
  // Internal: the time range so far comes only from an import's own start event.
  importOnly?: boolean;
  source?: string;
  inputTokens?: number;
  outputTokens?: number;
  tokenSource?: 'measured' | 'estimated' | 'mixed';
  costUsd?: number;
};
