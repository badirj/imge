import type { SessionSummary, Step, StepEvent } from './schema.js';

// Why a step failed, from rules over what was recorded. These are leads for whoever debugs the run,
// not verdicts: no model is involved and each one carries the evidence it was drawn from.
export type FailureCategory =
  | 'stale-ref' | 'element-not-found' | 'ambiguous-element' | 'not-interactable' | 'blocked-by-dialog'
  | 'navigation-failed' | 'browser-closed' | 'invalid-arguments' | 'timeout' | 'script-error'
  | 'auth-lost' | 'blocked-by-site' | 'unknown';
export type IssueCategory = 'wrong-element' | 'ambiguous-element' | 'unnamed-element' | 'loop' | 'repeated-error' | 'auth-lost' | 'blocked-by-site';

export type Failure = {
  step: number; tool: string; category: FailureCategory; message: string;
  evidence: string[]; hint: string; confidence: 'high' | 'medium' | 'low';
};
export type Issue = { step: number; tool: string; category: IssueCategory; detail: string };
export type Diagnosis = {
  status: 'failed' | 'warnings' | 'clean';
  headline: string;
  failures: Failure[];
  issues: Issue[];
  // Page problems the agent was never told about: they are in the recording, not in any tool result.
  unseenPageProblems: { total: number; byType: Record<string, number>; examples: { step: number; type: string; text: string; url: string | null }[] };
};

const HINTS: Record<FailureCategory, string> = {
  'stale-ref': 'The ref came from an older snapshot and is gone from the page. Act on refs from the latest snapshot, or take a new one first.',
  'element-not-found': 'The element was not on the page when the action ran. Check the page state at this step: it may appear later (wait for it) or carry another name.',
  'ambiguous-element': 'More than one element matched. Use a more specific locator (role and name inside a region) or the ref of the intended element.',
  'not-interactable': 'The element was found but could not be used: hidden, disabled, covered or moving. Check what covers it or what enables it.',
  'blocked-by-dialog': 'A dialog was open. Handle it (accept or dismiss) before other actions.',
  'navigation-failed': 'The page did not load. Check the URL, the server and the network events at this step.',
  'browser-closed': 'The page or browser closed during the action.',
  'invalid-arguments': 'The tool call itself was malformed. Check the arguments against the tool schema.',
  timeout: 'The action waited and gave up. Check the page events around this step for slow or failed requests.',
  'script-error': 'The script or code cell threw. See the error and the code.',
  'auth-lost': 'The browser landed on a sign-in page: the session lost its login or never had it.',
  'blocked-by-site': 'The site may be refusing automation (captcha, bot check, 403 or 429).',
  unknown: 'No rule matched. Read the full response of this step.',
};

// Ordered: the first rule that matches the error text wins. Call logs mention the wait before the reason.
const RULES: [FailureCategory, RegExp, 'high' | 'medium'][] = [
  ['invalid-arguments', /invalid arguments|MCP error -32602|expected \w+, received|unknown tool|tool "?\w+"? not found|input validation error/i, 'high'],
  ['blocked-by-dialog', /modal state|does not handle the modal|dialog is (open|showing)/i, 'high'],
  ['stale-ref', /ref \S+ not found|not found in the current page snapshot|stale (element|ref)/i, 'high'],
  ['ambiguous-element', /strict mode violation|resolved to ([2-9]|\d{2,}) elements/i, 'high'],
  ['browser-closed', /target (page, context or browser )?(has been |was )?closed|browser has (been )?(closed|disconnected)|session closed|page crashed|target crashed/i, 'high'],
  ['navigation-failed', /net::ERR_\w+|NS_ERROR_\w+|navigation (failed|interrupted|timeout)|page\.goto:/i, 'high'],
  ['not-interactable', /not visible|not enabled|is disabled|intercepts pointer events|not stable|outside of the viewport|not editable|not attached|detached from|not an? <(input|select|textarea)/i, 'high'],
  ['element-not-found', /resolved to 0 elements|no (such )?element|element (is )?not found|could not find|unable to (find|locate)|waiting for (locator|getBy|selector)/i, 'medium'],
  ['timeout', /timeout \d+ ?ms exceeded|timed out|timeouterror/i, 'medium'],
];

