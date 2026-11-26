import { useEffect, useMemo, useRef } from 'react';
import type { Violation } from '../../src/engine/modelChecker';
import type { GovernanceModel } from '../../src/types/governance';
import { bezierPoint, layoutWorkflow, type GraphEdge, type GraphNode, type GraphPage } from '../lib/graphLayout';
import { edgeKeyOf, replayPath, type PathStep } from '../lib/trace';

const CATEGORY = { TODO: 'To do', INDETERMINATE: 'In progress', DONE: 'Done' } as const;
const ACCENT: Record<string, string> = { approve: 'approve', deploy: 'deploy', reopen: 'reopen', hold: 'hold', unhold: 'hold' };
const TRAVEL_MS = 750;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 3)}...` : text);
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function StatusCard({ node, tone, reachable }: { node: GraphNode; tone: string; reachable: boolean }) {
  const left = node.cx - node.w / 2;
  const top = node.cy - node.h / 2;
  const metaY = top + 16 + node.lines.length * 18;
  const category = CATEGORY[node.category];
  const categoryWidth = category.length * 6.4 + 12;
  return (
    <g className={`status ${tone} ${reachable ? '' : 'is-unreachable'}`}>
      <title>{`${node.lines.join(' ')}: ${category}, ${node.editable ? 'editable' : 'locked'}${node.override ? `, ${node.override.join(' ')}` : ''}${reachable ? '' : ', not reachable'}`}</title>
      {tone.includes('is-trap') && <rect className="trap-ring" x={left - 6} y={top - 6} width={node.w + 12} height={node.h + 12} rx={10} />}
      <rect className="status-card" x={left} y={top} width={node.w} height={node.h} rx={6} />
      {node.lines.map((line, i) => (
        <text key={i} className="status-name" x={left + 11} y={top + 22 + i * 18}>
          {line}
        </text>
      ))}
      <rect className={`category category-${node.category}`} x={left + 10} y={metaY} width={categoryWidth} height={18} rx={3} />
      <text className={`category-text category-text-${node.category}`} x={left + 16} y={metaY + 13}>
        {category}
      </text>
      <text className={node.editable ? 'edit-tag' : 'edit-tag is-locked'} x={left + node.w - 11} y={metaY + 13} textAnchor="end">
        {node.editable ? 'Editable' : 'Locked'}
      </text>
      {node.override && (
        <g>
          <path className="override-icon" transform={`translate(${left + 10} ${metaY + 24}) scale(0.6)`} d="M12 3l8 3v6c0 4.5-3.3 7.8-8 9-4.7-1.2-8-4.5-8-9V6z" />
          {node.override.map((line, i) => (
            <text key={i} className="override-text" x={left + 28} y={metaY + 36 + i * 15}>
              {line}
            </text>
          ))}
        </g>
      )}
    </g>
  );
}

function PageCard({ page, tone }: { page: GraphPage; tone: string }) {
  const left = page.cx - page.w / 2;
  const top = page.cy - page.h / 2;
  return (
    <g className={`page ${tone}`}>
      <title>{`Confluence page attached to the confidential flow: ${page.lines.join(' ')}`}</title>
      {tone.includes('is-trap') && <rect className="trap-ring" x={left - 5} y={top - 5} width={page.w + 10} height={page.h + 10} rx={8} />}
      <path className="page-card" d={`M${left} ${top}h${page.w - 18}l18 18v${page.h - 18}h${-page.w}z`} />
      <path className="page-fold" d={`M${left + page.w - 18} ${top}v18h18`} />
      <text className="page-kind" x={left + 11} y={top + 19}>
        Confluence page
      </text>
      {page.lines.map((line, i) => (
        <text key={i} className="page-name" x={left + 11} y={top + 37 + i * 17}>
          {line}
        </text>
      ))}
    </g>
  );
}

/** A short callout next to a status or page, kept inside the drawing. */
function Callout({ text, x, y, width }: { text: string; x: number; y: number; width: number }) {
  const label = clip(text, 46);
  const w = label.length * 6.8 + 20;
  const left = Math.min(Math.max(4, x - w / 2), width - w - 4);
  return (
    <g className="callout">
      <rect x={left} y={y} width={w} height={24} rx={12} />
      <text x={left + w / 2} y={y + 16.5} textAnchor="middle">
        {label}
      </text>
    </g>
  );
}

const arrow = (edge: GraphEdge, visited: boolean, active: boolean, blocked: boolean) =>
  blocked ? 'blocked' : active || visited ? 'trace' : (ACCENT[edge.transitionClass] ?? 'standard');

export function Canvas({
  model,
  violations,
  reachableStatusIds,
  selected,
  step,
}: {
  model: GovernanceModel;
  violations: Violation[];
  reachableStatusIds: Record<string, string[]>;
  selected: Violation | null;
  step: number;
}) {
  const graph = useMemo(() => layoutWorkflow(model, { focusPageId: selected?.subject.pageId }), [model, selected?.subject.pageId]);
  const path = useMemo(() => (selected ? replayPath(selected, model) : []), [selected, model]);
  const reachable = useMemo(() => new Set(Object.values(reachableStatusIds).flat()), [reachableStatusIds]);
  const trapped = useMemo(() => new Set(violations.flatMap((v) => (v.goal.kind === 'deadlock' && v.subject.statusId ? [v.subject.statusId] : []))), [violations]);
  const exposed = useMemo(() => new Set(violations.flatMap((v) => (v.subject.pageId ? [v.subject.pageId] : []))), [violations]);

  const current: PathStep | undefined = path[step];
  const activeKey = current ? edgeKeyOf(current, model) : null;
  const active = graph.edges.find((e) => e.key === activeKey);
  const visitedSteps = new Map<string, number[]>();
  path.slice(0, step + 1).forEach((p, i) => {
    const key = edgeKeyOf(p, model);
    if (key) visitedSteps.set(key, [...(visitedSteps.get(key) ?? []), i + 1]);
  });
  const visitedNodes = new Set(path.slice(0, step + 1).flatMap((p) => [p.fromId, p.toId]));
  const stuckAt = selected?.goal.kind === 'deadlock' && step === path.length - 1 ? selected.subject.statusId : undefined;

  const token = useRef<SVGCircleElement>(null);
  useEffect(() => {
    const dot = token.current;
    if (!dot || !active) return;
    const put = (t: number) => {
      const p = bezierPoint(active.points, t);
      dot.setAttribute('cx', String(p.x));
      dot.setAttribute('cy', String(p.y));
    };
    if (reducedMotion()) {
      put(1);
      return;
    }
    let frame = 0;
    const began = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - began) / TRAVEL_MS));
      put(t < 0.5 ? 2 * t * t : 1 - (2 - 2 * t) ** 2 / 2);
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    put(0);
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [active, step, selected]);

  // When the drawing is wider than its frame, keep the current step in view.
  const frame = useRef<HTMLDivElement>(null);
  const focusX = graph.nodes.find((n) => n.id === current?.toId)?.cx ?? graph.pages.find((p) => p.id === current?.pageId)?.cx;
  useEffect(() => {
    const el = frame.current;
    if (!el || focusX === undefined || el.scrollWidth <= el.clientWidth) return;
    el.scrollTo({ left: (focusX / graph.width) * el.scrollWidth - el.clientWidth / 2, behavior: reducedMotion() ? 'auto' : 'smooth' });
  }, [focusX, graph.width, step]);

  const toneOf = (id: string) => {
    const tones = [];
    if (trapped.has(id)) tones.push('is-trap');
    if (current && current.toId === id) tones.push('is-active');
    else if (visitedNodes.has(id)) tones.push('is-visited');
    return tones.join(' ');
  };
  const witness = selected?.witness[step];
  const here = current && graph.nodes.find((n) => n.id === current.toId);
  const page = current?.kind === 'page' ? graph.pages.find((p) => p.id === current.pageId) : undefined;
  const blockedEdges = stuckAt ? graph.edges.filter((e) => e.from === stuckAt && e.to !== stuckAt) : [];

  return (
    <div className="canvas-scroll" ref={frame} tabIndex={0} role="group" aria-label="Workflow diagram, scrollable">
      <svg
        className="canvas"
        viewBox={`0 0 ${graph.width} ${graph.height}`}
        style={{ minWidth: Math.round(graph.width * 0.62) }}
        role="img"
        aria-label={`Workflow with ${model.statuses.length} statuses and ${model.transitions.length} transitions${witness ? `. Current step: ${witness.actorDisplay}, ${witness.actionLabel}` : ''}`}
      >
        <defs>
          {['standard', 'approve', 'deploy', 'reopen', 'hold', 'trace', 'blocked'].map((kind) => (
            <marker key={kind} id={`arrow-${kind}`} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto">
              <path className={`arrow arrow-${kind}`} d="M0 1l9 4-9 4z" />
            </marker>
          ))}
        </defs>
        {graph.edges.map((e) => {
          const visited = visitedSteps.has(e.key);
          const isActive = e.key === activeKey;
          const blocked = blockedEdges.includes(e);
          return (
            <g key={e.key} className={`edge edge-${ACCENT[e.transitionClass] ?? 'standard'} ${visited ? 'is-visited' : ''} ${isActive ? 'is-active' : ''} ${blocked ? 'is-blocked' : ''}`}>
              <path className="edge-line" d={e.d} markerEnd={`url(#arrow-${arrow(e, visited, isActive, blocked)})`}>
                <title>{e.name}</title>
              </path>
              {e.kind === 'initial' && <circle className="edge-start" cx={e.points[0].x} cy={e.points[0].y} r={5} />}
              {isActive && <path className="edge-pulse" d={e.d} />}
            </g>
          );
        })}
        {graph.nodes.map((n) => (
          <StatusCard key={n.id} node={n} tone={toneOf(n.id)} reachable={reachable.size === 0 || reachable.has(n.id)} />
        ))}
        {graph.pages.map((p) => (
          <PageCard key={p.id} page={p} tone={`${exposed.has(p.id) ? 'is-trap' : ''} ${page === p ? 'is-active' : ''}`} />
        ))}
        {graph.edges.map((e) =>
          e.label ? (
            <text key={e.key} className={`edge-label ${e.key === activeKey ? 'is-active' : ''}`} textAnchor={e.label.anchor}>
              {e.label.lines.map((line, i) => (
                <tspan key={i} x={e.label!.x} y={e.label!.y + i * 15}>
                  {line}
                </tspan>
              ))}
            </text>
          ) : null,
        )}
        {graph.edges.map((e) => {
          const steps = visitedSteps.get(e.key);
          if (!steps || e.key === activeKey) return null;
          const p = bezierPoint(e.points, 0.14);
          return (
            <g key={e.key} className="step-badge">
              <circle cx={p.x} cy={p.y} r={9} />
              <text x={p.x} y={p.y + 4} textAnchor="middle">
                {steps.at(-1)}
              </text>
            </g>
          );
        })}
        {path.slice(0, step).map((p, i) => {
          // Field edits happen inside a status, so their step number sits on its corner.
          const n = p.kind === 'field' ? graph.nodes.find((x) => x.id === p.toId) : undefined;
          if (!n) return null;
          const before = path.slice(0, i).filter((q) => q.kind === 'field' && q.toId === p.toId).length;
          return (
            <g key={`field${i}`} className="step-badge">
              <circle cx={n.cx + n.w / 2 - before * 21} cy={n.cy - n.h / 2} r={9} />
              <text x={n.cx + n.w / 2 - before * 21} y={n.cy - n.h / 2 + 4} textAnchor="middle">
                {i + 1}
              </text>
            </g>
          );
        })}
        {blockedEdges.map((e) => {
          const p = bezierPoint(e.points, 0.5);
          return (
            <g key={e.key} className="blocked-mark">
              <circle cx={p.x} cy={p.y} r={9} />
              <path d={`M${p.x - 3.5} ${p.y - 3.5}l7 7m0-7l-7 7`} />
            </g>
          );
        })}
        {current?.kind === 'field' && here && witness && <Callout text={`${witness.actorDisplay}: ${witness.actionLabel}`} x={here.cx} y={here.cy + here.h / 2 + 8} width={graph.width} />}
        {page && witness && <Callout text={`${witness.actorDisplay} can read this page`} x={page.cx} y={page.cy + page.h / 2 - 8} width={graph.width} />}
        {active && <circle ref={token} className="token" r={8} cx={active.points[0].x} cy={active.points[0].y} />}
      </svg>
      {graph.hiddenPages > 0 && <p className="hint">{graph.hiddenPages} more linked pages are checked but not drawn.</p>}
    </div>
  );
}

const LEGEND: Array<[string, string]> = [
  ['standard', 'Transition'],
  ['approve', 'Approve'],
  ['deploy', 'Deploy'],
  ['hold', 'Hold and release'],
  ['reopen', 'Reopen'],
  ['trace', 'This trace'],
];

export function Legend() {
  return (
    <ul className="legend" aria-label="Line styles">
      {LEGEND.map(([kind, label]) => (
        <li key={kind}>
          <svg width="30" height="10" viewBox="0 0 30 10" aria-hidden="true" className={kind === 'trace' ? 'edge is-visited' : `edge edge-${kind}`}>
            <path className="edge-line" d="M1 5h28" />
          </svg>
          {label}
        </li>
      ))}
      <li>
        <svg width="18" height="14" viewBox="0 0 18 14" aria-hidden="true">
          <rect className="trap-ring" x="1.5" y="1.5" width="15" height="11" rx="3" />
        </svg>
        Trapped or exposed
      </li>
    </ul>
  );
}
