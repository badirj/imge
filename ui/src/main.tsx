import React, { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import * as ToggleGroup from './components/ui/toggle-group.js';
import * as Tooltip from './components/ui/tooltip.js';
import { Button } from './components/ui/button.js';
import { AlertCircle, ChartNoAxesGantt, ChevronLeft, ChevronRight, CircleAlert, Download, FileCode, Moon, Pause, Play, Sun, Terminal } from 'lucide-react';
import { ActionInspector, CodeView, ModelView, ProfilePanel } from './inspect.js';
import type { SessionSummary, Step, StepEvent, Warning } from '../../src/schema.js';
import './style.css';

declare const __PRODUCT_NAME__: string;
type Exported = { sessions: SessionSummary[]; steps: Step[]; images: Record<string, string> };
declare global { interface Window { __IMGE_EXPORT__?: Exported } }
const exported = window.__IMGE_EXPORT__;

type Mode = 'both' | 'screenshot' | 'agent';
type Detail = 'agent' | 'page' | 'events' | 'inspect';
type Theme = 'light' | 'dark';

const WARNING_LABEL: Record<Warning, [string, string]> = {
  'same-name': ['Same name', 'More than one element has this role and name.'],
  'unnamed': ['Unnamed', 'The target has no accessible name.'],
  'intent-mismatch': ['Different element?', 'The element the agent described shares no words with the element it acted on.'],
  'repeated': ['Repeated', 'The agent made this exact call three times in a row.'],
  'repeated-error': ['Same error again', 'This call failed the same way as the previous failure.'],
};
const EVENT_LABEL: Record<StepEvent['type'], string> = {
  'console-error': 'Console', 'page-error': 'Exception', 'request-failed': 'Request failed', 'http-error': 'HTTP',
  console: 'Console', navigation: 'Navigation', network: 'Network', page: 'Page', system: 'System', interaction: 'Input', connection: 'Connection', other: 'Other',
};

const PROBLEMS = new Set<StepEvent['type']>(['console-error', 'page-error', 'request-failed', 'http-error']);
const isProblem = (event: StepEvent) => PROBLEMS.has(event.type);
function duration(ms: number) { return ms < 1000 ? `${ms} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60000)}m ${Math.floor(ms % 60000 / 1000)}s`; }
function tokens(chars: number) { const value = Math.ceil(chars / 4); return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value); }
function action(step: Step) {
  if (step.kind === 'model') return `Model call${step.model?.model ? `: ${step.model.model}` : ''}${step.model?.operation ? ` · ${step.model.operation}` : ''}`;
  if (step.kind === 'code') return `${step.toolName.charAt(0).toUpperCase()}${step.toolName.slice(1)}${step.arguments.code ? `: ${String(step.arguments.code).split('\n')[0].slice(0, 80)}` : ''}`;
  const verb = step.toolName.replace(/^browser_/, '').replaceAll('_', ' ');
  const label = verb.charAt(0).toUpperCase() + verb.slice(1);
  const target = step.target;
  if (target?.role) return `${label}: ${target.role}${target.name ? ` “${target.name}”` : ''}${target.matchCount && target.matchCount > 1 ? ` (${target.matchCount} matches)` : ''}`;
  if (step.toolName === 'browser_navigate') return `${label}: ${String(step.arguments.url || '')}`;
  return label;
}
function cleanFailure(step: Step) {
  const text = step.failureReason || '';
  if (!text || /^### (Error|Result)$/.test(text)) {
    const match = /"message"\s*:\s*"([^"]+)/.exec(step.error || '');
    return match?.[1] || 'Action failed';
  }
  return text;
}
// The page state after a step: the snapshot file Playwright MCP wrote, or the inline snapshot.
const pageState = (step: Step | undefined) => step ? (step.pageSnapshot ?? step.agentView ?? '') : '';
const imageUrl = (sessionId: string, file: string) => exported ? exported.images[file] : `/api/sessions/${encodeURIComponent(sessionId)}/images/${file}`;

function Lines({ text, highlight, changed }: { text: string; highlight?: string | null; changed?: Set<string> | null }) {
  const lines = text.split('\n');
  return <div className="agent-content" role="document">
    {lines.map((line, i) => {
      const target = highlight && line.includes(`[ref=${highlight}]`);
      const isNew = !target && changed && line.trim() && !changed.has(line);
      return <div key={i} className={`agent-line${target ? ' target-line' : ''}${isNew ? ' changed-line' : ''}`}>{line || ' '}</div>;
    })}
  </div>;
}

