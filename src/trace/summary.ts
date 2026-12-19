import type { SessionSummary } from '../schema.js';
import type { TraceEvent } from './schema.js';

export type TraceSummaryState = { value: SessionSummary; add(event: TraceEvent): TraceSummaryState };

// Builds the session list entry from trace events, one event at a time.
export function summarizeTrace(id: string, initial?: SessionSummary): TraceSummaryState {
  const value: SessionSummary = initial ? { ...initial } : {
    id, task: '', agent: '', startedAt: '', endedAt: '', durationMs: 0, stepCount: 0, actionCount: 0,
    failed: false, warningCount: 0, eventCount: 0, responseChars: 0, traceVersion: 1, source: '',
  };
  return {
    value,
    add(event: TraceEvent) {
      const next = { ...value };
      // An import of a provider session starts and ends when imge ran, not when the session did: its time
      // range comes from the imported events.
      const importMarker = (event.type === 'session.start' || event.type === 'session.end') && event.source.kind === 'provider';
      if (!importMarker || !next.startedAt) {
        if (!next.startedAt || event.ts < next.startedAt || (next.importOnly && !importMarker)) next.startedAt = event.ts;
        const end = new Date(new Date(event.ts).getTime() + (event.durationMs || 0)).toISOString();
        if (!next.endedAt || end > next.endedAt || (next.importOnly && !importMarker)) next.endedAt = end;
        next.importOnly = importMarker;
        next.durationMs = Math.max(0, new Date(next.endedAt).getTime() - new Date(next.startedAt).getTime());
      }
      switch (event.type) {
        case 'session.start':
          next.task = event.data.task || next.task;
          next.agent = event.data.agent || event.data.framework?.name || event.data.provider?.name || next.agent;
          next.source = [event.data.framework?.name, event.data.provider?.name].filter(Boolean).join(' + ') || event.source.name;
          break;
        case 'session.end': {
          if (event.data.status !== 'completed') next.failed = true;
          // Run totals count only when no call reported its own usage.
          const usage = event.data.usage;
          if (usage && !next.inputTokens && !next.outputTokens) { next.inputTokens = usage.inputTokens || 0; next.outputTokens = usage.outputTokens || 0; next.tokenSource = usage.source; }
          if (event.data.cost && next.costUsd === undefined) next.costUsd = event.data.cost.usd;
          break;
        }
        case 'browser.action': next.stepCount++; next.actionCount++; if (!event.data.ok) next.failed = true; break;
        case 'code.cell': next.stepCount++; next.actionCount++; if (event.data.error) next.failed = true; break;
        case 'browser.observation': next.stepCount++; break;
        case 'model.call': {
          next.stepCount++;
          const usage = event.data.usage;
          if (usage) {
            next.inputTokens = (next.inputTokens || 0) + (usage.inputTokens || 0);
            next.outputTokens = (next.outputTokens || 0) + (usage.outputTokens || 0);
            next.tokenSource = next.tokenSource && next.tokenSource !== usage.source ? 'mixed' : usage.source;
          }
          if (event.data.cost) next.costUsd = (next.costUsd || 0) + event.data.cost.usd;
          break;
        }
        case 'browser.event': case 'provider.event': next.eventCount++; break;
        case 'judgement': if (event.data.success === false) next.failed = true; break;
        case 'error': next.failed = true; break;
      }
      return summarizeTrace(id, next);
    },
  };
}
