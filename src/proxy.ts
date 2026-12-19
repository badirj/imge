import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { BrowserBridge } from './browser.js';
import { startPlayer } from './player.js';
import { ENV_PREFIX, PLAYER_URL, PRODUCT_NAME, VERSION } from './config.js';
import { newSessionId, saveStep } from './storage.js';
import { extractAgentView, mergeSnapshotState, snapshotFileLink, targetFromSnapshot } from './snapshot.js';
import { isSensitiveField, redactText, sanitizeArguments } from './security.js';
import { historyWarnings, intentMismatch } from './insights.js';
import type { SnapshotDelivery, Step, TargetInfo, Warning } from './schema.js';

const require = createRequire(import.meta.url);
const playwrightCli = join(dirname(require.resolve('@playwright/mcp/package.json')), 'cli.js');
const OBSERVATION_TOOLS = new Set(['browser_snapshot','browser_find','browser_take_screenshot','browser_console_messages','browser_network_requests','browser_network_request','browser_close','browser_install']);
// Calls that manage the browser rather than use the page; they are passed through without a step.
const UNRECORDED_TOOLS = new Set(['browser_close', 'browser_install']);
// Observations whose moment is worth a screenshot: the agent is looking at the page itself.
const VISUAL_OBSERVATIONS = new Set(['browser_snapshot', 'browser_take_screenshot']);
const MAX_SNAPSHOT_FILE = 4 * 1024 * 1024;
export const isActionTool = (name: string) => name.startsWith('browser_') && !OBSERVATION_TOOLS.has(name);

type ContentItem = { type?: string; text?: string; data?: string; mimeType?: string };
const contentItems = (result: unknown): ContentItem[] =>
  result && typeof result === 'object' && 'content' in result && Array.isArray(result.content) ? result.content as ContentItem[] : [];
const responseText = (result: unknown) => contentItems(result).filter(item => item.type === 'text').map(item => item.text || '').join('\n');
function shortFailure(text: string): string {
  const message = /"message"\s*:\s*"([^"\n]+)/.exec(text)?.[1];
  if (message) return message.slice(0, 180);
  return (text.split('\n').map(line => line.trim()).find(line => line && !line.startsWith('#') && /error|failed|timeout|not found|invalid/i.test(line)) || 'Action failed').slice(0, 180);
}
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp' };