function Details({ step, previous, detail, setDetail, sessionId }: { step: Step; previous: Step | undefined; detail: Detail; setDetail: (value: Detail) => void; sessionId: string }) {
  const events = step.events || [];
  const isAction = step.kind === 'action' || step.kind === 'observation' || !step.kind;
  if (detail === 'inspect' && !isAction) detail = 'agent';
  const usage = step.model?.usage;
  const state = pageState(step);
  const previousLines = useMemo(() => previous ? new Set(pageState(previous).split('\n')) : null, [previous]);
  return <section className="frame-panel" aria-label="Details">
    <div className="detail-tabs" role="tablist">
      <button type="button" role="tab" aria-selected={detail === 'agent'} className={detail === 'agent' ? 'active' : ''} onClick={() => setDetail('agent')} title={step.kind === 'model' ? 'What was sent to the model and what it answered' : step.kind === 'code' ? 'The code the agent ran and its output' : 'Everything the agent received for this call'}>{step.kind === 'model' ? 'Model call' : step.kind === 'code' ? 'Cell' : 'Agent view'}</button>
      {isAction && <button type="button" role="tab" aria-selected={detail === 'inspect'} className={detail === 'inspect' ? 'active' : ''} onClick={() => setDetail('inspect')} title="The element, URLs and timing of this action">Inspector</button>}
      <button type="button" role="tab" aria-selected={detail === 'page'} className={detail === 'page' ? 'active' : ''} onClick={() => setDetail('page')} title="The page snapshot after this call; new lines since the previous step are marked">Page state</button>
      <button type="button" role="tab" aria-selected={detail === 'events'} className={detail === 'events' ? 'active' : ''} onClick={() => setDetail('events')} title="Console errors, failed requests and provider events during this call">Events{events.length ? <span className={`count${events.some(isProblem) ? ' error-count' : ''}`}>{events.length}</span> : null}</button>
      {usage ? <span className="tab-meta" title={usage.source === 'measured' ? `Reported by ${usage.reportedBy || 'the provider'}` : 'Estimated by imge'}>{(usage.inputTokens || 0).toLocaleString('en-US')} in · {(usage.outputTokens || 0).toLocaleString('en-US')} out · {usage.source}</span> : step.kind !== 'model' && <span className="tab-meta" title={`Estimated from ${step.responseChars ?? step.resultText.length} characters the agent received${step.responseImages ? ` and ${step.responseImages} image(s)` : ''}`}>~{tokens(step.responseChars ?? step.resultText.length)} tokens{step.responseImages ? ` + ${step.responseImages} img` : ''}</span>}
    </div>
    {detail === 'agent' && step.kind === 'model' && step.model && <ModelView model={step.model} sessionId={sessionId} />}
    {detail === 'agent' && step.kind === 'code' && <CodeView step={step} />}
    {detail === 'inspect' && <ActionInspector step={step} />}
    {detail === 'agent' && step.kind !== 'model' && step.kind !== 'code' && <>
      {step.snapshotDelivery === 'file' && <div className="note">The page snapshot was written to a file. The agent received only the link unless it opened the file. See Page state.</div>}
      {step.snapshotDelivery === 'none' && step.kind !== 'observation' && <div className="note">The agent received no page snapshot for this call.</div>}
      <Lines text={step.resultText} highlight={step.target?.ref} />
    </>}
    {detail === 'page' && (state ? <>
      {step.snapshotDelivery === 'file' && <div className="note">The agent did not see this snapshot in its response.</div>}
      <Lines text={state} highlight={step.target?.ref} changed={previousLines} />
    </> : <div className="empty-panel">No page snapshot for this step.</div>)}
    {detail === 'events' && (events.length ? <ul className="events">{events.map((event, i) => <li key={i}>
      <span className={`event-type${isProblem(event) ? '' : ' neutral'}`}>{event.source ? `${event.source} · ` : ''}{EVENT_LABEL[event.type]}</span><span className="event-text">{event.text}</span>{event.url && <span className="event-url">{event.url}</span>}
    </li>)}</ul> : <div className="empty-panel">No console errors or failed requests during this call.</div>)}
  </section>;
}

