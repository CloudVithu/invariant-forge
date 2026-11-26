import type { GovernanceModel, TransitionClass, WorkflowStatusSpec, WorkflowTransitionSpec } from '../../src/types/governance';

/**
 * Deterministic layered drawing of a workflow. Columns follow status category, then breadth-first depth;
 * hold statuses and linked pages sit in a lane underneath; arrows that go back or skip arch over the top.
 */

export interface Point {
  x: number;
  y: number;
}
export interface Box extends Point {
  w: number;
  h: number;
}
export type Curve = [Point, Point, Point, Point];

export interface GraphNode {
  id: string;
  lines: string[];
  category: WorkflowStatusSpec['category'];
  editable: boolean;
  /** Wrapped, for drawing. Null without a transition override. */
  override: string[] | null;
  lane: 'spine' | 'hold';
  cx: number;
  cy: number;
  w: number;
  h: number;
}

export interface GraphLabel {
  lines: string[];
  anchor: 'start' | 'middle' | 'end';
  /** Anchor point of the first line's baseline. */
  x: number;
  y: number;
  box: Box;
}

export interface GraphEdge {
  key: string;
  transitionId: string;
  name: string;
  transitionClass: TransitionClass;
  kind: 'initial' | 'forward' | 'arc' | 'lane' | 'loop' | 'global';
  /** Empty for initial and global transitions. */
  from: string;
  to: string;
  points: Curve;
  d: string;
  label: GraphLabel | null;
}

export interface GraphPage {
  id: string;
  lines: string[];
  anonymous: boolean;
  cx: number;
  cy: number;
  w: number;
  h: number;
}

export interface GraphLayout {
  width: number;
  height: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
  pages: GraphPage[];
  hiddenPages: number;
}

const NODE_W = 152;
const GAP_X = 86;
const PAGE_W = 176;
const STEP_X = NODE_W + GAP_X;
const ROW_GAP = 40;
const LANE_GAP = 70;
const MARGIN = 14;
const START_W = 60;
const LINE = 15;
const CHAR = 6.5;
const MAX_PAGES = 3;

/** Breaks on words; a word longer than the line is split. The last kept line ends in an ellipsis if text was cut. */
export function wrapLabel(text: string, width: number, maxLines = 3): string[] {
  const lines: string[] = [];
  for (let word of text.split(/\s+/).filter(Boolean)) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + 1 + word.length <= width) {
      lines[lines.length - 1] = `${last} ${word}`;
      continue;
    }
    while (word.length > width) {
      lines.push(word.slice(0, width));
      word = word.slice(width);
    }
    if (word) lines.push(word);
  }
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = `${kept[maxLines - 1].slice(0, Math.max(1, width - 3))}...`;
  return kept;
}

export function bezierPoint([a, b, c, d]: Curve, t: number): Point {
  const s = 1 - t;
  const mix = (p: number, q: number, r: number, u: number) => s * s * s * p + 3 * s * s * t * q + 3 * s * t * t * r + t * t * t * u;
  return { x: mix(a.x, b.x, c.x, d.x), y: mix(a.y, b.y, c.y, d.y) };
}

const round = (n: number) => Math.round(n * 100) / 100;
const pathOf = (p: Curve) => `M${round(p[0].x)} ${round(p[0].y)} C${p.slice(1).map((q) => `${round(q.x)} ${round(q.y)}`).join(' ')}`;
const hits = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

function depths(model: GovernanceModel): Map<string, number> {
  const depth = new Map<string, number>();
  const walk = (seeds: Array<[string, number]>) => {
    const queue = seeds.filter(([id]) => !depth.has(id));
    queue.forEach(([id, d]) => depth.set(id, d));
    while (queue.length) {
      const [at, d] = queue.shift()!;
      for (const t of model.transitions) {
        if (t.type !== 'directed' || !t.fromStatusIds.includes(at) || depth.has(t.toStatusId)) continue;
        depth.set(t.toStatusId, d + 1);
        queue.push([t.toStatusId, d + 1]);
      }
    }
  };
  const initial = model.transitions.filter((t) => t.type === 'initial').map((t): [string, number] => [t.toStatusId, 0]);
  const first = (model.statuses.find((s) => s.category === 'TODO') ?? model.statuses[0])?.id;
  walk(initial.length ? initial : first === undefined ? [] : [[first, 0]]);
  walk(model.transitions.filter((t) => t.type === 'global').map((t): [string, number] => [t.toStatusId, 1]));
  // Nothing drawn leads here; give it a column without pretending it is reachable.
  for (const s of model.statuses) walk([[s.id, s.category === 'TODO' ? 0 : 1]]);
  return depth;
}

