import type { Step, StepEvent, Warning } from '../schema.js';
import { TRACE_VERSION, type TraceEvent, type TraceMessage } from './schema.js';

const WARNINGS = new Set<Warning>(['same-name', 'unnamed', 'intent-mismatch', 'repeated', 'repeated-error']);
const MAX_EVENTS_PER_STEP = 100;

// Legacy MCP sessions (steps.jsonl) as trace v1 events, so every session can be read one way.
export function stepsToTrace(steps: Step[]): TraceEvent[] {
  const events: TraceEvent[] = [];
  const source = { kind: 'mcp' as const, name: 'playwright-mcp' };
  let seq = 0;
  const push = (event: Omit<TraceEvent, 'v' | 'seq' | 'id' | 'source'> & { source?: TraceEvent['source'] }) =>
    events.push({ v: TRACE_VERSION, seq: seq++, id: `legacy-${seq}`, source, ...event } as TraceEvent);
  const first = steps[0];
  if (!first) return events;
  push({ type: 'session.start', ts: first.startedAt, data: { task: first.task, agent: first.agent, framework: { name: 'playwright-mcp' } } });
  for (const step of steps) {
    const delivered = { text: step.resultText, chars: step.responseChars ?? step.resultText.length, images: step.responseImages ?? null, snapshot: step.snapshotDelivery ?? null };
    const viewport = step.targetBox ? { width: step.targetBox.viewportWidth, height: step.targetBox.viewportHeight } : step.clickPoint ? { width: step.clickPoint.width, height: step.clickPoint.height } : null;
    const common = { ts: step.startedAt, durationMs: step.durationMs, step: step.index };
    if (step.kind === 'observation') {
      push({ ...common, type: 'browser.observation', data: {
        name: step.toolName, pageSnapshot: step.pageSnapshot ?? (step.agentView || null), screenshot: step.screenshot, viewport, delivered,
        timings: step.timings ? { actionMs: step.timings.actionMs ?? null, captureMs: step.timings.captureMs ?? null } : null,
      } });
    } else {
      const box = step.targetBox ? { x: step.targetBox.x, y: step.targetBox.y, width: step.targetBox.width, height: step.targetBox.height } : null;
      push({ ...common, type: 'browser.action', data: {
        name: step.toolName, args: step.arguments,
        target: step.target ? { ref: step.target.ref, role: step.target.role, name: step.target.name, matchCount: step.target.matchCount, box } : null,
        urlBefore: step.urlBefore ?? null, urlAfter: step.urlAfter ?? null, ok: !step.error, error: step.failureReason || step.error,
        screenshot: step.screenshot, viewport, timings: step.timings ?? null, delivered,
        pageSnapshot: step.pageSnapshot ?? (step.agentView || null), intent: step.intent ?? null, warnings: step.warnings,
      } });
    }
    for (const event of step.events || []) {
      push({ type: 'browser.event', ts: event.at, step: step.index, data: { kind: event.type === 'console' ? 'console' : event.type, text: event.text, url: event.url } });
    }
  }
  return events;
}

const textOf = (messages: TraceMessage[] | null | undefined) => (messages || []).map(message => message.parts.map(part => {
  if (part.type === 'text' || part.type === 'reasoning') return part.text;
  if (part.type === 'tool-call') return `→ ${part.name}(${JSON.stringify(part.args ?? {})})`;
  if (part.type === 'tool-result') return part.content;
  return '[image]';
}).join('\n')).join('\n\n');

export function providerEventKind(category: string, type: string): StepEvent['type'] {
  const value = `${category} ${type}`.toLowerCase();
  if (/console/.test(category)) return /error/.test(value) ? 'console-error' : 'console';
  if (/network|proxy/.test(category)) return /fail|error/.test(value) ? 'request-failed' : 'network';
  if (/page/.test(category)) return /navigation/.test(type) ? 'navigation' : /crash/.test(type) ? 'page-error' : 'page';
  if (/system|captcha|monitor/.test(category)) return 'system';
  if (/interaction/.test(category)) return 'interaction';
  if (/connection|control/.test(category)) return 'connection';
  return 'other';
}

function eventText(event: TraceEvent): StepEvent | null {
  if (event.type === 'browser.event') return { type: event.data.kind, text: event.data.text, url: event.data.url ?? null, at: event.ts };
  if (event.type === 'provider.event') {
    const payload = event.data.payload && typeof event.data.payload === 'object' ? event.data.payload as Record<string, unknown> : {};
    const detail = [payload.text, payload.message, payload.url, payload.method, payload.status].filter(value => typeof value === 'string' || typeof value === 'number').join(' ');
    const failedHttp = typeof payload.status === 'number' && payload.status >= 400;
    return { type: failedHttp ? 'http-error' : providerEventKind(event.data.category, event.data.type), source: event.data.provider, text: `${event.data.type}${detail ? `: ${detail}` : ''}`.slice(0, 300), url: typeof payload.url === 'string' ? payload.url : null, at: event.ts };
  }
  if (event.type === 'error') return { type: 'other', text: event.data.message, url: null, at: event.ts };
  if (event.type === 'recording') return { type: 'other', source: event.data.provider ?? undefined, text: `Recording (${event.data.format}${event.data.bytes ? `, ${Math.round(event.data.bytes / 1024)} KB` : ''})${event.data.note ? `: ${event.data.note}` : ''}`, url: null, at: event.ts };
  return null;
}