function Frame({ step, previous, lastShot, sessionId, mode, detail, setDetail }: { step: Step; previous: Step | undefined; lastShot: Step | undefined; sessionId: string; mode: Mode; detail: Detail; setDetail: (value: Detail) => void }) {
  // Model calls and code cells have no screenshot of their own: show the browser as it was before them.
  const shown = step.screenshot ? step : (step.kind === 'model' || step.kind === 'code') ? lastShot : undefined;
  const image = shown?.screenshot ? imageUrl(sessionId, shown.screenshot) : null;
  const box = shown === step ? step.targetBox : null;
  const both = mode === 'both' && !(!image && (step.kind === 'model' || step.kind === 'code'));
  return <div className={`frames ${both ? 'both' : 'single'}`}>
    {(both || mode === 'screenshot') && <section className="frame-panel" aria-label="Screenshot">
      <div className="panel-heading" title={step.screenshotSource === 'agent' ? 'The image the agent received' : 'Browser screenshot captured after this call'}>{shown && shown !== step ? `Browser before this ${step.kind === 'model' ? 'model call' : 'cell'} (step ${shown.index})` : step.screenshotSource === 'agent' ? 'Screenshot the agent received' : 'Screenshot'}</div>
      <div className="shot-wrap">{image ? <div className="shot-canvas"><img src={image} alt={`Browser after step ${shown!.index}`} />{box && box.viewportWidth > 0 && <span className={`target-box${step.error ? ' failed' : ''}`} title={step.target?.name || step.target?.ref || 'Target element'} style={{ left: `${box.x / box.viewportWidth * 100}%`, top: `${box.y / box.viewportHeight * 100}%`, width: `${box.width / box.viewportWidth * 100}%`, height: `${box.height / box.viewportHeight * 100}%` }} />}{shown === step && step.clickPoint && <span className="click-ring" style={{left:`${step.clickPoint.x / step.clickPoint.width * 100}%`,top:`${step.clickPoint.y / step.clickPoint.height * 100}%`}} />}</div> : <div className="empty-panel">No screenshot for this step.</div>}</div>
    </section>}
    {(mode !== 'screenshot' || !both && !image) && <Details step={step} previous={previous} detail={detail} setDetail={setDetail} sessionId={sessionId} />}
  </div>;
}

