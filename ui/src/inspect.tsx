import React, { useEffect, useState } from 'react';
import type { Step } from '../../src/schema.js';
import type { SessionProfile } from '../../src/trace/profile.js';
import type { TraceEvent, TraceMessage } from '../../src/trace/schema.js';

type ModelCall = NonNullable<Step['model']>;
const ms = (value: number | null | undefined) => value == null ? '—' : value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(value < 10000 ? 2 : 1)} s`;
const count = (value: number) => value >= 10000 ? `${(value / 1000).toFixed(1)}k` : value.toLocaleString('en-US');
const usd = (value: number) => value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
const fileUrl = (sessionId: string, file: string) => `/api/sessions/${encodeURIComponent(sessionId)}/${/^[a-f0-9]{16}\.(png|jpeg|webp)$|^\d{4,}\.(png|jpeg|webp)$/.test(file) ? 'images' : 'files'}/${encodeURIComponent(file)}`;

const FIDELITY: Record<ModelCall['fidelity'], [string, string]> = {
  exact: ['Exact input', 'Recorded at the model client: these are the messages that were sent for this request.'],
  reconstructed: ['Reconstructed', 'Rebuilt from what the framework kept after the run. The model may have been sent more or different context.'],
  unavailable: ['Input not recorded', 'The framework does not expose what was sent for this call. Only its result and usage are known.'],
};

function Part({ part, sessionId }: { part: TraceMessage['parts'][number]; sessionId: string }) {
  if (part.type === 'text') return <pre className="part-text">{part.text}</pre>;
  if (part.type === 'reasoning') return <div className="part-reasoning"><span className="part-label" title="Reasoning text the provider returned in its response. Hidden reasoning is never available.">Returned reasoning</span><pre className="part-text">{part.text}</pre></div>;
  if (part.type === 'image') return part.artifact ? <img className="part-image" src={fileUrl(sessionId, part.artifact)} alt="Image sent to the model" /> : <div className="part-note">{part.note || 'Image not stored'}</div>;
  if (part.type === 'tool-call') return <div className="part-tool"><span className="part-label">Tool call · {part.name}</span><pre className="part-text">{typeof part.args === 'string' ? part.args : JSON.stringify(part.args, null, 2)}</pre></div>;
  return <div className="part-tool"><span className="part-label">Tool result{part.name ? ` · ${part.name}` : ''}</span><pre className="part-text">{part.content}</pre></div>;
}

function Messages({ messages, sessionId }: { messages: TraceMessage[]; sessionId: string }) {
  return <>{messages.map((message, i) => <div key={i} className={`message role-${message.role}`}>
    <div className="message-role">{message.role}</div>
    {message.parts.map((part, j) => <Part key={j} part={part} sessionId={sessionId} />)}
  </div>)}</>;
}

// One model request: what was sent (with how faithfully imge knows it), what came back, and its usage.
export function ModelView({ model, sessionId }: { model: ModelCall; sessionId: string }) {
  const [label, explanation] = FIDELITY[model.fidelity];
  const usage = model.usage;
  return <div className="inspect-scroll">
    <div className={`fidelity fidelity-${model.fidelity}`}><strong>{label}</strong> {model.fidelityNote || explanation}</div>
    <dl className="facts">
      {model.model && <><dt>Model</dt><dd>{model.model}{model.provider ? ` · ${model.provider}` : ''}</dd></>}
      {usage && <><dt>Tokens</dt><dd>{count(usage.inputTokens || 0)} in · {count(usage.outputTokens || 0)} out{usage.cacheReadTokens ? ` · ${count(usage.cacheReadTokens)} cache read` : ''}{usage.reasoningTokens ? ` · ${count(usage.reasoningTokens)} reasoning` : ''} <span className={`source source-${usage.source}`} title={usage.source === 'measured' ? `Reported by ${usage.reportedBy || 'the provider'}` : 'Estimated by imge from characters'}>{usage.source}</span></dd></>}
      {model.cost && <><dt>Cost</dt><dd>{usd(model.cost.usd)} <span className="source">{model.cost.source}</span></dd></>}
      {model.request?.tools?.length ? <><dt>Tools offered</dt><dd>{model.request.tools.join(', ')}</dd></> : null}
    </dl>
    <h3 className="inspect-heading">Sent to the model{model.request?.priorMessages ? <span> · plus {model.request.priorMessages} earlier messages shown in previous calls</span> : null}</h3>
    {model.request?.messages.length ? <Messages messages={model.request.messages} sessionId={sessionId} /> : <div className="part-note">{model.fidelity === 'unavailable' ? 'Not recorded.' : 'No new messages.'}</div>}
    <h3 className="inspect-heading">Response</h3>
    {model.response?.messages.length ? <Messages messages={model.response.messages} sessionId={sessionId} /> : <div className="part-note">No response recorded.</div>}
  </div>;
}

export function CodeView({ step }: { step: Step }) {
  const output = step.resultText.replace(step.error || '\u0000', '').trim();
  return <div className="inspect-scroll">
    <h3 className="inspect-heading">Code</h3><pre className="code-block">{String(step.arguments.code || '')}</pre>
    <h3 className="inspect-heading">Output</h3>{output ? <pre className="code-block">{output}</pre> : <div className="part-note">No output.</div>}
    {step.error && <><h3 className="inspect-heading error-text">Error</h3><pre className="code-block error-block">{step.error}</pre></>}
  </div>;
}

// What imge knows about one browser action: the element, the page before and after, and where the time went.
export function ActionInspector({ step }: { step: Step }) {
  const timings = step.timings;
  const box = step.targetBox;
  const parts = timings ? [['Browser action', timings.actionMs], ['imge inspect', (timings as { inspectMs?: number | null }).inspectMs], ['imge capture', timings.captureMs]] as [string, number | null | undefined][] : [];
  const total = parts.reduce((sum, [, value]) => sum + (value || 0), 0);
  return <div className="inspect-scroll">
    <dl className="facts">
      <dt>Tool</dt><dd>{step.toolName}</dd>
      {step.intent && <><dt>Agent's intent</dt><dd>{step.intent}</dd></>}
      {step.target?.role && <><dt>Element</dt><dd>{step.target.role}{step.target.name ? ` “${step.target.name}”` : ''}</dd></>}
      {step.target?.ref && <><dt>Selector</dt><dd className="mono">{step.target.ref}</dd></>}
      {step.target?.matchCount != null && <><dt>Matches</dt><dd>{step.target.matchCount}{step.target.matchCount > 1 ? ' — ambiguous' : step.target.matchCount === 0 ? ' — not found' : ''}</dd></>}
      {box && <><dt>Box</dt><dd className="mono">{Math.round(box.x)}, {Math.round(box.y)} · {Math.round(box.width)}×{Math.round(box.height)} in {box.viewportWidth}×{box.viewportHeight}</dd></>}
      {step.urlBefore && <><dt>URL before</dt><dd className="mono">{step.urlBefore}</dd></>}
      {step.urlAfter && <><dt>URL after</dt><dd className="mono">{step.urlAfter}{step.urlBefore && step.urlAfter !== step.urlBefore ? <span className="source">changed</span> : null}</dd></>}
      <dt>Duration</dt><dd>{ms(step.durationMs)}</dd>
    </dl>
    {total > 0 && <><h3 className="inspect-heading">Where the time went</h3>
      <div className="bar">{parts.map(([name, value]) => value ? <span key={name} className={`bar-${name.split(' ')[1] || 'action'}`} style={{ width: `${value / total * 100}%` }} title={`${name}: ${ms(value)}`} /> : null)}</div>
      <ul className="legend">{parts.map(([name, value]) => <li key={name}><span className={`swatch bar-${name.split(' ')[1] || 'action'}`} />{name} {ms(value)}</li>)}</ul></>}
    {Object.keys(step.arguments).length > 0 && <><h3 className="inspect-heading">Arguments</h3><pre className="code-block">{JSON.stringify(step.arguments, null, 2)}</pre></>}
  </div>;
}

// The session as a whole: where the time went, which tools were slow, tokens and cost with their sources, and recordings.
export function ProfilePanel({ sessionId, onStep }: { sessionId: string; onStep: (agentStep: number) => void }) {
  const [profile, setProfile] = useState<SessionProfile | null>(null);
  const [recordings, setRecordings] = useState<Extract<TraceEvent, { type: 'recording' }>[]>([]);
  useEffect(() => {
    let active = true;
    const base = `/api/sessions/${encodeURIComponent(sessionId)}`;
    fetch(`${base}/profile`).then(r => r.json()).then(value => { if (active && value && !value.error) setProfile(value); }).catch(() => {});
    fetch(`${base}/trace`).then(r => r.json()).then((trace: { events?: TraceEvent[] }) => { if (active) setRecordings((trace.events || []).filter((event): event is Extract<TraceEvent, { type: 'recording' }> => event.type === 'recording')); }).catch(() => {});
    return () => { active = false; };
  }, [sessionId]);
  if (!profile) return <div className="empty-panel">Loading profile…</div>;
  const { time, tokens, cost } = profile;
  const split: [string, number][] = [['model', time.modelMs], ['browser', time.browserMs], ['code', time.codeMs], ['imge', time.imgeMs], ['untracked', time.untrackedMs]];
  const wall = Math.max(1, profile.wallMs);
  return <div className="profile">
    <section className="profile-card"><h2>Time <span>{ms(profile.wallMs)} wall clock</span></h2>
      <div className="bar">{split.map(([name, value]) => value > 0 ? <span key={name} className={`bar-${name}`} style={{ width: `${value / wall * 100}%` }} title={`${name}: ${ms(value)}`} /> : null)}</div>
      <ul className="legend">{split.map(([name, value]) => <li key={name}><span className={`swatch bar-${name}`} />{name} {ms(value)}</li>)}</ul>
      <p className="hint">Untracked is time between recorded events: the agent's own code, waiting, or work imge cannot see.</p>
    </section>
    <section className="profile-card"><h2>Tokens</h2>
      {tokens.measuredCalls + tokens.estimatedCalls > 0 || tokens.runTotalsOnly ? <>
        <dl className="facts"><dt>Input</dt><dd>{count(tokens.input)}</dd><dt>Output</dt><dd>{count(tokens.output)}</dd>
          {tokens.cacheRead > 0 && <><dt>Cache read</dt><dd>{count(tokens.cacheRead)}</dd></>}{tokens.reasoning > 0 && <><dt>Reasoning</dt><dd>{count(tokens.reasoning)}</dd></>}
          <dt>Source</dt><dd>{tokens.runTotalsOnly ? `run totals reported by ${tokens.runTotalsOnly.reportedBy || 'the framework'} (${tokens.runTotalsOnly.source})` : `${tokens.measuredCalls} measured · ${tokens.estimatedCalls} estimated${tokens.callsWithoutUsage ? ` · ${tokens.callsWithoutUsage} without usage` : ''}`}</dd></dl>
        {tokens.byModel.length > 0 && <table className="table"><thead><tr><th>Model</th><th>Calls</th><th>Input</th><th>Output</th><th>Source</th></tr></thead><tbody>{tokens.byModel.map(row => <tr key={row.model}><td>{row.model}</td><td>{row.calls}</td><td>{count(row.input)}</td><td>{count(row.output)}</td><td>{row.source}</td></tr>)}</tbody></table>}
      </> : <p className="hint">No model usage was recorded for this session. Record the model with the imge SDK to see it.</p>}
      <p className="hint">Browser tools returned about {count(tokens.deliveredToAgentEstimate)} tokens of text to the agent (estimated from characters).</p>
    </section>
    <section className="profile-card"><h2>Cost</h2>
      {cost.usd != null ? <p className="big">{usd(cost.usd)} <span className="source">{cost.sources.join(', ')}</span></p> : <p className="hint">No cost: imge reports cost only when the provider or framework reports it, or from your own prices in ~/.imge/prices.json.</p>}
      {cost.uncostedCalls > 0 && <p className="hint">{cost.uncostedCalls} calls have no price and are not included.</p>}
    </section>
    {profile.tools.length > 0 && <section className="profile-card wide"><h2>Tools</h2>
      <table className="table"><thead><tr><th>Name</th><th>Kind</th><th>Calls</th><th>Failed</th><th>p50</th><th>p95</th><th>Max</th><th>Total</th></tr></thead>
        <tbody>{profile.tools.map(tool => <tr key={`${tool.category}:${tool.name}`}><td>{tool.name}</td><td>{tool.category}</td><td>{tool.count}</td><td className={tool.failures ? 'error-text' : ''}>{tool.failures}</td><td>{ms(tool.p50Ms)}</td><td>{ms(tool.p95Ms)}</td><td>{ms(tool.maxMs)}</td><td>{ms(tool.totalMs)}</td></tr>)}</tbody></table>
    </section>}
    {profile.slowest.length > 0 && <section className="profile-card wide"><h2>Slowest</h2>
      <ol className="slowest">{profile.slowest.map(item => <li key={item.seq}>{item.step != null ? <button type="button" onClick={() => onStep(item.step!)}>Step {item.step}</button> : <span className="hint">—</span>}<span>{item.name}</span><span className="hint">{item.type}</span><span className="mono">{ms(item.durationMs)}</span></li>)}</ol>
    </section>}
    {recordings.length > 0 && <section className="profile-card wide"><h2>Recordings</h2>
      {recordings.map(recording => <figure key={recording.seq} className="recording">
        {recording.data.artifact ? <video controls preload="metadata" src={fileUrl(sessionId, recording.data.artifact)} /> : null}
        <figcaption>{recording.data.provider || 'recording'} · {recording.data.format}{recording.data.durationMs ? ` · ${ms(recording.data.durationMs)}` : ''}{recording.data.pageId ? ` · page ${recording.data.pageId}` : ''}{recording.data.note ? ` — ${recording.data.note}` : ''}</figcaption>
      </figure>)}
    </section>}
  </div>;
}