// Trace v1 events as replay steps: one step per action, observation, model call or code cell.
export function traceToSteps(input: TraceEvent[]): Step[] {
  // Events can be written out of time order: a model wrapper records calls live while an adapter imports the
  // rest of the run afterwards. The timeline follows time, then write order.
  const events = [...input].sort((a, b) => a.ts.localeCompare(b.ts) || a.seq - b.seq);
  const start = events.find(event => event.type === 'session.start');
  const task = start?.type === 'session.start' ? start.data.task ?? null : null;
  const agent = start?.type === 'session.start' ? start.data.agent || start.data.framework?.name || start.data.provider?.name || null : null;
  const goals = new Map<number, string>();
  for (const event of events) if (event.type === 'agent.step' && event.data.goal) goals.set(event.data.index, event.data.goal);
  const steps: Step[] = [];
  let firstUrl: string | null = null;
  let waiting: StepEvent[] = [];
  const attach = (item: StepEvent) => {
    const owner = steps.at(-1);
    const list = owner ? (owner.events ||= []) : waiting;
    // Events before the first step are all kept: a session with only provider events becomes steps of them below.
    if (!owner || list.length < MAX_EVENTS_PER_STEP) list.push(item);
  };
  for (const event of events) {
    const extra = eventText(event);
    if (extra) { attach(extra); continue; }
    if (!['browser.action', 'browser.observation', 'model.call', 'code.cell'].includes(event.type)) continue;
    const started = new Date(event.ts).getTime();
    const step: Step = {
      index: steps.length + 1, toolName: '', kind: 'action', arguments: {}, resultText: '', agentView: '', pageSnapshot: null,
      error: null, failureReason: null, startedAt: event.ts, endedAt: new Date(started + (event.durationMs || 0)).toISOString(),
      durationMs: event.durationMs || 0, screenshot: null, target: null, clickPoint: null, warnings: [], agent, task, firstUrl,
      trackingHits: [], agentStep: event.step ?? null, intent: event.step != null ? goals.get(event.step) ?? null : null,
      events: waiting.length ? waiting.slice(-MAX_EVENTS_PER_STEP) : undefined,
    };
    waiting = [];
    if (event.type === 'browser.action' || event.type === 'browser.observation') {
      const data = event.data;
      step.toolName = data.name;
      step.kind = event.type === 'browser.action' ? 'action' : 'observation';
      step.screenshot = data.screenshot ?? null;
      step.screenshotSource = data.screenshot ? 'recorder' : undefined;
      step.pageSnapshot = data.pageSnapshot ?? null;
      step.resultText = data.delivered?.text ?? '';
      step.responseChars = data.delivered?.chars;
      step.responseImages = data.delivered?.images ?? undefined;
      step.snapshotDelivery = data.delivered?.snapshot ?? undefined;
      step.timings = data.timings ?? null;
      if (event.type === 'browser.action') {
        const action = event.data;
        step.arguments = action.args || {};
        if (!action.ok) { step.error = action.error || 'Action failed'; step.failureReason = (action.error || 'Action failed').split('\n')[0].slice(0, 180); }
        if (!step.resultText) step.resultText = action.ok ? 'OK' : step.error || '';
        const target = action.target;
        if (target) step.target = { ref: target.ref ?? target.selector ?? null, role: target.role ?? null, name: target.name ?? target.description ?? null, matchCount: target.matchCount ?? null };
        const viewport = action.viewport;
        if (target?.box && viewport) {
          step.targetBox = { ...target.box, viewportWidth: viewport.width, viewportHeight: viewport.height };
          if (/click|tap/i.test(action.name)) step.clickPoint = { x: target.box.x + target.box.width / 2, y: target.box.y + target.box.height / 2, width: viewport.width, height: viewport.height };
        }
        step.urlBefore = action.urlBefore ?? null; step.urlAfter = action.urlAfter ?? null;
        step.intent = action.intent ?? step.intent;
        step.warnings = (action.warnings || []).filter((warning): warning is Warning => WARNINGS.has(warning as Warning));
        const url = typeof action.args?.url === 'string' ? action.args.url : null;
        if (!firstUrl && url) firstUrl = step.firstUrl = url;
      }
    } else if (event.type === 'model.call') {
      step.kind = 'model';
      step.toolName = event.data.operation || 'model call';
      step.model = event.data;
      step.resultText = textOf(event.data.response?.messages);
      step.responseChars = step.resultText.length;
    } else if (event.type === 'code.cell') {
      step.kind = 'code';
      step.toolName = `${event.data.language} cell`;
      step.arguments = { code: event.data.code };
      step.resultText = [event.data.output, event.data.error].filter(Boolean).join('\n');
      if (event.data.error) { step.error = event.data.error; step.failureReason = event.data.error.split('\n').filter(Boolean).at(-1)?.slice(0, 180) || 'Cell failed'; }
    }
    steps.push(step);
  }
  // A provider import without agent actions: its events, in groups, so the timeline still shows them.
  for (let offset = 0; !steps.length && offset < waiting.length; offset += MAX_EVENTS_PER_STEP) {
    const group = waiting.slice(offset, offset + MAX_EVENTS_PER_STEP);
    const first = group[0], last = group.at(-1)!;
    const durationMs = Math.max(0, new Date(last.at).getTime() - new Date(first.at).getTime());
    const sources = [...new Set(group.map(item => item.source).filter(Boolean))].join(', ');
    steps.push({ index: 1, toolName: `${sources || 'session'} events`, kind: 'observation', arguments: {}, resultText: `${group.length} events`, agentView: '', pageSnapshot: null,
      error: null, failureReason: null, startedAt: first.at, endedAt: last.at, durationMs, screenshot: null, target: null, clickPoint: null, warnings: [], agent, task, firstUrl,
      trackingHits: [], agentStep: null, intent: null, events: group });
  }
  steps.forEach((step, index) => { step.index = index + 1; });
  return steps;
}
