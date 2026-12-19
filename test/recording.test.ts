import { test, expect } from 'bun:test';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { extractAgentView, mergeSnapshotState, snapshotFileLink, targetFromSnapshot } from '../src/snapshot.js';
import { historyWarnings, intentMismatch, sessionToTest } from '../src/insights.js';
import type { Step } from '../src/schema.js';
import { applyPatch, linePatch } from '../src/storage.js';
import { isSensitiveField, sanitizeArguments } from '../src/security.js';

function integration(mode: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('node', [resolve('test/integration.mjs'), mode], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => output += chunk);
    child.stderr.on('data', chunk => output += chunk);
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolvePromise() : reject(new Error(output || `Integration process exited ${code}`)));
  });
}

test('real Playwright MCP behavior and refs match with and without the proxy', async () => { await integration('pass'); }, 30000);
test('real type and fill-form calls mask values and screenshot fields', async () => { await integration('privacy'); }, 30000);
test('replay UI opens with a session and stops with MCP while keeping recordings', async () => { await integration('player'); }, 30000);
test('observations, page events, warnings, summary and exports are recorded', async () => { await integration('insights'); }, 60000);
test('the debug MCP server diagnoses, shows and compares real recorded runs', async () => { await integration('debug'); }, 90000);
test('warning and snapshot merge logic', () => {
  const first = '- button "Add to cart" [ref=e2]\n- button "Add to cart" [ref=e3]\n- button [ref=e4]';
  expect(targetFromSnapshot({ref:'e2'}, first).warnings).toContain('same-name');
  expect(targetFromSnapshot({ref:'e4'}, first).warnings).toContain('unnamed');
  const merged = mergeSnapshotState(first, '- <changed> button "Add to cart" [active] [ref=e2]\n- ref=e3 [unchanged]\n- ref=e4 [unchanged]');
  expect(targetFromSnapshot({ref:'e2'}, merged).target?.name).toBe('Add to cart');
  expect(targetFromSnapshot({ref:'e3'}, merged).target?.name).toBe('Add to cart');
});
test('sensitive field detection and argument masking', () => {
  expect(isSensitiveField({type:'password'})).toBe(true);
  expect(isSensitiveField({autocomplete:'cc-exp-year'})).toBe(true);
  expect(isSensitiveField({name:'cardCvc'})).toBe(true);
  const masked = sanitizeArguments('browser_type', {ref:'e9', text:'topsecret'}, new Set(['e9']));
  expect(masked.arguments.text).toBe('••••');
  expect(masked.secrets).toContain('topsecret');
});

test('snapshot sent as a file link is not treated as seen', () => {
  const linked = '### Page\n- Page URL: about:blank\n### Snapshot r2\n- [Snapshot](.playwright-mcp\\page-1.yml)\n### Events\n- none';
  expect(extractAgentView(linked)).toBe('');
  expect(snapshotFileLink(linked)).toBe('.playwright-mcp\\page-1.yml');
  const inline = '### Snapshot r3\n```yaml\n- button "Save" [ref=f1e2]\n```';
  expect(extractAgentView(inline)).toBe('- button "Save" [ref=f1e2]');
  expect(snapshotFileLink(inline)).toBeNull();
});
test('intent mismatch only fires when no meaningful word is shared', () => {
  expect(intentMismatch('Add to cart button', 'Add to cart')).toBe(false);
  expect(intentMismatch('Submit order button', 'Cancel')).toBe(true);
  expect(intentMismatch('button', 'Cancel')).toBe(false);
  expect(intentMismatch('Search field', 'Search products')).toBe(false);
  expect(intentMismatch(null, 'Cancel')).toBe(false);
});
const step = (index: number, extra: Partial<Step> = {}): Step => ({ index, toolName: 'browser_click', kind: 'action', arguments: { target: 'e2' }, resultText: '', agentView: '', error: null, failureReason: null,
  startedAt: '', endedAt: '', durationMs: 0, screenshot: null, target: null, clickPoint: null, warnings: [], agent: null, task: null, firstUrl: null, trackingHits: [], ...extra });
test('repeated calls and repeated failures are flagged', () => {
  expect(historyWarnings([step(1)], step(2))).toEqual([]);
  expect(historyWarnings([step(1), step(2)], step(3))).toContain('repeated');
  expect(historyWarnings([step(1), step(2, { kind: 'observation', toolName: 'browser_snapshot', arguments: {} })], step(3))).toEqual([]);
  expect(historyWarnings([step(1, { error: 'x', failureReason: 'Ref e9 not found' })], step(2, { error: 'x', failureReason: 'Ref e9 not found' }))).toContain('repeated-error');
});
test('session becomes a Playwright test from reported code', () => {
  const code = (line: string) => `### Ran Playwright code\n\`\`\`js\n${line}\n\`\`\``;
  const spec = sessionToTest([
    step(1, { toolName: 'browser_navigate', resultText: code("await page.goto('https://example.com');") }),
    step(2, { kind: 'observation', toolName: 'browser_snapshot', resultText: code('ignored();') }),
    step(3, { resultText: code("await page.getByRole('textbox').fill('••••');"), intent: 'Password' }),
    step(4, { error: 'failed', resultText: code('failed();') }),
  ], 'Log in');
  expect(spec).toContain("test(\"Log in\"");
  expect(spec).toContain("await page.goto('https://example.com');");
  expect(spec).toContain('// Step 3: browser_click (Password)');
  expect(spec).toContain('replace them before running');
  expect(spec).not.toContain('ignored()');
  expect(spec).not.toContain('failed()');
});

test('line patches rebuild the snapshot exactly', () => {
  const cases = [['a\nb\nc', 'a\nB\nc'], ['a\nb', 'a\nb\nc'], ['a\nb\nc', 'c'], ['', 'x'], ['x\nx\nx', 'x\nx'], ['same', 'same']];
  for (const [base, next] of cases) expect(applyPatch(base, linePatch(base, next, 1))).toBe(next);
  expect(linePatch('h\n- a\n- b\nf', 'h\n- a\n- B\nf', 3)).toEqual({ from: 3, keepStart: 2, keepEnd: 1, insert: ['- B'] });
});
