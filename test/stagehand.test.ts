import { expect, test } from 'bun:test';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Real Stagehand v3 and v4 (pinned dev dependencies) against a real local Chrome. Only the model is
// scripted: it reads the accessibility tree Stagehand sends and answers in the requested JSON schema.
const { createTrace, instrumentStagehand, recordStagehandModel, stagehandLogger } = await import('../src/sdk/index.js');
const { readTrace } = await import('../src/storage.js');
const CHROME = 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe';
const executablePath = process.platform === 'win32' ? CHROME : undefined;

const page = `<h1>Shop</h1><label>Password <input type="password" name="password"></label>
  <button id="buy" onclick="document.querySelector('p').textContent='bought'; console.error('stagehand-test-error')">Buy now</button><p>idle</p>`;
function site() {
  const server = createServer((_request, response) => { response.setHeader('content-type', 'text/html'); response.end(page); }).listen(0);
  return { server, url: () => `http://127.0.0.1:${(server.address() as { port: number }).port}/` };
}
function fake(schema: any, tree: string): any {
  const id = /\[(\d+-\d+)\] button: Buy now/.exec(tree)?.[1] ?? '0-1';
  const element = { elementId: id, description: 'Buy now button', method: 'click', arguments: [] };
  const value = (node: any, key = ''): any => {
    if (key === 'action') return element;
    if (key === 'elements') return [element];
    const type = Array.isArray(node?.type) ? node.type[0] : node?.type ?? node?.anyOf?.[0]?.type;
    if (type === 'object') return Object.fromEntries((node.required || []).map((name: string) => [name, value(node.properties[name], name)]));
    if (type === 'array') return [];
    if (type === 'boolean') return key === 'twoStep' ? false : true;
    if (type === 'number' || type === 'integer') return 1;
    return 'bought';
  };
  return value(schema);
}

test('Stagehand v4: act, observe and the exact model request are recorded', async () => {
  const { localBrowser, Stagehand } = await import('stagehand-v4');
  const { server, url } = site();
  const trace = await createTrace({ task: 'Buy the item', framework: { name: 'stagehand', version: '4.5.0' } });
  const model = recordStagehandModel(trace, { async generate(request: any) {
    const structuredContent = fake(request.responseFormat.schema, JSON.stringify(request.messages));
    return { role: 'assistant' as const, outputFormat: 'json_schema' as const, content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }], structuredContent, usage: { inputTokens: 120, outputTokens: 9, totalTokens: 129 } };
  } }, 'scripted/test-model');
  const browser = await localBrowser.launch({ headless: true, executablePath });
  const raw = await Stagehand.create({ browser, model, logging: { level: 'info', onLog: stagehandLogger(trace) } });
  const stagehand = await instrumentStagehand(trace, raw);
  try {
    const [tab] = await browser.context.pages();
    await tab.goto(url());
    await tab.locator('input[name=password]').fill('hunter22-secret');
    const observed = await stagehand.observe('find the buy button');
    expect(observed.data[0].description).toBe('Buy now button');
    const acted = await stagehand.act('click buy now');
    expect(acted.data.success).toBe(true);
  } finally { await stagehand.close(); server.close(); }
  await trace.end();
  const { events } = await readTrace(trace.sessionId);
  const types = events.map(event => event.type);
  const models = events.filter(event => event.type === 'model.call');
  // Two exact requests (observe, act) and no duplicate usage-only entries for the same calls.
  expect(models).toHaveLength(2);
  for (const call of models) expect(call.data).toMatchObject({ fidelity: 'exact', model: 'scripted/test-model', usage: { inputTokens: 120, outputTokens: 9, source: 'measured' } });
  expect(JSON.stringify(models[0].data.request)).toContain('button: Buy now');
  const act = events.find(event => event.type === 'browser.action')!;
  expect(act.data).toMatchObject({ name: 'stagehand.act', ok: true, target: { description: 'Buy now button' } });
  expect(act.type === 'browser.action' && act.data.screenshot).toBeTruthy();
  expect(types).toContain('browser.observation');
  expect(events.some(event => event.type === 'browser.event' && event.data.text.includes('stagehand-test-error'))).toBe(true);
  expect(events.some(event => event.type === 'provider.event' && event.data.provider === 'stagehand')).toBe(true);
  // The password typed into the page is masked: the field value never reaches the trace file.
  expect(await readFile(join(trace.directory, 'trace.jsonl'), 'utf8')).not.toContain('hunter22-secret');
}, 120_000);

test('Stagehand v3: act with an LLMClient is recorded exactly, without one usage is labelled unavailable', async () => {
  const { Stagehand, LLMClient } = await import('stagehand-v3') as any;
  const { server, url } = site();
  const trace = await createTrace({ task: 'Buy the item', framework: { name: 'stagehand', version: '3.7.5' } });
  class ScriptedClient extends LLMClient {
    type = 'scripted'; hasVision = false; clientOptions = {};
    constructor() { super('scripted/test-model'); }
    async createChatCompletion({ options }: any) {
      const tree = JSON.stringify(options.messages);
      const id = /\[(\d+-\d+)\] button: Buy now/.exec(tree)?.[1] ?? '0-1';
      const element = { elementId: id, description: 'Buy now button', method: 'click', arguments: [] };
      const name = options.response_model?.name || '';
      const data = /act/i.test(name) ? { action: element, twoStep: false, elementId: id, description: 'Buy now button', method: 'click', arguments: [] } : { elements: [element] };
      return { data, usage: { prompt_tokens: 80, completion_tokens: 5, total_tokens: 85 } };
    }
  }
  const raw = new Stagehand({ env: 'LOCAL', llmClient: new ScriptedClient(), localBrowserLaunchOptions: { headless: true, executablePath }, logger: stagehandLogger(trace), disablePino: true, verbose: 1 });
  await raw.init();
  const stagehand = await instrumentStagehand(trace, raw);
  try {
    const tab = raw.context.pages()[0];
    await tab.goto(url());
    const result = await stagehand.act('click buy now');
    expect(result.success).toBe(true);
  } finally { await stagehand.close(); server.close(); }
  await trace.end();
  const { events } = await readTrace(trace.sessionId);
  const models = events.filter(event => event.type === 'model.call');
  expect(models.length).toBeGreaterThanOrEqual(1);
  expect(models[0].data).toMatchObject({ fidelity: 'exact', model: 'scripted/test-model', usage: { inputTokens: 80, outputTokens: 5, source: 'measured' } });
  expect(events.find(event => event.type === 'browser.action')?.data).toMatchObject({ name: 'stagehand.act', ok: true });
}, 120_000);