const LOGIN_PATH = /\/(log-?in|sign-?in|auth|sso|session\/new|account\/login)(\/|\?|#|$)/i;
const BOT_CHECK = /captcha|verify (that )?you are (a )?human|are you a robot|just a moment\.\.\.|checking your browser|access denied|unusual traffic/i;
const PAGE_PROBLEMS = new Set<StepEvent['type']>(['console-error', 'page-error', 'request-failed', 'http-error']);
// Playwright call logs carry terminal colour codes.
export const stripAnsi = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');
const firstLine = (text: string) => text.split('\n').map(line => line.trim()).find(line => line && !line.startsWith('#')) || text.trim();
const clip = (text: string, length = 200) => text.length > length ? `${text.slice(0, length - 1)}…` : text;
const pathOf = (url: string | null | undefined) => { try { return url ? new URL(url).pathname + new URL(url).search : ''; } catch { return url || ''; } };
const statusOf = (event: StepEvent) => Number(/\b([45]\d\d)\b/.exec(event.text)?.[1] || 0);

function wentToLogin(step: Step): boolean {
  return Boolean(step.urlAfter && LOGIN_PATH.test(pathOf(step.urlAfter)) && !LOGIN_PATH.test(pathOf(step.urlBefore)));
}
function botCheck(step: Step): string | null {
  const text = `${step.pageSnapshot || ''}\n${step.agentView || ''}`;
  const match = BOT_CHECK.exec(text);
  if (match) return `Page text: "${match[0]}"`;
  const refused = (step.events || []).find(event => event.type === 'http-error' && [403, 429].includes(statusOf(event)) && event.url && step.urlAfter && pathOf(event.url) === pathOf(step.urlAfter));
  return refused ? `${refused.text} for the page itself` : null;
}

// The agent was told when the event's text, or for a failed request its URL, is in the tool result.
function seenByAgent(step: Step, event: StepEvent): boolean {
  if (event.text && step.resultText.includes(event.text)) return true;
  return event.type === 'request-failed' && Boolean(step.error && event.url && step.resultText.includes(event.url));
}

export function classifyFailure(step: Step): Failure {
  const text = stripAnsi(step.error || step.failureReason || '');
  const message = clip(stripAnsi(step.failureReason || firstLine(text)));
  const evidence: string[] = [];
  let category: FailureCategory = 'unknown', confidence: Failure['confidence'] = 'low';
  for (const [name, pattern, level] of RULES) {
    const match = pattern.exec(text);
    if (!match) continue;
    // Quote the whole line that matched: for a covered element it names what covers it.
    const line = text.slice(text.lastIndexOf('\n', match.index) + 1).split('\n')[0].trim().replace(/^-\s*/, '');
    category = name; confidence = level; evidence.push(`Error says: "${clip(line || match[0], 200)}"`); break;
  }
  // Playwright waits for a locator before every action: once it resolved, the element was there.
  if (category === 'element-not-found' && /locator resolved to </.test(text)) { category = 'timeout'; evidence.push('The locator resolved to an element, so it existed but the action never completed.'); }
  if (category === 'unknown' || category === 'timeout') {
    if (category === 'unknown' && (step.kind === 'code' || /evaluate|run_code/.test(step.toolName))) { category = 'script-error'; confidence = 'medium'; evidence.push(`${step.toolName} raised an error`); }
    else if (wentToLogin(step)) { category = 'auth-lost'; confidence = 'medium'; evidence.push(`URL changed to ${pathOf(step.urlAfter)}`); }
    else {
      const blocked = botCheck(step);
      if (blocked) { category = 'blocked-by-site'; confidence = 'medium'; evidence.push(blocked); }
    }
  }
  // What the page did at the same time, which often explains a timeout or a missing element.
  const problems = (step.events || []).filter(event => PAGE_PROBLEMS.has(event.type));
  if (problems.length) evidence.push(`${problems.length} page problem(s) during this step, first: ${problems[0].type} ${clip(problems[0].text, 100)}`);
  if (step.target?.matchCount && step.target.matchCount > 1 && category !== 'ambiguous-element') evidence.push(`${step.target.matchCount} elements share the target's name`);
  // The MCP client, not the browser, stopped waiting: the call outlived the client's request timeout.
  const clientGaveUp = category === 'timeout' && /-32001|request timed out/i.test(text);
  const hint = clientGaveUp ? 'The MCP client stopped waiting before the tool call finished: the call ran longer than the client request timeout (often a long script or wait). Split the work or wait in shorter steps.' : HINTS[category];
  return { step: step.index, tool: step.toolName, category, message, evidence, hint, confidence };
}

export function diagnoseSteps(steps: Step[]): Diagnosis {
  const failures = steps.filter(step => step.error).map(classifyFailure);
  const failed = new Set(failures.map(failure => failure.step));
  const issues: Issue[] = [];
  const add = (step: Step, category: IssueCategory, detail: string) => issues.push({ step: step.index, tool: step.toolName, category, detail });
  for (const step of steps) {
    const target = step.target?.name ? `"${step.target.name}"` : 'the target';
    if (step.warnings.includes('intent-mismatch')) add(step, 'wrong-element', `The agent meant "${step.intent}" but acted on ${step.target?.role || 'element'} ${target}.`);
    if (step.warnings.includes('same-name')) add(step, 'ambiguous-element', `${step.target?.matchCount || 'Several'} elements are named ${target}; the agent may have picked the wrong one.`);
    if (step.warnings.includes('unnamed')) add(step, 'unnamed-element', 'The element has no accessible name, so the agent could not tell what it was.');
    if (step.warnings.includes('repeated')) add(step, 'loop', 'Third identical call in a row: the agent may be stuck.');
    if (step.warnings.includes('repeated-error')) add(step, 'repeated-error', 'The same failure as the previous failed step: the agent retried without changing approach.');
    if (!failed.has(step.index) && wentToLogin(step)) add(step, 'auth-lost', `The page moved to a sign-in page (${pathOf(step.urlAfter)}).`);
    if (!failed.has(step.index)) { const blocked = botCheck(step); if (blocked) add(step, 'blocked-by-site', blocked); }
  }
  const byType: Record<string, number> = {};
  const examples: Diagnosis['unseenPageProblems']['examples'] = [];
  let total = 0;
  for (const step of steps) for (const event of step.events || []) {
    if (!PAGE_PROBLEMS.has(event.type) || seenByAgent(step, event)) continue;
    total++; byType[event.type] = (byType[event.type] || 0) + 1;
    if (examples.length < 5) examples.push({ step: step.index, type: event.type, text: clip(event.text, 160), url: event.url });
  }
  const status = failures.length ? 'failed' : issues.length || total ? 'warnings' : 'clean';
  let headline: string;
  if (failures.length) {
    const first = failures[0];
    headline = `${failures.length} failed step(s). First at step ${first.step} (${first.tool}): ${first.category}, ${first.message}`;
  } else if (issues.length) headline = `No failed step, ${issues.length} warning(s). First at step ${issues[0].step}: ${issues[0].category}.`;
  else if (total) headline = `No failed step, but the page logged ${total} problem(s) the agent did not see.`;
  else headline = 'No failures, warnings or page problems recorded.';
  return { status, headline, failures, issues, unseenPageProblems: { total, byType, examples } };
}

// One line of the timeline per step: enough to see the run at a glance, with details left to get_step.
export function stepLine(step: Step) {
  const target = step.target ? [step.target.role, step.target.name && `"${clip(step.target.name, 60)}"`].filter(Boolean).join(' ') || step.target.ref : null;
  const url = typeof step.arguments?.url === 'string' ? step.arguments.url : null;
  const problems = (step.events || []).filter(event => PAGE_PROBLEMS.has(event.type)).length;
  const tokens = step.model?.usage ? { input: step.model.usage.inputTokens ?? null, output: step.model.usage.outputTokens ?? null, source: step.model.usage.source } : undefined;
  return {
    step: step.index, kind: step.kind || 'action', tool: step.toolName,
    ...(step.intent ? { intent: clip(step.intent, 100) } : {}),
    ...(target ? { target } : {}),
    ...(url ? { url } : {}),
    ...(step.urlAfter && step.urlAfter !== step.urlBefore ? { urlAfter: step.urlAfter } : {}),
    ...(step.model?.model ? { model: step.model.model } : {}),
    ...(tokens ? { tokens } : {}),
    ms: step.durationMs,
    ...(step.error ? { error: clip(step.failureReason || firstLine(step.error), 160) } : {}),
    ...(step.warnings.length ? { warnings: step.warnings } : {}),
    ...(problems ? { pageProblems: problems } : {}),
  };
}

// A step's identity for lining up two runs of the same task: what was done and to what, not when.
export function stepSignature(step: Step): string {
  const target = step.target?.name || step.intent || (typeof step.arguments?.url === 'string' ? pathOf(step.arguments.url) : '') || '';
  return `${step.kind || 'action'}|${step.toolName}|${target.toLowerCase().trim()}`;
}

// Longest common subsequence of step signatures: which steps the two runs share, in order.
function align(a: string[], b: string[]): [number, number][] {
  const n = a.length, m = b.length;
  const table = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[i] === b[j]) { pairs.push([i, j]); i++; j++; }
    else if (table[i + 1][j] >= table[i][j + 1]) i++; else j++;
  }
  return pairs;
}