function App() {
  const params = new URLSearchParams(location.search);
  const [sessions, setSessions] = useState<SessionSummary[]>(exported?.sessions || []);
  const [selected, setSelected] = useState(exported?.sessions[0]?.id || params.get('s') || '');
  const [steps, setSteps] = useState<Step[]>(exported?.steps || []);
  const [at, setAt] = useState(Math.max(0, (Number(params.get('step')) || 1) - 1));
  const [mode, setMode] = useState<Mode>('both');
  const [detail, setDetail] = useState<Detail>('agent');
  const [theme, setTheme] = useState<Theme>(() => {
    const stored = localStorage.getItem(`${__PRODUCT_NAME__}-theme`);
    return stored === 'light' || stored === 'dark' ? stored : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  });
  const [playing, setPlaying] = useState(false);
  const [view, setView] = useState<'replay' | 'profile'>(params.get('view') === 'profile' ? 'profile' : 'replay');
  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem(`${__PRODUCT_NAME__}-theme`, theme); }, [theme]);
  useEffect(() => {
    if (exported) return;
    let previousLatest = '';
    const refresh = async () => {
      try {
        const items = await fetch('/api/sessions').then(r => r.json()) as SessionSummary[];
        const latest = items[0]?.id || '';
        setSessions(items);
        setSelected(current => !current || current === previousLatest ? latest : items.some(item => item.id === current) ? current : latest);
        previousLatest = latest;
      } catch { /* The local player can start before the first session exists. */ }
    };
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 1000);
    return () => window.clearInterval(timer);
  }, []);
  // Only re-read the steps when the session's step count changes.
  const stepCount = sessions.find(item => item.id === selected)?.stepCount ?? 0;
  useEffect(() => {
    if (exported || !selected) return;
    let active = true;
    fetch(`/api/sessions/${encodeURIComponent(selected)}/steps`).then(r => r.json()).then((items: Step[]) => {
      if (active && Array.isArray(items)) { setSteps(items); setAt(current => Math.min(current, Math.max(0, items.length-1))); }
    }).catch(() => { /* A session may be written while the player is refreshing. */ });
    return () => { active = false; };
  }, [selected, stepCount]);
  useEffect(() => { if (exported || !selected) return; const next = new URL(location.href); next.searchParams.set('s', selected); next.searchParams.set('step', String(at + 1)); if (view === 'profile') next.searchParams.set('view', 'profile'); else next.searchParams.delete('view'); history.replaceState(null, '', next); }, [selected, at, view]);
  useEffect(() => { if (!playing) return; const timer = setInterval(() => setAt(current => { if (current >= steps.length-1) { setPlaying(false); return current; } return current+1; }), 1000); return () => clearInterval(timer); }, [playing, steps.length]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && /^(INPUT|TEXTAREA)$/.test(event.target.tagName)) return;
      if (event.code === 'Space') { event.preventDefault(); setPlaying(value => !value); }
      if (event.code === 'ArrowLeft') { event.preventDefault(); setPlaying(false); setAt(value => Math.max(0, value-1)); }
      if (event.code === 'ArrowRight') { event.preventDefault(); setPlaying(false); setAt(value => Math.min(steps.length-1, value+1)); }
    };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey);
  }, [steps.length]);
  const current = steps[at];
  const previous = useMemo(() => { for (let i = at - 1; i >= 0; i--) if (pageState(steps[i])) return steps[i]; return undefined; }, [steps, at]);
  const lastShot = useMemo(() => { for (let i = at - 1; i >= 0; i--) if (steps[i]?.screenshot) return steps[i]; return undefined; }, [steps, at]);
  const selectedSession = useMemo(() => sessions.find(item => item.id === selected), [sessions,selected]);
  const exportBase = `/api/sessions/${encodeURIComponent(selected)}`;
  return <Tooltip.Provider delayDuration={250}><div className="shell">
    <aside className="sidebar">
      <div className="brand"><span>{__PRODUCT_NAME__}</span><Button type="button" size="icon" className="icon-button theme-button" onClick={() => setTheme(value => value === 'light' ? 'dark' : 'light')} aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`} title={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}>{theme === 'light' ? <Moon size={16} /> : <Sun size={16} />}</Button></div>
      <div className="sidebar-label">Sessions <span>{sessions.length}</span></div>
      <nav aria-label="Sessions" className="session-list">
        {sessions.map(item => <button type="button" className={`session ${item.id === selected ? 'selected' : ''}`} key={item.id} onClick={() => {setSelected(item.id); setAt(0); setPlaying(false);}}>
          <span className="session-title">{item.failed && <span className="failed-dot" aria-label="Has errors" />}{item.task}</span>
          <span className="session-meta">{item.agent} · {duration(item.durationMs)} · {item.stepCount} steps{item.responseChars ? ` · ~${tokens(item.responseChars)} tok` : ''}</span>
        </button>)}
      </nav>
    </aside>
    <main className="main">
      {current ? <>
        <header className="topbar"><div className="session-heading"><h1>{selectedSession?.task}</h1><span>{selectedSession?.agent} · {duration(selectedSession?.durationMs || 0)}{selectedSession ? ` · ${selectedSession.actionCount ?? selectedSession.stepCount} actions${selectedSession.inputTokens || selectedSession.outputTokens ? ` · ${(selectedSession.inputTokens || 0).toLocaleString('en-US')} in / ${(selectedSession.outputTokens || 0).toLocaleString('en-US')} out model tokens (${selectedSession.tokenSource || 'measured'})` : ''} · ~${tokens(selectedSession.responseChars || 0)} tokens from browser tools` : ''}</span></div>
          <div className="topbar-actions">
            {!exported && <>
              <button type="button" className={`link-button${view === 'profile' ? ' active' : ''}`} aria-pressed={view === 'profile'} onClick={() => setView(value => value === 'profile' ? 'replay' : 'profile')} title="Time, tool latency, tokens, cost and recordings for this session"><ChartNoAxesGantt size={14} />Profile</button>
              <a className="link-button" href={`${exportBase}/test.spec.ts`} download title="Turn the successful actions into a Playwright test"><FileCode size={14} />Test</a>
              <a className="link-button" href={`${exportBase}/export.html`} download title="Save this session as one HTML file you can share"><Download size={14} />HTML</a>
            </>}
            <ToggleGroup.Root className="segmented" type="single" value={mode} onValueChange={(value: string) => {if (value) setMode(value as Mode);}} aria-label="Visible panels">
              <ToggleGroup.Item value="both" aria-label="Show both views" title="Show the screenshot and the details">Both</ToggleGroup.Item><ToggleGroup.Item value="screenshot" aria-label="Show screenshot only" title="Show the screenshot only">Screenshot</ToggleGroup.Item><ToggleGroup.Item value="agent" aria-label="Show details only" title="Show what the agent received, the page state and events">Details</ToggleGroup.Item>
            </ToggleGroup.Root>
          </div>
        </header>
        {view === 'profile' && !exported ? <ProfilePanel sessionId={selected} onStep={agentStep => { const index = steps.findIndex(step => step.agentStep === agentStep); setAt(index >= 0 ? index : Math.min(steps.length - 1, agentStep - 1)); setView('replay'); }} />
          : <Frame step={current} previous={previous} lastShot={lastShot} sessionId={selected} mode={mode} detail={detail} setDetail={setDetail} />}
        <footer className="controls">
          <div className="action-row"><span className="action-copy">{current.error && <CircleAlert size={15} className="error-icon" aria-label="Error" />}{current.kind && current.kind !== 'action' && <span className="kind">{current.kind === 'model' ? 'Model' : current.kind === 'code' ? 'Code' : 'Observation'}</span>}{action(current)}</span>
            {current.intent && current.warnings.includes('intent-mismatch') && <span className="intent">Agent meant “{current.intent}”</span>}
            {current.error && <span className="failure">{cleanFailure(current)}</span>}
            {current.warnings.map(warning => <Tooltip.Root key={warning}><Tooltip.Trigger asChild><span className="warning" tabIndex={0}><AlertCircle size={13} />{WARNING_LABEL[warning]?.[0] || warning}</span></Tooltip.Trigger><Tooltip.Portal><Tooltip.Content className="tooltip" sideOffset={6}>{WARNING_LABEL[warning]?.[1] || warning}<Tooltip.Arrow className="tooltip-arrow" /></Tooltip.Content></Tooltip.Portal></Tooltip.Root>)}
            {!!current.events?.length && (() => { const errors = current.events.filter(isProblem).length; return <button type="button" className={`warning event-badge${errors ? '' : ' neutral'}`} onClick={() => { setDetail('events'); if (mode === 'screenshot') setMode('both'); }}><AlertCircle size={13} />{errors ? `${errors} page ${errors === 1 ? 'error' : 'errors'}` : `${current.events.length} ${current.events.length === 1 ? 'event' : 'events'}`}</button>; })()}
          </div>
          <div className="transport"><Button type="button" size="icon" className="icon-button" onClick={() => {setPlaying(false);setAt(value=>Math.max(0,value-1));}} aria-label="Previous step"><ChevronLeft size={17}/></Button><Button type="button" size="icon" variant="outline" className="icon-button primary-control" onClick={() => setPlaying(value=>!value)} aria-label={playing?'Pause':'Play'}>{playing?<Pause size={16}/>:<Play size={16}/>}</Button><Button type="button" size="icon" className="icon-button" onClick={() => {setPlaying(false);setAt(value=>Math.min(steps.length-1,value+1));}} aria-label="Next step"><ChevronRight size={17}/></Button>
            <div className="timeline" aria-label="Step timeline">{steps.map((step,i)=><button key={step.index} type="button" className={`timeline-dot ${step.error?'error':''} ${step.kind && step.kind!=='action'?step.kind:''} ${step.events?.length||step.warnings.length?'flagged':''} ${i===at?'active':''}`} title={`${step.index}. ${action(step)}`} aria-label={`Step ${i+1}${step.kind==='observation'?', observation':''}${step.error?', error':''}`} aria-current={i===at?'step':undefined} onClick={()=>{setPlaying(false);setAt(i);}} />)}</div>
            <span className="counter">{at+1}/{steps.length}</span>
          </div>
        </footer>
      </> : <div className="empty"><div className="empty-icon"><Terminal size={23}/></div><h1>See what your agent saw.</h1><code>npx --yes @imge/cli@latest setup</code><p>Sessions appear after your agent's first browser call.</p></div>}
    </main>
  </div></Tooltip.Provider>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
