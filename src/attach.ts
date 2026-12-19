import { PLAYER_URL, PRODUCT_NAME } from './config.js';
import { createProvider, PROVIDERS, recordProviderSession } from './providers/session.js';
import { OtlpReceiver } from './providers/otlp.js';
import { createTrace } from './sdk/trace.js';

const ATTACH_USAGE = `Usage: ${PRODUCT_NAME} attach <${Object.keys(PROVIDERS).join('|')}> <session-id> [--follow] [--no-cdp] [--no-recordings] [--task "..."]

Records an existing cloud browser session into a local imge trace: metadata and metrics, provider logs or
telemetry, console and network errors over CDP, and recordings. imge never ends the session.
API keys come from BROWSERBASE_API_KEY, KERNEL_API_KEY or BROWSER_USE_API_KEY.
--follow keeps recording until the session ends or you press Ctrl+C.`;

export async function attach(args: string[]) {
  const [providerName, sessionId] = args.filter(arg => !arg.startsWith('--') && args[args.indexOf(arg) - 1] !== '--task');
  if (!providerName || !sessionId || args.includes('--help')) { console.log(ATTACH_USAGE); if (!args.includes('--help')) process.exitCode = 1; return; }
  const provider = createProvider(providerName);
  const taskIndex = args.indexOf('--task');
  const trace = await createTrace({ task: taskIndex >= 0 ? args[taskIndex + 1] : `${providerName} session ${sessionId}`, provider: { name: providerName, sessionId },
    source: { kind: 'provider', name: providerName, version: null } });
  const stop = new AbortController();
  const interrupt = () => { console.error('Stopping: finishing the import (the cloud session keeps running)…'); stop.abort(); };
  process.once('SIGINT', interrupt);
  console.error(`Recording ${providerName} session ${sessionId} into ${trace.sessionId}`);
  try {
    const result = await recordProviderSession(trace, provider, sessionId, { follow: args.includes('--follow'), cdp: !args.includes('--no-cdp'), recordings: !args.includes('--no-recordings'),
      signal: stop.signal, log: message => console.error(message) });
    await trace.end({ status: 'completed' });
    console.error(`${result.events} events, ${result.recordings} recordings${result.skipped.length ? `; skipped: ${result.skipped.join('; ')}` : ''}`);
    console.log(`${PLAYER_URL}/?s=${encodeURIComponent(trace.sessionId)}  (run \`${PRODUCT_NAME}\` to open the replay)`);
  } catch (error) {
    await trace.end({ status: 'failed', error: (error as Error).message });
    throw error;
  } finally { process.off('SIGINT', interrupt); }
}

export async function otlp(args: string[]) {
  const portIndex = args.indexOf('--port');
  const receiver = new OtlpReceiver();
  const port = await receiver.listen(portIndex >= 0 ? Number(args[portIndex + 1]) : 4318);
  console.error(`OTLP/HTTP (JSON) receiver on http://127.0.0.1:${port}/v1/logs and /v1/traces. Ctrl+C to stop.`);
  await new Promise<void>(resolve => process.once('SIGINT', () => resolve()));
  await receiver.close();
  console.error(`${receiver.received} records (${receiver.duplicates} duplicates dropped) in sessions: ${(await receiver.sessions()).join(', ') || 'none'}`);
}