const MAX_ALIGNED = 2000;
export function compareRuns(a: { summary: SessionSummary | null; steps: Step[] }, b: { summary: SessionSummary | null; steps: Step[] }) {
  const stepsA = a.steps.slice(0, MAX_ALIGNED), stepsB = b.steps.slice(0, MAX_ALIGNED);
  const pairs = align(stepsA.map(stepSignature), stepsB.map(stepSignature));
  const matchedA = new Set(pairs.map(pair => pair[0])), matchedB = new Set(pairs.map(pair => pair[1]));
  // The first place where the runs stop doing the same thing, or where a shared step failed in one run only.
  let divergence: { a: ReturnType<typeof stepLine> | null; b: ReturnType<typeof stepLine> | null; reason: string } | null = null;
  let previous: [number, number] = [-1, -1];
  for (const [i, j] of [...pairs, [stepsA.length, stepsB.length] as [number, number]]) {
    if (i > previous[0] + 1 || j > previous[1] + 1) {
      const onlyA = stepsA[previous[0] + 1], onlyB = stepsB[previous[1] + 1];
      divergence = { a: onlyA && i > previous[0] + 1 ? stepLine(onlyA) : null, b: onlyB && j > previous[1] + 1 ? stepLine(onlyB) : null, reason: 'The runs took different steps here.' };
      break;
    }
    if (i < stepsA.length && j < stepsB.length && Boolean(stepsA[i].error) !== Boolean(stepsB[j].error)) {
      divergence = { a: stepLine(stepsA[i]), b: stepLine(stepsB[j]), reason: `The same step ${stepsA[i].error ? 'failed in A' : 'failed in B'} only.` };
      break;
    }
    previous = [i, j];
  }
  const slower = pairs.map(([i, j]) => ({ a: stepsA[i], b: stepsB[j] }))
    .map(({ a: x, b: y }) => ({ stepA: x.index, stepB: y.index, tool: x.toolName, target: x.target?.name || x.intent || null, msA: x.durationMs, msB: y.durationMs, deltaMs: y.durationMs - x.durationMs }))
    .sort((x, y) => Math.abs(y.deltaMs) - Math.abs(x.deltaMs)).slice(0, 5);
  const totals = (run: typeof a) => ({
    durationMs: run.summary?.durationMs ?? null, steps: run.steps.length,
    actions: run.steps.filter(step => step.kind !== 'observation' && step.kind !== 'model' && step.kind !== 'code').length,
    modelCalls: run.steps.filter(step => step.kind === 'model').length,
    failedSteps: run.steps.filter(step => step.error).length,
    inputTokens: run.summary?.inputTokens ?? null, outputTokens: run.summary?.outputTokens ?? null, costUsd: run.summary?.costUsd ?? null,
    status: diagnoseSteps(run.steps).headline,
  });
  return {
    a: totals(a), b: totals(b),
    sharedSteps: pairs.length,
    onlyInA: stepsA.filter((_, i) => !matchedA.has(i)).slice(0, 20).map(stepLine),
    onlyInB: stepsB.filter((_, j) => !matchedB.has(j)).slice(0, 20).map(stepLine),
    firstDivergence: divergence,
    largestTimeChanges: slower,
    ...(a.steps.length > MAX_ALIGNED || b.steps.length > MAX_ALIGNED ? { note: `Only the first ${MAX_ALIGNED} steps of each run were compared.` } : {}),
  };
}