export async function serveProxy(extraArgs: string[] = []) {
  const bridge = await BrowserBridge.start();
  let stopPlayer: (() => Promise<void>) | null = null;
  // Playwright MCP writes snapshot files relative to its working directory; it is ours.
  const upstreamCwd = process.cwd();
  const upstream = new Client({ name: PRODUCT_NAME, version: VERSION });
  const upstreamTransport = new StdioClientTransport({ command: process.execPath, args: [playwrightCli, `--cdp-endpoint=${bridge.endpoint}`, ...extraArgs], cwd: upstreamCwd, stderr: 'inherit' });
  try { await upstream.connect(upstreamTransport); }
  catch (error) { await bridge.close(); throw error; }
  const downstream = new Server({ name: PRODUCT_NAME, version: VERSION }, {
    capabilities: { tools: { listChanged: true } },
    instructions: `imge records browser sessions locally. The replay interface starts automatically after the first browser action at ${PLAYER_URL}. Show the user this Markdown link in your final response: [Open the imge session replay](${PLAYER_URL}).`,
  });
  const sessionId = newSessionId();
  const history: Step[] = [];
  const knownSecrets = new Set<string>();
  let index = 0, lastSnapshot = '', firstUrl: string | null = null, playerStarted = false, closing: Promise<void> | null = null;
  let pending: Promise<unknown> = Promise.resolve();

  async function readSnapshotFile(link: string): Promise<string | null> {
    try {
      const file = isAbsolute(link) ? link : resolve(upstreamCwd, link);
      const contents = await readFile(file, 'utf8');
      return contents.length > MAX_SNAPSHOT_FILE ? `${contents.slice(0, MAX_SNAPSHOT_FILE)}\n… (truncated by ${PRODUCT_NAME})` : contents;
    } catch { return null; }
  }

  downstream.setRequestHandler(ListToolsRequestSchema, async () => upstream.listTools());
  downstream.setRequestHandler(CallToolRequestSchema, async request => {
    const operation = pending.then(async () => {
      const { name, arguments: rawArguments } = request.params;
      const args = (rawArguments || {}) as Record<string, unknown>;
      if (UNRECORDED_TOOLS.has(name)) return upstream.callTool(request.params);
      try { await bridge.ensure(); }
      catch (error) { return { content: [{ type: 'text', text: `### Error\n${PRODUCT_NAME} could not start Chrome: ${errorMessage(error)}` }], isError: true }; }

      const kind: Step['kind'] = isActionTool(name) ? 'action' : 'observation';
      const started = Date.now(), startedAt = new Date(started).toISOString();
      const rawTarget = typeof (args.ref || args.target) === 'string' ? String(args.ref || args.target) : '';
      const intent = typeof args.element === 'string' ? args.element : null;
      const parsed = targetFromSnapshot(args, lastSnapshot);
      let target: TargetInfo | null = parsed.target;
      const warnings = [...parsed.warnings] as Warning[];
      let clickPoint = null as Step['clickPoint'];
      let targetBox = null as Step['targetBox'];
      const sensitiveTargets = new Set<string>();
      const urlBefore = bridge.page()?.url() || null;
      if (rawTarget && kind === 'action') {
        const inspected = await bridge.inspectTarget(rawTarget, target, parsed.occurrence);
        target = inspected.target;
        targetBox = inspected.targetBox;
        if (inspected.sensitive || isSensitiveField({ name: target?.name })) sensitiveTargets.add(rawTarget);
        if (name === 'browser_click') clickPoint = inspected.clickPoint;
        if (target?.name === '' && !warnings.includes('unnamed')) warnings.push('unnamed');
      }
      if (name === 'browser_fill_form' && Array.isArray(args.fields)) {
        for (const field of args.fields as Record<string, unknown>[]) {
          const ref = String(field.target || field.ref || '');
          if (!ref) continue;
          const found = targetFromSnapshot({ ref }, lastSnapshot);
          const inspected = await bridge.inspectTarget(ref, found.target, found.occurrence);
          if (inspected.sensitive || isSensitiveField({ name: String(field.name || '') })) sensitiveTargets.add(ref);
          if (!target) { target = inspected.target; targetBox = inspected.targetBox; }
          for (const warning of found.warnings) if (!warnings.includes(warning)) warnings.push(warning);
        }
      }
      if (kind === 'action' && intentMismatch(intent, target?.name)) warnings.push('intent-mismatch');
      const sanitized = sanitizeArguments(name, args, sensitiveTargets);

      let result: Awaited<ReturnType<typeof upstream.callTool>> | null = null;
      let thrown: unknown = null;
      const actionStarted = Date.now();
      try { result = await upstream.callTool(request.params); }
      catch (error) { thrown = error; }
      const actionEnded = Date.now();

      const captured = kind === 'action' || VISUAL_OBSERVATIONS.has(name) ? await bridge.capture() : { png: null, secrets: [], width: 0, height: 0 };
      const captureEnded = Date.now();
      if (clickPoint) { clickPoint.width = captured.width; clickPoint.height = captured.height; }
      for (const secret of [...sanitized.secrets, ...captured.secrets]) if (secret) knownSecrets.add(secret);
      const secrets = [...knownSecrets];
      const ended = Date.now();

      const rawText = result ? responseText(result) : String(thrown);
      const storedText = redactText(rawText, secrets);
      const inlineView = result ? extractAgentView(rawText) : '';
      const link = result ? snapshotFileLink(rawText) : null;
      const fileSnapshot = link ? await readSnapshotFile(link) : null;
      if (inlineView) lastSnapshot = mergeSnapshotState(lastSnapshot, inlineView);
      else if (fileSnapshot) lastSnapshot = fileSnapshot;
      const snapshotDelivery: SnapshotDelivery = inlineView ? 'inline' : link ? 'file' : 'none';

      // Keep the image the agent actually received unless the page holds a secret it could show.
      const agentImage = contentItems(result).find(item => item.type === 'image' && item.data && item.mimeType && IMAGE_EXT[item.mimeType]);
      const useAgentImage = Boolean(agentImage && !captured.secrets.length);
      const image = useAgentImage ? Buffer.from(agentImage!.data!, 'base64') : captured.png;
      const extension = useAgentImage ? IMAGE_EXT[agentImage!.mimeType!] : 'png';

      const error = result?.isError || thrown ? storedText : null;
      if (name === 'browser_navigate' && typeof args.url === 'string' && !firstUrl) firstUrl = args.url;
      const step: Step = {
        index: ++index, toolName: name, kind, arguments: sanitized.arguments, resultText: storedText,
        agentView: redactText(inlineView, secrets),
        pageSnapshot: fileSnapshot === null ? null : redactText(fileSnapshot, secrets),
        snapshotDelivery, intent,
        responseChars: rawText.length,
        responseImages: contentItems(result).filter(item => item.type === 'image').length,
        events: bridge.events.drain().map(event => ({ ...event, text: redactText(event.text, secrets), url: event.url && redactText(event.url, secrets) })),
        error, failureReason: error ? shortFailure(error) : null,
        startedAt, endedAt: new Date(ended).toISOString(), durationMs: ended - started,
        screenshot: image ? `${String(index).padStart(4,'0')}.${extension}` : null,
        screenshotSource: image ? (useAgentImage ? 'agent' : 'recorder') : undefined,
        target, clickPoint, targetBox, warnings,
        urlBefore: urlBefore && redactText(urlBefore, secrets), urlAfter: (u => u && redactText(u, secrets))(bridge.page()?.url() || null),
        // Inspection runs before the call, capture after it; the rest of the step is the browser call itself.
        timings: { inspectMs: actionStarted - started, actionMs: actionEnded - actionStarted, captureMs: captureEnded - actionEnded },
        agent: downstream.getClientVersion()?.name || null, task: process.env[`${ENV_PREFIX}_TASK`] || null,
        firstUrl, trackingHits: [],
      };
      for (const warning of historyWarnings(history, step)) if (!step.warnings.includes(warning)) step.warnings.push(warning);
      history.push(step);
      if (history.length > 20) history.shift();
      try { await saveStep(sessionId, step, image); }
      catch (error) { console.error(`${PRODUCT_NAME}: could not save step: ${errorMessage(error)}`); }
      if (!playerStarted) {
        playerStarted = true;
        try { stopPlayer = await startPlayer({ quiet: true }); }
        catch (error) { console.error(`${PRODUCT_NAME}: replay UI failed to start: ${errorMessage(error)}`); }
      }
      if (thrown) throw thrown;
      return result!;
    });
    pending = operation.catch(() => undefined);
    return operation;
  });
  const close = () => closing ||= (async () => { await pending.catch(() => {}); await stopPlayer?.().catch(() => {}); await upstream.close().catch(() => {}); await bridge.close(); })();
  process.once('SIGINT', () => { void close().then(() => process.exit(0)); });
  process.once('SIGTERM', () => { void close().then(() => process.exit(0)); });
  await downstream.connect(new StdioServerTransport());
  process.stdin.once('end', () => { void close(); });
}
