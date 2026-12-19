import type { TraceEvent, TraceUsage } from './schema.js';

export type PriceTable = Record<string, { inputPerMTok?: number; outputPerMTok?: number; cacheReadPerMTok?: number; cacheWritePerMTok?: number }>;

type ToolStats = { name: string; category: string; count: number; failures: number; totalMs: number; p50Ms: number; p95Ms: number; maxMs: number };
export type SessionProfile = {
  wallMs: number;
  // Time inside each kind of work. Model and browser time can overlap with each other only if the framework runs them in parallel.
  time: { modelMs: number; browserMs: number; codeMs: number; imgeMs: number; untrackedMs: number };
  tools: ToolStats[];
  slowest: { seq: number; type: string; name: string; durationMs: number; step: number | null }[];
  tokens: {
    input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number;
    // How many model calls reported usage (measured) and how many imge estimated from characters.
    measuredCalls: number; estimatedCalls: number; callsWithoutUsage: number;
    // What browser tools returned to the agent, in estimated tokens (characters / 4). Not a model bill.
    deliveredToAgentEstimate: number;
    byModel: { model: string; calls: number; input: number; output: number; source: string }[];
    byStep: { step: number; input: number; output: number }[];
    // Set when the only usage numbers are run totals (no per-call breakdown).
    runTotalsOnly?: { source: string; reportedBy: string | null; requests: number | null };
  };
  cost: { usd: number | null; sources: string[]; uncostedCalls: number };
};

const percentile = (values: number[], p: number) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1)];
};
const sum = (usage: TraceUsage | null | undefined, key: keyof TraceUsage) => typeof usage?.[key] === 'number' ? usage[key] as number : 0;

// Covers [start, end) intervals and returns the total length covered, so overlapping work is not counted twice.
function covered(intervals: [number, number][]): number {
  let total = 0, until = -Infinity;
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    if (end <= until) continue;
    total += end - Math.max(start, until);
    until = end;
  }
  return total;
}

export function costFor(model: string | null | undefined, usage: TraceUsage, prices: PriceTable): number | null {
  const price = model ? prices[model] : undefined;
  if (!price || usage.source !== 'measured') return null;
  const per = (tokens: number | null | undefined, rate: number | undefined) => (tokens || 0) * (rate || 0) / 1_000_000;
  return per(usage.inputTokens, price.inputPerMTok) + per(usage.outputTokens, price.outputPerMTok)
    + per(usage.cacheReadTokens, price.cacheReadPerMTok) + per(usage.cacheWriteTokens, price.cacheWritePerMTok);
}

