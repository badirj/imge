import { appendFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { SESSIONS_DIR } from './config.js';
import { extractAgentView } from './snapshot.js';
import type { SessionSummary, SnapshotPatch, Step } from './schema.js';
import { parseTraceLine, type TraceEvent } from './trace/schema.js';
import { stepsToTrace, traceToSteps } from './trace/convert.js';
import { summarizeTrace } from './trace/summary.js';

export function newSessionId(): string { return `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`; }
export function sessionPath(id: string): string {
  if (!/^[\w-]+$/.test(id)) throw new Error('Invalid session ID');
  return join(SESSIONS_DIR, id);
}

function addToSummary(id: string, summary: SessionSummary | null, step: Step): SessionSummary {
  const base: SessionSummary = summary || {
    id, task: step.task || step.firstUrl || '', agent: step.agent || 'Agent', startedAt: step.startedAt, endedAt: step.endedAt,
    durationMs: 0, stepCount: 0, actionCount: 0, failed: false, warningCount: 0, eventCount: 0, responseChars: 0,
  };
  const next = { ...base };
  if (!next.task) next.task = step.task || step.firstUrl || '';
  next.endedAt = step.endedAt;
  next.durationMs = new Date(step.endedAt).getTime() - new Date(next.startedAt).getTime();
  next.stepCount++;
  if (step.kind !== 'observation') next.actionCount++;
  next.failed ||= Boolean(step.error);
  next.warningCount += step.warnings.length;
  next.eventCount += step.events?.length || 0;
  next.responseChars += step.responseChars || 0;
  return next;
}

// What this process remembers about each session it writes: the running summary, the last page
// state and the images already on disk, so nothing is re-read and nothing identical is written twice.
type SessionState = { summary: SessionSummary | null; lastPage: { text: string; index: number } | null; images: Map<string, string> };
const sessions = new Map<string, SessionState>();

// The smallest single block of changed lines that turns `base` into `next`.
export function linePatch(base: string, next: string, from: number): SnapshotPatch {
  const a = base.split('\n'), b = next.split('\n');
  let keepStart = 0;
  while (keepStart < a.length && keepStart < b.length && a[keepStart] === b[keepStart]) keepStart++;
  let keepEnd = 0;
  while (keepEnd < a.length - keepStart && keepEnd < b.length - keepStart && a[a.length - 1 - keepEnd] === b[b.length - 1 - keepEnd]) keepEnd++;
  return { from, keepStart, keepEnd, insert: b.slice(keepStart, b.length - keepEnd) };
}
export function applyPatch(base: string, patch: SnapshotPatch): string {
  const a = base.split('\n');
  return [...a.slice(0, patch.keepStart), ...patch.insert, ...a.slice(a.length - patch.keepEnd)].join('\n');
}

function compact(step: Step, state: SessionState): Step {
  const stored: Step = { ...step };
  if (stored.agentView && extractAgentView(stored.resultText) === stored.agentView) { stored.agentView = ''; stored.agentViewFromResult = true; }
  if (stored.pageSnapshot && state.lastPage?.text === stored.pageSnapshot) { stored.pageSnapshot = null; stored.pageSnapshotFrom = state.lastPage.index; }
  else if (stored.pageSnapshot && state.lastPage) {
    // Store only the changed lines when that is clearly smaller than the whole snapshot.
    const patch = linePatch(state.lastPage.text, stored.pageSnapshot, state.lastPage.index);
    if (applyPatch(state.lastPage.text, patch) === stored.pageSnapshot && JSON.stringify(patch).length < stored.pageSnapshot.length / 2) {
      stored.pageSnapshot = null; stored.pageSnapshotPatch = patch;
    }
  }
  const page = step.pageSnapshot || step.agentView;
  if (page && state.lastPage?.text !== page) state.lastPage = { text: page, index: step.index };
  return stored;
}

export async function saveStep(id: string, step: Step, image: Buffer | null): Promise<void> {
  const directory = sessionPath(id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const state = sessions.get(id) || { summary: null, lastPage: null, images: new Map() };
  sessions.set(id, state);
  if (image && step.screenshot) {
    const hash = createHash('sha256').update(image).digest('hex');
    const existing = state.images.get(hash);
    if (existing) step.screenshot = existing;
    else { await writeFile(join(directory, step.screenshot), image, { mode: 0o600 }); state.images.set(hash, step.screenshot); }
  }
  await appendFile(join(directory, 'steps.jsonl'), `${JSON.stringify(compact(step, state))}\n`, { mode: 0o600 });
  const summary = addToSummary(id, state.summary, step);
  state.summary = summary;
  const file = join(directory, 'summary.json');
  await writeFile(`${file}.tmp`, JSON.stringify(summary), { mode: 0o600 });
  // Windows refuses the rename while the replay server has the file open; the next step retries.
  await rename(`${file}.tmp`, file).catch(() => writeFile(file, JSON.stringify(summary), { mode: 0o600 }));
}
// Trace v1 events of a session. Legacy MCP sessions are converted from their steps.
export async function readTrace(id: string): Promise<{ events: TraceEvent[]; invalid: number; format: 'trace' | 'steps' }> {
  const contents = await readFile(join(sessionPath(id), 'trace.jsonl'), 'utf8').catch(() => null);
  if (contents === null) return { events: stepsToTrace(await readLegacySteps(id)), invalid: 0, format: 'steps' };
  const events: TraceEvent[] = [];
  let invalid = 0;
  for (const line of contents.split('\n')) {
    if (!line.trim()) continue;
    const { event } = parseTraceLine(line);
    if (event) events.push(event); else invalid++;
  }
  return { events, invalid, format: 'trace' };
}
export async function readSteps(id: string): Promise<Step[]> {
  const trace = await readFile(join(sessionPath(id), 'trace.jsonl'), 'utf8').then(() => true, () => false);
  if (trace) return traceToSteps((await readTrace(id)).events);
  return readLegacySteps(id);
}
async function readLegacySteps(id: string): Promise<Step[]> {
  const contents = await readFile(join(sessionPath(id), 'steps.jsonl'), 'utf8');
  const steps = contents.split('\n').filter(Boolean).map(line => JSON.parse(line) as Step);
  // Restore what was stored by reference, in order: references always point to an earlier step.
  const byIndex = new Map<number, Step>();
  for (const step of steps) {
    if (step.agentViewFromResult) { step.agentView = extractAgentView(step.resultText); delete step.agentViewFromResult; }
    if (step.pageSnapshotPatch) {
      const source = byIndex.get(step.pageSnapshotPatch.from);
      const base = source ? (source.pageSnapshot || source.agentView || '') : '';
      step.pageSnapshot = source ? applyPatch(base, step.pageSnapshotPatch) : null;
      delete step.pageSnapshotPatch;
    }
    if (step.pageSnapshotFrom !== undefined) {
      const source = byIndex.get(step.pageSnapshotFrom);
      step.pageSnapshot = source ? (source.pageSnapshot || source.agentView || null) : null;
      delete step.pageSnapshotFrom;
    }
    byIndex.set(step.index, step);
  }
  return steps;
}
async function readSummary(id: string): Promise<SessionSummary | null> {
  try { return JSON.parse(await readFile(join(sessionPath(id), 'summary.json'), 'utf8')) as SessionSummary; }
  catch {
    // Sessions recorded before summaries existed: build one from the steps.
    const trace = await readFile(join(sessionPath(id), 'trace.jsonl'), 'utf8').then(() => true, () => false);
    if (trace) return (await readTrace(id)).events.reduce((state, event) => state.add(event), summarizeTrace(id)).value;
    const steps = await readSteps(id).catch(() => []);
    return steps.reduce<SessionSummary | null>((summary, step) => addToSummary(id, summary, step), null);
  }
}
export async function listSessions(): Promise<SessionSummary[]> {
  const entries = await readdir(SESSIONS_DIR, { withFileTypes: true }).catch(() => []);
  const items = await Promise.all(entries.filter(entry => entry.isDirectory() && /^[\w-]+$/.test(entry.name)).map(entry => readSummary(entry.name)));
  return items.filter((item): item is SessionSummary => item !== null && (item.stepCount > 0 || Boolean(item.traceVersion))).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
