import type { RepairResult } from '../../src/engine/cegarRepair';
import { brokenPaths, isPathAuthorized } from '../../src/engine/knobs';
import { applyMutations, type Mutation } from '../../src/engine/mutations';
import type { GovernanceModel } from '../../src/types/governance';

export type Strategy = 'naive' | 'greedy' | 'optimal';
/** absent: not required there. unavailable: nobody could walk it before the patch. unknown: not computed. */
export type PathState = 'preserved' | 'broken' | 'absent' | 'unavailable' | 'unknown';

export interface PathRow {
  key: string;
  group: string;
  label: string;
  weight: number;
  cells: Array<Record<Strategy, PathState> & { projectKey: string }>;
}

export interface PathMatrix {
  projects: string[];
  rows: PathRow[];
  /** Null when the strategy was not computed or cannot be applied. */
  summary: Record<Strategy, { preserved: number; broken: number } | null>;
}

const STRATEGIES: Strategy[] = ['naive', 'greedy', 'optimal'];
const keyOf = (p: { archetypeGroup: string; fromStatusId: string; toStatusId: string }) => `${p.archetypeGroup}|${p.fromStatusId}|${p.toStatusId}`;

/** Required paths of every project under each strategy, recomputed with the repair engine's own code. */
export function pathMatrix(base: GovernanceModel, repair: RepairResult): PathMatrix {
  const broken = {} as Record<Strategy, Set<string> | null>;
  for (const s of STRATEGIES) {
    broken[s] = null;
    if (s !== 'optimal' && repair.comparison.baselinesSkipped) continue;
    try {
      // A knob id is the canonical JSON of its mutation.
      const mutations = s === 'optimal' ? repair.selectedKnobs.map((k) => k.mutation) : repair.comparison[s].knobIds.map((id) => JSON.parse(id) as Mutation);
      broken[s] = new Set(brokenPaths(base, applyMutations(base, mutations)).map((p) => `${p.projectKey}|${keyOf(p)}`));
    } catch {
      // Mutations that conflict cannot be applied together, so there is no resulting model to show.
    }
  }

  const name = (id: string) => base.statuses.find((s) => s.id === id)?.name ?? id;
  const rows = new Map<string, PathRow>();
  for (const { requiredAuthorizedPaths } of base.projects) {
    for (const p of requiredAuthorizedPaths) {
      const key = keyOf(p);
      if (rows.has(key)) continue;
      const label = p.fromStatusId === p.toStatusId ? `Edit in ${name(p.fromStatusId)}` : `${name(p.fromStatusId)} to ${name(p.toStatusId)}`;
      rows.set(key, { key, group: p.archetypeGroup, label, weight: p.weight, cells: [] });
    }
  }
  for (const row of rows.values()) {
    for (const { projectKey, requiredAuthorizedPaths } of base.projects) {
      const path = requiredAuthorizedPaths.find((p) => keyOf(p) === row.key);
      const fixed: PathState | null = !path ? 'absent' : isPathAuthorized(base, projectKey, path) ? null : 'unavailable';
      const state = (s: Strategy): PathState => fixed ?? (broken[s] === null ? 'unknown' : broken[s].has(`${projectKey}|${row.key}`) ? 'broken' : 'preserved');
      row.cells.push({ projectKey, naive: state('naive'), greedy: state('greedy'), optimal: state('optimal') });
    }
  }
  const list = [...rows.values()];
  const count = (s: Strategy, state: PathState) => list.reduce((n, r) => n + r.cells.filter((c) => c[s] === state).length, 0);
  const summarize = (s: Strategy) => (broken[s] === null ? null : { preserved: count(s, 'preserved'), broken: count(s, 'broken') });
  return {
    projects: base.projects.map((p) => p.projectKey),
    rows: list,
    summary: { naive: summarize('naive'), greedy: summarize('greedy'), optimal: summarize('optimal') },
  };
}