export function profileTrace(events: TraceEvent[], prices: PriceTable = {}): SessionProfile {
  const times = events.map(event => new Date(event.ts).getTime());
  const ends = events.map((event, i) => times[i] + (event.durationMs || 0));
  // A provider import's own start and end mark when imge ran, not when the session ran.
  const timed = events.map((event, i) => i).filter(i => !((events[i].type === 'session.start' || events[i].type === 'session.end') && events[i].source.kind === 'provider'));
  const span = timed.length ? timed : events.map((_, i) => i);
  const wallMs = span.length ? Math.max(...span.map(i => ends[i])) - Math.min(...span.map(i => times[i])) : 0;
  const intervals: Record<'model' | 'browser' | 'code' | 'imge', [number, number][]> = { model: [], browser: [], code: [], imge: [] };
  let imgeMs = 0;
  const durations = new Map<string, { category: string; values: number[]; failures: number }>();
  const tokens: SessionProfile['tokens'] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, measuredCalls: 0, estimatedCalls: 0, callsWithoutUsage: 0, deliveredToAgentEstimate: 0, byModel: [], byStep: [] };
  const byModel = new Map<string, SessionProfile['tokens']['byModel'][number]>();
  const byStep = new Map<number, { step: number; input: number; output: number }>();
  let costUsd = 0, costed = false, uncosted = 0;
  const costSources = new Set<string>();
  let runTotals: Extract<TraceEvent, { type: 'session.end' }>['data'] | null = null;

  events.forEach((event, i) => {
    const interval: [number, number] = [times[i], ends[i]];
    let name = '', category = '', failed = false;
    if (event.type === 'browser.action' || event.type === 'browser.observation') {
      category = 'browser'; name = event.data.name;
      failed = event.type === 'browser.action' && !event.data.ok;
      const capture = (event.data.timings?.captureMs || 0) + ((event.data.timings as { inspectMs?: number | null } | null)?.inspectMs || 0);
      imgeMs += capture;
      // The browser interval excludes imge's own capture work when it was measured.
      const actionMs = event.data.timings?.actionMs;
      intervals.browser.push(actionMs != null ? [times[i], times[i] + actionMs] : interval);
      if (actionMs != null) intervals.imge.push([times[i] + actionMs, ends[i]]);
      if (event.data.delivered) tokens.deliveredToAgentEstimate += Math.ceil(event.data.delivered.chars / 4);
    } else if (event.type === 'model.call') {
      category = 'model'; name = event.data.model || event.data.operation || 'model';
      intervals.model.push(interval);
      const usage = event.data.usage;
      if (!usage) tokens.callsWithoutUsage++;
      else {
        if (usage.source === 'measured') tokens.measuredCalls++; else tokens.estimatedCalls++;
        tokens.input += sum(usage, 'inputTokens'); tokens.output += sum(usage, 'outputTokens');
        tokens.cacheRead += sum(usage, 'cacheReadTokens'); tokens.cacheWrite += sum(usage, 'cacheWriteTokens');
        tokens.reasoning += sum(usage, 'reasoningTokens');
        const key = event.data.model || 'unknown model';
        const entry = byModel.get(key) || { model: key, calls: 0, input: 0, output: 0, source: usage.source };
        entry.calls++; entry.input += sum(usage, 'inputTokens'); entry.output += sum(usage, 'outputTokens');
        if (entry.source !== usage.source) entry.source = 'mixed';
        byModel.set(key, entry);
        if (event.step != null) {
          const stepEntry = byStep.get(event.step) || { step: event.step, input: 0, output: 0 };
          stepEntry.input += sum(usage, 'inputTokens'); stepEntry.output += sum(usage, 'outputTokens');
          byStep.set(event.step, stepEntry);
        }
      }
      if (event.data.cost) { costUsd += event.data.cost.usd; costed = true; costSources.add(event.data.cost.source); }
      else {
        const priced = usage ? costFor(event.data.model, usage, prices) : null;
        if (priced !== null) { costUsd += priced; costed = true; costSources.add('price-config'); }
        else uncosted++;
      }
    } else if (event.type === 'code.cell') {
      category = 'code'; name = `${event.data.language} cell`; failed = Boolean(event.data.error);
      intervals.code.push(interval);
    } else if (event.type === 'session.end') runTotals = event.data;
    if (!name) return;
    const key = `${category}:${name}`;
    const entry = durations.get(key) || { category, values: [], failures: 0 };
    entry.values.push(event.durationMs || 0);
    if (failed) entry.failures++;
    durations.set(key, entry);
  });

  // Run totals fill in only what per-call events did not report, so nothing is counted twice.
  const totals = runTotals as Extract<TraceEvent, { type: 'session.end' }>['data'] | null;
  if (totals?.usage && tokens.measuredCalls + tokens.estimatedCalls === 0) {
    const usage = totals.usage;
    tokens.input = sum(usage, 'inputTokens'); tokens.output = sum(usage, 'outputTokens');
    tokens.cacheRead = sum(usage, 'cacheReadTokens'); tokens.cacheWrite = sum(usage, 'cacheWriteTokens'); tokens.reasoning = sum(usage, 'reasoningTokens');
    tokens.runTotalsOnly = { source: usage.source, reportedBy: usage.reportedBy ?? null, requests: usage.requests ?? null };
  }
  if (totals?.cost && !costed) { costUsd = totals.cost.usd; costed = true; costSources.add(totals.cost.source); uncosted = 0; }
  const modelMs = covered(intervals.model), browserMs = covered(intervals.browser), codeMs = covered(intervals.code);
  const tools: ToolStats[] = [...durations.entries()].map(([key, entry]) => ({
    name: key.slice(entry.category.length + 1), category: entry.category, count: entry.values.length, failures: entry.failures,
    totalMs: entry.values.reduce((a, b) => a + b, 0), p50Ms: percentile(entry.values, 50), p95Ms: percentile(entry.values, 95), maxMs: Math.max(...entry.values),
  })).sort((a, b) => b.totalMs - a.totalMs);
  const slowest = events
    .filter(event => ['browser.action', 'browser.observation', 'model.call', 'code.cell'].includes(event.type) && event.durationMs)
    .sort((a, b) => (b.durationMs || 0) - (a.durationMs || 0)).slice(0, 10)
    .map(event => ({ seq: event.seq, type: event.type, step: event.step ?? null, durationMs: event.durationMs || 0,
      name: 'name' in event.data && typeof event.data.name === 'string' ? event.data.name : event.type === 'model.call' ? event.data.model || 'model' : event.type }));
  tokens.byModel = [...byModel.values()];
  tokens.byStep = [...byStep.values()].sort((a, b) => a.step - b.step);
  return {
    wallMs,
    time: { modelMs, browserMs, codeMs, imgeMs, untrackedMs: Math.max(0, wallMs - covered([...intervals.model, ...intervals.browser, ...intervals.code, ...intervals.imge])) },
    tools, slowest, tokens,
    cost: { usd: costed ? Number(costUsd.toFixed(6)) : null, sources: [...costSources], uncostedCalls: uncosted },
  };
}
