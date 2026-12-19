import type { Step, Warning } from './schema.js';

// Words that describe an element's kind rather than which element it is.
const GENERIC = new Set(['the', 'a', 'an', 'to', 'of', 'on', 'in', 'for', 'and', 'or', 'with', 'my', 'this', 'that',
  'button', 'btn', 'link', 'field', 'input', 'textbox', 'text', 'box', 'checkbox', 'radio', 'tab', 'menu', 'item', 'icon',
  'element', 'label', 'area', 'page', 'form', 'dropdown', 'select', 'option', 'combobox', 'heading', 'image', 'img', 'row', 'cell']);

function words(value: string): string[] {
  return value.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .split(/[^\p{L}\p{N}]+/u).filter(word => word.length >= 2 && !GENERIC.has(word));
}

// True when the agent's description of the element shares no meaningful word with the element it hit.
// It is a hint, not a verdict: "login" and "Sign in" mean the same thing and still differ here.
export function intentMismatch(intent: string | null | undefined, targetName: string | null | undefined): boolean {
  if (!intent || !targetName) return false;
  const described = words(intent), actual = words(targetName);
  if (!described.length || !actual.length) return false;
  return !described.some(word => actual.some(other => other === word || (word.length >= 4 && other.length >= 4 && (other.startsWith(word) || word.startsWith(other)))));
}

const signature = (step: Pick<Step, 'toolName' | 'arguments'>) => `${step.toolName}:${JSON.stringify(step.arguments)}`;

// Warnings that need the steps before this one: the same action three times in a row, or the same failure twice.
export function historyWarnings(previous: Step[], step: Step): Warning[] {
  const warnings: Warning[] = [];
  const actions = previous.filter(item => item.kind !== 'observation');
  if (step.kind !== 'observation') {
    const lastTwo = actions.slice(-2);
    if (lastTwo.length === 2 && lastTwo.every(item => signature(item) === signature(step))) warnings.push('repeated');
  }
  const lastError = [...previous].reverse().find(item => item.error);
  if (step.failureReason && lastError?.failureReason === step.failureReason) warnings.push('repeated-error');
  return warnings;
}

export const estimateTokens = (chars: number) => Math.ceil(chars / 4);

const CODE_BLOCK = /### Ran Playwright code\s*\n```(?:js|javascript|ts|typescript)?\s*\n([\s\S]*?)\n```/;

// Turns the Playwright code that Playwright MCP reported for each successful action into one test.
export function sessionToTest(steps: Step[], title: string): string {
  const body: string[] = [];
  let masked = false;
  for (const step of steps) {
    if (step.error || step.kind === 'observation') continue;
    const code = CODE_BLOCK.exec(step.resultText)?.[1];
    if (!code) continue;
    const lines = code.split('\n').filter(line => !/^\s*\/\/ Screenshot|page\.screenshot\(/.test(line));
    if (!lines.some(line => line.trim())) continue;
    if (lines.some(line => line.includes('••••'))) masked = true;
    body.push(`  // Step ${step.index}: ${step.toolName}${step.intent ? ` (${step.intent})` : ''}`);
    for (const line of lines) body.push(`  ${line}`);
  }
  const header = ["import { test, expect } from '@playwright/test';", ''];
  if (masked) header.push('// Values masked as •••• were secrets during recording: replace them before running.', '');
  if (!body.length) body.push('  // No Playwright code was reported for this session.');
  return [...header, `test(${JSON.stringify(title || 'Recorded agent session')}, async ({ page }) => {`, ...body, '});', ''].join('\n');
}