function isHold(model: GovernanceModel, id: string): boolean {
  if (model.transitions.some((t) => t.type !== 'directed' && t.toStatusId === id)) return false;
  const incoming = model.transitions.filter((t) => t.toStatusId === id && t.fromStatusIds.some((f) => f !== id));
  return incoming.length > 0 && incoming.every((t) => t.transitionClass === 'hold');
}

interface Slot {
  edge: GraphEdge;
  end: 'from' | 'to';
  toward: number;
}

/** Spreads the edges that meet one side of a node, ordered by where they lead. */
function spread(slots: Slot[], center: number, size: number): Map<Slot, number> {
  const ordered = [...slots].sort((a, b) => a.toward - b.toward || (a.edge.key < b.edge.key ? -1 : a.edge.key > b.edge.key ? 1 : a.end < b.end ? -1 : 1));
  const gap = Math.min(34, (size - 24) / Math.max(1, ordered.length));
  return new Map(ordered.map((s, i) => [s, center + (i - (ordered.length - 1) / 2) * gap]));
}

export function layoutWorkflow(model: GovernanceModel, options: { focusPageId?: string } = {}): GraphLayout {
  const depth = depths(model);
  const order = new Map(model.statuses.map((s, i) => [s.id, i]));
  const spine = model.statuses.filter((s) => !isHold(model, s.id));
  const holds = model.statuses.filter((s) => isHold(model, s.id));

  // Columns: to-do by depth, then in-progress by depth, then one column of done statuses.
  const band = (s: WorkflowStatusSpec) => (s.category === 'TODO' ? depth.get(s.id)! : s.category === 'INDETERMINATE' ? 1000 + depth.get(s.id)! : 1e6);
  const bands = [...new Set(spine.map(band))].sort((a, b) => a - b);
  const columnOf = new Map(spine.map((s) => [s.id, bands.indexOf(band(s))]));

  const measure = (s: WorkflowStatusSpec): GraphNode => {
    const lines = wrapLabel(s.name, 18, 2);
    const override = s.transitionAllowedGroupsOverride ? wrapLabel(`Override: ${s.transitionAllowedGroupsOverride.join(', ') || 'nobody'}`, 19, 3) : null;
    return { id: s.id, lines, category: s.category, editable: s.editable, override, lane: 'spine', cx: 0, cy: 0, w: NODE_W, h: 48 + lines.length * 18 + (override === null ? 0 : 8 + override.length * 15) };
  };
  const nodes = new Map(model.statuses.map((s) => [s.id, measure(s)]));
  const left = MARGIN + START_W;
  const xOfColumn = (c: number) => left + NODE_W / 2 + c * STEP_X;

  // Rows: the first status of every column shares one centre line.
  const columns = bands.map((_, c) => spine.filter((s) => columnOf.get(s.id) === c).map((s) => nodes.get(s.id)!));
  const firstRow = Math.max(0, ...columns.map((col) => col[0]?.h ?? 0));
  for (const [c, col] of columns.entries()) {
    let y = 0;
    col.forEach((n, row) => {
      n.cx = xOfColumn(c);
      n.cy = row === 0 ? firstRow / 2 : y + n.h / 2;
      y = (row === 0 ? firstRow : y + n.h) + ROW_GAP;
    });
  }
  const spineBottom = Math.max(firstRow, ...spine.map((s) => nodes.get(s.id)!.cy + nodes.get(s.id)!.h / 2));

  // Lane: each hold sits under the statuses that lead to it, shifted right until nothing overlaps.
  const taken: number[] = [];
  const place = (wanted: number) => {
    let x = wanted;
    while (taken.some((other) => Math.abs(other - x) < PAGE_W + 12)) x += STEP_X / 2;
    taken.push(x);
    return x;
  };
  const laneNodes = [...holds].sort((a, b) => depth.get(a.id)! - depth.get(b.id)! || order.get(a.id)! - order.get(b.id)!);
  const globals = model.transitions.filter((t) => t.type === 'global');
  const laneTop = spineBottom + LANE_GAP + (globals.length ? 14 : 0);
  for (const s of laneNodes) {
    const n = nodes.get(s.id)!;
    const sources = model.transitions.filter((t) => t.toStatusId === s.id).flatMap((t) => t.fromStatusIds).filter((f) => columnOf.has(f)).map((f) => columnOf.get(f)!);
    n.lane = 'hold';
    n.cx = place(sources.length ? xOfColumn(sources.reduce((a, b) => a + b, 0) / sources.length) : xOfColumn(0));
    n.cy = laneTop + n.h / 2;
  }

  // Pages attached to the confidential flow, a few at most, keeping the one in focus.
  const attached = model.confluenceLinks.filter((l) => l.attachedToConfidentialFlow);
  const focus = attached.find((l) => l.pageId === options.focusPageId);
  const chosen = focus ? [focus, ...attached.filter((l) => l !== focus)].slice(0, MAX_PAGES) : attached.slice(0, MAX_PAGES);
  const pages = attached
    .filter((l) => chosen.includes(l))
    .map((l): GraphPage => {
      const lines = wrapLabel(l.title, 21, 3);
      const h = 34 + lines.length * 17;
      return { id: l.pageId, lines, anonymous: l.anonymousAccess, cx: place(xOfColumn(0) + (PAGE_W - NODE_W) / 2), cy: laneTop + h / 2, w: PAGE_W, h };
    });

  // ------------------------------------------------------------------------------------------------
  // Edges
  // ------------------------------------------------------------------------------------------------
  const edges: GraphEdge[] = [];
  const add = (t: WorkflowTransitionSpec, from: string, kind: GraphEdge['kind']) =>
    edges.push({ key: `${t.id}|${from}`, transitionId: t.id, name: t.name, transitionClass: t.transitionClass, kind, from, to: t.toStatusId, points: [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }], d: '', label: null });
  for (const t of model.transitions) {
    if (t.type !== 'directed') {
      add(t, '', t.type);
      continue;
    }
    for (const from of t.fromStatusIds) {
      const a = nodes.get(from)!;
      const b = nodes.get(t.toStatusId)!;
      if (a === b) add(t, from, 'loop');
      else if (a.lane !== b.lane) add(t, from, 'lane');
      else if (a.lane === 'hold') add(t, from, 'arc');
      else add(t, from, columnOf.get(t.toStatusId) === columnOf.get(from)! + 1 || a.cx === b.cx ? 'forward' : 'arc');
    }
  }

  const of = (kind: GraphEdge['kind']) => edges.filter((e) => e.kind === kind);
  const at = (id: string) => nodes.get(id)!;
  const top = (n: GraphNode) => n.cy - n.h / 2;
  const bottom = (n: GraphNode) => n.cy + n.h / 2;
  const side = (pick: (e: GraphEdge, end: 'from' | 'to') => boolean, axis: 'x' | 'y', list: GraphEdge[]) => {
    const slots = new Map<string, Slot[]>();
    for (const edge of list) {
      for (const end of ['from', 'to'] as const) {
        const id = edge[end];
        if (!id || !pick(edge, end)) continue;
        const other = at(edge[end === 'from' ? 'to' : 'from']);
        const slot: Slot = { edge, end, toward: axis === 'x' ? other.cx : other.cy };
        slots.set(id, [...(slots.get(id) ?? []), slot]);
      }
    }
    const position = new Map<string, number>();
    for (const [id, list2] of slots) {
      const n = at(id);
      for (const [slot, value] of spread(list2, axis === 'x' ? n.cx : n.cy, axis === 'x' ? n.w : n.h)) position.set(`${slot.edge.key}:${slot.end}`, value);
    }
    return (e: GraphEdge, end: 'from' | 'to') => position.get(`${e.key}:${end}`)!;
  };
  const curve = (e: GraphEdge, points: Curve) => {
    e.points = points;
    e.d = pathOf(points);
  };

  // Neighbouring columns: side to side. Same column: a bow on the right.
  const across = of('forward').filter((e) => at(e.from).cx !== at(e.to).cx);
  const right = side((_, end) => end === 'from', 'y', across);
  const leftSide = side((_, end) => end === 'to', 'y', across);
  for (const e of across) {
    const a = { x: at(e.from).cx + NODE_W / 2, y: right(e, 'from') };
    const b = { x: at(e.to).cx - NODE_W / 2, y: leftSide(e, 'to') };
    const mid = (a.x + b.x) / 2;
    curve(e, [a, { x: mid, y: a.y }, { x: mid, y: b.y }, b]);
  }
  for (const e of of('forward').filter((x) => at(x.from).cx === at(x.to).cx)) {
    const down = at(e.to).cy > at(e.from).cy;
    const x = at(e.from).cx + NODE_W / 2;
    const a = { x, y: at(e.from).cy + (down ? 14 : -14) };
    const b = { x, y: at(e.to).cy + (down ? -14 : 14) };
    curve(e, [a, { x: x + 34, y: a.y }, { x: x + 34, y: b.y }, b]);
  }

  // Back and skipping edges arch above; the shortest spans sit lowest and overlapping spans never share a height.
  const arcs = of('arc');
  const topSide = side(() => true, 'x', arcs);
  const tracks: Array<Array<[number, number]>> = [];
  let highest = 0;
  for (const e of [...arcs].sort((p, q) => Math.abs(at(p.from).cx - at(p.to).cx) - Math.abs(at(q.from).cx - at(q.to).cx) || (p.key < q.key ? -1 : 1))) {
    const ax = topSide(e, 'from');
    const bx = topSide(e, 'to');
    const span: [number, number] = [Math.min(ax, bx), Math.max(ax, bx)];
    let track = tracks.findIndex((used) => used.every(([lo, hi]) => hi <= span[0] || lo >= span[1]));
    if (track < 0) track = tracks.push([]) - 1;
    tracks[track].push(span);
    const a = { x: ax, y: top(at(e.from)) };
    const b = { x: bx, y: top(at(e.to)) };
    const rise = Math.min(a.y, b.y) - (40 + track * 36);
    const control = (y: number) => y + (rise - y) * (4 / 3);
    curve(e, [a, { x: a.x, y: control(a.y) }, { x: b.x, y: control(b.y) }, b]);
    highest = Math.min(highest, rise);
  }

  // Between the spine and the lane underneath.
  const lane = of('lane');
  const lower = side((e, end) => at(e[end]).lane === 'spine', 'x', lane);
  const upper = side((e, end) => at(e[end]).lane === 'hold', 'x', lane);
  for (const e of lane) {
    const port = (end: 'from' | 'to') => (at(e[end]).lane === 'spine' ? { x: lower(e, end), y: bottom(at(e[end])) } : { x: upper(e, end), y: top(at(e[end])) });
    const a = port('from');
    const b = port('to');
    const mid = (a.y + b.y) / 2;
    curve(e, [a, { x: a.x, y: mid }, { x: b.x, y: mid }, b]);
  }

  of('initial').forEach((e, _i, list) => {
    const n = at(e.to);
    const same = list.filter((x) => x.to === e.to);
    const b = { x: n.cx - n.w / 2, y: n.cy + (same.indexOf(e) - (same.length - 1) / 2) * 18 };
    const a = { x: b.x - 40, y: b.y };
    curve(e, [a, { x: a.x + 14, y: a.y }, { x: b.x - 14, y: b.y }, b]);
  });
  of('global').forEach((e, _i, list) => {
    const n = at(e.to);
    const same = list.filter((x) => x.to === e.to);
    const b = { x: n.cx + n.w / 2 - 16 - same.indexOf(e) * 14, y: bottom(n) };
    const a = { x: b.x, y: b.y + 30 };
    curve(e, [a, { x: a.x, y: a.y - 10 }, { x: b.x, y: b.y + 10 }, b]);
  });
  of('loop').forEach((e, _i, list) => {
    const n = at(e.from);
    const index = list.filter((x) => x.from === e.from).indexOf(e);
    const a = { x: n.cx + n.w / 2, y: bottom(n) - 24 };
    const b = { x: n.cx + n.w / 2 - 24, y: bottom(n) };
    const reach = 26 + index * 10;
    curve(e, [a, { x: a.x + reach, y: a.y + 6 }, { x: b.x + 6, y: b.y + reach }, b]);
  });

  // ------------------------------------------------------------------------------------------------
  // Labels: each transition is named once, at the first free spot along its edge.
  // ------------------------------------------------------------------------------------------------
  const obstacles: Box[] = [...nodes.values(), ...pages].map((n) => ({ x: n.cx - n.w / 2 - 2, y: n.cy - n.h / 2 - 2, w: n.w + 4, h: n.h + 4 }));
  const labelled = new Set<string>();
  const priority: Record<GraphEdge['kind'], number> = { initial: 0, forward: 1, lane: 2, arc: 3, loop: 4, global: 5 };
  const pending = [...edges].sort((a, b) => priority[a.kind] - priority[b.kind] || Math.abs(at(a.to).cx - (a.from ? at(a.from).cx : 0)) - Math.abs(at(b.to).cx - (b.from ? at(b.from).cx : 0)) || (a.key < b.key ? -1 : 1));
  const boxOf = (anchor: GraphLabel['anchor'], x: number, y: number, lines: string[]): Box => {
    const w = Math.max(...lines.map((l) => l.length)) * CHAR;
    return { x: anchor === 'middle' ? x - w / 2 : anchor === 'start' ? x : x - w, y: y - 11, w, h: lines.length * LINE };
  };
  for (const e of pending) {
    if (labelled.has(e.transitionId)) continue;
    const lines = wrapLabel(e.kind === 'global' ? `Any status: ${e.name}` : e.name, e.kind === 'arc' ? 26 : e.kind === 'initial' ? 10 : 12);
    if (lines.length === 0) continue;
    const spots: Array<[GraphLabel['anchor'], number, number]> = [];
    const tall = lines.length * LINE;
    for (const t of [0.5, 0.38, 0.62, 0.28, 0.72, 0.18, 0.82]) {
      const p = bezierPoint(e.points, t);
      if (e.kind === 'lane' || e.kind === 'global') {
        const centred = p.y - tall / 2 + 11;
        const outward: Array<'start' | 'end'> = e.points[0].x + e.points[3].x >= 2 * at(at(e.to).lane === 'hold' || !e.from ? e.to : e.from).cx ? ['start', 'end'] : ['end', 'start'];
        for (const anchor of outward) spots.push([anchor, p.x + (anchor === 'start' ? 9 : -9), centred]);
      } else {
        spots.push(['middle', p.x, p.y - tall + 5]);
        spots.push(['middle', p.x, p.y + 20]);
      }
    }
    for (let drop = 1; drop <= 8; drop++) {
      const p = bezierPoint(e.points, 0.5);
      spots.push(['middle', p.x, p.y - tall + 5 - drop * 10], ['middle', p.x, p.y + 20 + drop * 10]);
    }
    for (const [anchor, x, y] of spots) {
      const box = boxOf(anchor, x, y, lines);
      if (box.x < 2 || obstacles.some((o) => hits(o, box))) continue;
      e.label = { lines, anchor, x, y, box };
      obstacles.push({ x: box.x - 3, y: box.y - 1, w: box.w + 6, h: box.h + 2 });
      labelled.add(e.transitionId);
      break;
    }
  }

  // Shift everything so that the drawing starts at the margin.
  const labels = edges.flatMap((e) => (e.label ? [e.label.box] : []));
  const boxes = [...[...nodes.values(), ...pages].map((n) => ({ x: n.cx - n.w / 2, y: n.cy - n.h / 2, w: n.w, h: n.h })), ...labels];
  const curves = edges.flatMap((e) => [0, 0.25, 0.5, 0.75, 1].map((t) => bezierPoint(e.points, t)));
  const minY = Math.min(highest, ...boxes.map((b) => b.y), ...curves.map((p) => p.y));
  const dy = MARGIN - minY;
  const width = Math.max(...boxes.map((b) => b.x + b.w), ...curves.map((p) => p.x)) + MARGIN;
  const height = Math.max(...boxes.map((b) => b.y + b.h), ...curves.map((p) => p.y)) + dy + MARGIN;
  for (const n of [...nodes.values(), ...pages]) n.cy += dy;
  for (const e of edges) {
    curve(e, e.points.map((p) => ({ x: p.x, y: p.y + dy })) as Curve);
    if (e.label) e.label = { ...e.label, y: e.label.y + dy, box: { ...e.label.box, y: e.label.box.y + dy } };
  }
  return { width: round(width), height: round(height), nodes: model.statuses.map((s) => nodes.get(s.id)!), edges, pages, hiddenPages: attached.length - pages.length };
}

