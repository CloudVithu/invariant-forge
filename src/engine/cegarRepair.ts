import type { GovernanceModel } from '../types/governance';
import { canonicalJson } from './ast';
import { startsFrom } from './guardEval';
import { brokenPaths, enumerateKnobs, type CandidateKnob } from './knobs';
import { DEFAULT_MAX_RUNTIME_MS, chvatalGreedy, solveMilp, type LinearRow, type MilpProblem } from './milpSolver';
import { verifyGovernanceModel, type VerificationResult, type Violation } from './modelChecker';
import { applyMutations } from './mutations';
import { replayTrace, violationPersists } from './witness';

/**
 * Counterexample-guided policy repair.
 *
 * Each violation found under the current selection becomes one linear cut: "some mutation that defeats
 * this exact trace must be selected". Cuts are valid for every violation-free selection, so the MILP is
 * always a relaxation of the true repair problem. The first MILP optimum that the model checker
 * certifies is therefore a minimum-cost repair over the mutations enumerateKnobs offers.
 */

export type RepairStatus = 'ALREADY_COMPLIANT' | 'REPAIRED' | 'INFEASIBLE' | 'ITERATION_LIMIT' | 'INCONCLUSIVE';

export interface RepairIteration {
  iteration: number;
  cuts: number;
  cost: number;
  selectedKnobIds: string[];
  nodesExplored: number;
  /** Keys of violations the checker still found after applying this selection. */
  remaining: string[];
  /** Projects that lost their last route to DONE under this selection. */
  strandedProjects: string[];
}

export interface StrategyMetrics {
  knobIds: string[];
  cost: number;
  /** Total weight of required paths actually broken by the selection as a whole. */
  disruption: number;
  brokenPaths: number;
  /** Null when the selection cannot be applied. */
  residualViolations: number | null;
  /** Projects left without any route to DONE. */
  strandedProjects: string[];
  /** Applies cleanly, leaves no violation and strands no project. */
  repairs: boolean;
}

export interface RepairResult {
  status: RepairStatus;
  /** Why the result is INCONCLUSIVE; null otherwise. */
  reason: string | null;
  initialViolations: number;
  iterations: RepairIteration[];
  selectedKnobs: CandidateKnob[];
  optimalCost: number;
  patchedModel: GovernanceModel | null;
  finalVerification: VerificationResult | null;
  /** For INFEASIBLE: violation keys (or stranded projects) that no available mutation set resolves. */
  blocking: string[];
  milp: { variables: number; coveringRows: number; packingRows: number; nodesExplored: number; runtimeMs: number };
  comparison: {
    optimal: StrategyMetrics;
    naive: StrategyMetrics;
    greedy: StrategyMetrics;
    savingsVsNaive: number;
    savingsVsNaivePercent: number;
    /** Null when the greedy baseline fails to repair the model, so its cost is not comparable. */
    savingsVsGreedy: number | null;
    /** True when the time budget ran out before the baselines were computed; their figures are empty. */
    baselinesSkipped: boolean;
  };
  runtimeMs: number;
}

export interface RepairOptions {
  /** Counterexample rounds; defaults to 24. */
  maxIterations?: number;
  /** Wall-clock budget for the whole repair; defaults to 3500 ms. */
  maxRuntimeMs?: number;
  knobFilter?: (knob: CandidateKnob) => boolean;
}

const MAX_ITERATIONS = 24;
/** From this iteration on, look past the current optimum to collect several cuts per solve. */
const HARVEST_FROM = 2;
const HARVEST_DEPTH = 8;

/** Whether the bare transition graph, ignoring every guard, connects a start to a DONE status. */
function doneIsDrawn(model: GovernanceModel): boolean {
  const starts = model.transitions.filter((t) => t.type === 'initial').map((t) => t.toStatusId);
  if (starts.length === 0) starts.push((model.statuses.find((s) => s.category === 'TODO') ?? model.statuses[0]).id);
  const seen = new Set(starts);
  const pending = [...seen];
  while (pending.length) {
    const at = pending.pop()!;
    if (model.statuses.find((s) => s.id === at)!.category === 'DONE') return true;
    for (const t of model.transitions) {
      if (startsFrom(t, at) && !seen.has(t.toStatusId)) {
        seen.add(t.toStatusId);
        pending.push(t.toStatusId);
      }
    }
  }
  return false;
}

/** Projects whose issues can no longer travel to a DONE status. Meaningful only for a complete result. */
export function stranded(model: GovernanceModel, result: VerificationResult): string[] {
  if (!doneIsDrawn(model)) return [];
  const done = new Set(model.statuses.filter((s) => s.category === 'DONE').map((s) => s.id));
  return model.projects.map((p) => p.projectKey).filter((k) => !result.reachableStatusIds[k]?.some((id) => done.has(id)));
}

/** Per project, whether an issue can still travel all the way to a DONE status. */
export function doneReachability(model: GovernanceModel): Record<string, boolean> {
  const lost = new Set(stranded(model, verifyGovernanceModel(model)));
  return Object.fromEntries(model.projects.map((p) => [p.projectKey, !lost.has(p.projectKey)]));
}

/** "Unless some `requires` is dropped, at least one of `blockers` must be selected." */
interface Cut {
  source: string;
  requires: Set<string>;
  blockers: Set<string>;
}

/** Raised deep inside the repair when its time is up; never leaves this module. */
class BudgetExceeded extends Error {}

class RepairSession {
  readonly pool = new Map<string, CandidateKnob>();
  readonly cuts: Cut[] = [];
  private readonly models = new Map<string, GovernanceModel | null>();
  private readonly verdicts = new Map<string, VerificationResult>();

  constructor(
    readonly base: GovernanceModel,
    knobFilter: (knob: CandidateKnob) => boolean,
    private readonly deadline: number,
  ) {
    for (const knob of enumerateKnobs(base, () => this.checkBudget())) if (knobFilter(knob)) this.pool.set(knob.id, knob);
  }

  /** Called before every piece of uncached work, the smallest unit that can be abandoned safely. */
  private checkBudget(): void {
    if (performance.now() >= this.deadline) throw new BudgetExceeded();
  }

  private keyOf(ids: Iterable<string>): string {
    return [...ids].sort().join('\n');
  }

  /** The patched model, or null when the selection contradicts itself. */
  model(ids: Iterable<string>): GovernanceModel | null {
    const list = [...ids];
    const key = this.keyOf(list);
    let m = this.models.get(key);
    if (m === undefined) {
      this.checkBudget();
      try {
        // Pool order keeps the result independent of selection order.
        const chosen = new Set(list);
        m = applyMutations(this.base, [...this.pool.values()].filter((k) => chosen.has(k.id)).map((k) => k.mutation));
      } catch {
        m = null;
      }
      this.models.set(key, m);
    }
    return m;
  }

  verify(ids: Iterable<string>): VerificationResult | null {
    const list = [...ids];
    const m = this.model(list);
    if (!m) return null;
    const key = this.keyOf(list);
    let r = this.verdicts.get(key);
    if (!r) {
      r = verifyGovernanceModel(m, { deadline: this.deadline });
      // A search cut short by the clock says nothing about this selection, so it is not remembered.
      if (r.complete) this.verdicts.set(key, r);
    }
    return r;
  }

  private holds(ids: Iterable<string>, test: (m: GovernanceModel) => boolean): boolean {
    this.checkBudget();
    const m = this.model(ids);
    return m !== null && test(m);
  }

  private effect(id: string) {
    return this.pool.get(id)!.effect;
  }

  private push(source: string, requires: Set<string>, blocks: (knob: CandidateKnob) => boolean, selection: Set<string>): Cut {
    const blockers = new Set<string>();
    for (const knob of this.pool.values()) if (!requires.has(knob.id) && blocks(knob)) blockers.add(knob.id);
    const cut: Cut = { source, requires, blockers };
    this.cuts.push(cut);
    if ([...selection].some((id) => blockers.has(id))) {
      // Interacting mutations left the cut already satisfied by the selection that produced it. Rule out
      // that exact selection, which is known to fail, so the loop always advances.
      const others = [...this.pool.keys()].filter((id) => !selection.has(id));
      this.cuts.push({ source, requires: new Set(selection), blockers: new Set(others) });
    }
    return cut;
  }

  addViolationCut(v: Violation, selection: Set<string>): Cut {
    return v.goal.kind === 'deadlock' || v.goal.kind === 'creationBlocked' ? this.addLivenessCut(v, selection) : this.addTraceCut(v, selection);
  }

  /**
   * Builds the membership test for a trace cut. A knob is a blocker if it stops the trace by itself, or
   * if it stops it on top of the surviving set. That set is grown to a maximal collection of mutations
   * which jointly leave the trace alive, so any selection that stops the trace must reach outside it,
   * including when two mutations stop it only in combination.
   */
  private traceBlocker(requires: Set<string>, selection: Set<string>, persists: (ids: Iterable<string>) => boolean) {
    const surviving = new Set(requires);
    const blocks = (k: CandidateKnob): boolean => {
      if (surviving.has(k.id)) return false;
      if (!persists([...requires, k.id]) || !persists([...surviving, k.id])) return true;
      surviving.add(k.id);
      return false;
    };
    for (const id of selection) blocks(this.pool.get(id)!);
    return blocks;
  }

  /** A fixed derivation uses fixed atoms. `requires` is a minimal part of the selection it depends on. */
  private addTraceCut(v: Violation, selection: Set<string>): Cut {
    const persists = (ids: Iterable<string>) => this.holds(ids, (m) => violationPersists(m, v));
    const requires = new Set(selection);
    for (const id of selection) {
      const without = new Set(requires);
      without.delete(id);
      if (persists(without)) requires.delete(id);
    }
    return this.push(v.key, requires, this.traceBlocker(requires, selection, persists), selection);
  }

  /**
   * Grows `stuck` by every mutation able to add capability that still leaves `failing` true, then drops
   * the selected mutations the failure does not need. What remains outside can only be escaped by a
   * mutation that was not absorbed.
   */
  private maximalFailure(selection: Set<string>, failing: (ids: Iterable<string>) => boolean): Set<string> {
    const stuck = new Set(selection);
    for (const k of this.pool.values()) if (k.effect !== 'restrict' && failing([...stuck, k.id])) stuck.add(k.id);
    for (const id of selection) {
      if (this.effect(id) === 'loosen') continue;
      const without = new Set(stuck);
      without.delete(id);
      if (failing(without)) stuck.delete(id);
    }
    return stuck;
  }

  /** "Nobody can move on": repaired by adding capability (perhaps several edits at once) or by cutting the trace. */
  private addLivenessCut(v: Violation, selection: Set<string>): Cut {
    const persists = (ids: Iterable<string>) => this.holds(ids, (m) => violationPersists(m, v));
    const replays = (ids: Iterable<string>) =>
      v.goal.kind === 'creationBlocked' || this.holds(ids, (m) => replayTrace(m, v) !== null);
    const stuck = this.maximalFailure(selection, persists);
    const requires = new Set([...stuck].filter((id) => selection.has(id)));
    for (const id of [...requires]) {
      // Capability is required only where the trace itself relies on it.
      if (this.effect(id) !== 'loosen') continue;
      const without = new Set(requires);
      without.delete(id);
      if (replays(without)) requires.delete(id);
    }
    const blocksTrace = this.traceBlocker(requires, new Set([...selection].filter((id) => this.effect(id) !== 'loosen')), replays);
    const blocks = (k: CandidateKnob) => {
      if (k.effect !== 'loosen' && blocksTrace(k)) return true;
      return k.effect !== 'restrict' && !stuck.has(k.id) && !persists([...stuck, k.id]);
    };
    return this.push(v.key, requires, blocks, selection);
  }

  /** Operational continuity: the selection left a project without any route to DONE. */
  addContinuityCut(projectKey: string, selection: Set<string>): Cut {
    const broken = (ids: Iterable<string>) => {
      const list = [...ids];
      const r = this.verify(list);
      return r !== null && stranded(this.model(list)!, r).includes(projectKey);
    };
    const stuck = this.maximalFailure(selection, broken);
    const requires = new Set([...stuck].filter((id) => selection.has(id) && this.effect(id) !== 'loosen'));
    const blocks = (k: CandidateKnob) => k.effect !== 'restrict' && !stuck.has(k.id) && !broken([...stuck, k.id]);
    return this.push(`continuity|${projectKey}`, requires, blocks, selection);
  }

  problem(): { milp: MilpProblem; knobs: CandidateKnob[] } {
    const knobs = [...this.pool.values()];
    const column = new Map(knobs.map((k, j) => [k.id, j]));
    const covering: LinearRow[] = [];
    const packing: LinearRow[] = [];
    for (const cut of this.cuts) {
      const row = new Array<number>(knobs.length).fill(0);
      if (cut.requires.size === 0) {
        for (const id of cut.blockers) row[column.get(id)!] = 1;
        covering.push({ coefficients: row, bound: 1 });
      } else {
        for (const id of cut.requires) row[column.get(id)!] = 1;
        for (const id of cut.blockers) row[column.get(id)!] = -1;
        packing.push({ coefficients: row, bound: cut.requires.size - 1 });
      }
    }
    // Never empty a condition group (that would lift the guard) or the security level.
    const families = new Map<string, { columns: number[]; limit: number }>();
    knobs.forEach((k, j) => {
      const m = k.mutation;
      let key: string | null = null;
      let limit = 0;
      if (m.kind === 'removeConditionBranch') {
        const path = m.site.path.slice(0, -1);
        key = canonicalJson({ ...m.site, path });
        const t = this.base.transitions.find((x) => x.id === m.site.transitionId)!;
        let node = (m.site.root === 'condition' ? t.conditions : t.validators![m.site.root])!;
        for (const i of path) if (node.kind === 'group') node = node.children[i];
        limit = node.kind === 'group' ? node.children.length - 1 : 0;
      } else if (m.kind === 'removeSchemeHolder' && m.scheme === 'CONFIDENTIAL') {
        key = 'CONFIDENTIAL';
        limit = this.base.confidentialSecurityHolders.length - 1;
      }
      if (key === null) return;
      const family = families.get(key) ?? { columns: [], limit };
      family.columns.push(j);
      families.set(key, family);
    });
    for (const { columns, limit } of families.values()) {
      if (columns.length <= limit) continue;
      const row = new Array<number>(knobs.length).fill(0);
      for (const j of columns) row[j] = 1;
      packing.push({ coefficients: row, bound: limit });
    }
    return { milp: { costs: knobs.map((k) => k.cost), covering, packing }, knobs };
  }

  cheapestBlocker(cut: Cut, excluding: Set<string>): string | null {
    const options = [...cut.blockers].filter((id) => !excluding.has(id)).map((id) => this.pool.get(id)!);
    options.sort((a, b) => a.cost - b.cost || (a.id < b.id ? -1 : 1));
    return options[0]?.id ?? null;
  }

  metrics(ids: string[]): StrategyMetrics {
    const m = this.model(ids);
    const broken = m ? brokenPaths(this.base, m) : [];
    const verdict = this.verify(ids);
    const strandedProjects = m && verdict ? stranded(m, verdict) : [];
    return {
      knobIds: ids,
      cost: ids.reduce((sum, id) => sum + this.pool.get(id)!.cost, 0),
      disruption: broken.reduce((sum, p) => sum + p.weight, 0),
      brokenPaths: broken.length,
      residualViolations: verdict?.violations.length ?? null,
      strandedProjects,
      repairs: verdict !== null && verdict.complete && verdict.violations.length === 0 && strandedProjects.length === 0,
    };
  }

  /** Whether adding `knob` to `chosen` removes this violation. */
  defeats(v: Violation, chosen: Set<string>, knob: CandidateKnob): boolean {
    return this.holds([...chosen, knob.id], (m) => !violationPersists(m, v));
  }

  /**
   * Manual baseline: for each access violation in the original model, revoke the cheapest scheme grant
   * its trace relied on, once. Deadlocks and missing post functions are left alone, because revocation
   * is no answer to them, and fallout from these revocations is not chased with further ones.
   */
  naiveRevocation(initial: Violation[]): string[] {
    const chosen = new Set<string>();
    for (const v of initial) {
      if (!['sod', 'escalation', 'admit', 'securityDrop'].includes(v.goal.kind)) continue;
      if (this.holds(chosen, (m) => !violationPersists(m, v))) continue;
      const helpful = [...this.pool.values()]
        .filter((k) => k.naive && !chosen.has(k.id) && this.defeats(v, chosen, k))
        .sort((x, y) => x.cost - y.cost || (x.id < y.id ? -1 : 1));
      if (helpful[0]) chosen.add(helpful[0].id);
    }
    return [...chosen];
  }
}

/** Chvatal's greedy rule run to completion: cover what is visible now, re-verify, cover what appears. */
function greedyRepair(session: RepairSession): string[] {
  const chosen = new Set<string>();
  for (let round = 0; round < MAX_ITERATIONS; round++) {
    const violations = session.verify(chosen)?.violations ?? [];
    const open = [...session.pool.values()].filter((k) => !chosen.has(k.id));
    const covering = violations
      .map((v) => ({ coefficients: open.map((k) => (session.defeats(v, chosen, k) ? 1 : 0)), bound: 1 }))
      .filter((row) => row.coefficients.includes(1));
    if (covering.length === 0) break;
    const { solution } = chvatalGreedy({ costs: open.map((k) => k.cost), covering, packing: [] });
    open.forEach((k, j) => solution[j] === 1 && chosen.add(k.id));
  }
  return [...chosen];
}

const NO_STRATEGY: StrategyMetrics = { knobIds: [], cost: 0, disruption: 0, brokenPaths: 0, residualViolations: 0, strandedProjects: [], repairs: true };
const SKIPPED_STRATEGY: StrategyMetrics = { ...NO_STRATEGY, residualViolations: null, repairs: false };

/** The proof is already in hand here; baselines are extra, so they give way to the time budget. */
function compareStrategies(session: RepairSession, selected: string[], initial: Violation[], expired: () => boolean): RepairResult['comparison'] {
  const optimal = session.metrics(selected);
  const skipped = { optimal, naive: SKIPPED_STRATEGY, greedy: SKIPPED_STRATEGY, savingsVsNaive: 0, savingsVsNaivePercent: 0, savingsVsGreedy: null, baselinesSkipped: true };
  let naive: StrategyMetrics;
  let greedy: StrategyMetrics;
  try {
    if (expired()) return skipped;
    naive = session.metrics(session.naiveRevocation(initial));
    greedy = session.metrics(greedyRepair(session));
  } catch (error) {
    if (error instanceof BudgetExceeded) return skipped;
    throw error;
  }
  // A baseline measured after the deadline may rest on a cut-short search, so it is not reported.
  if (expired()) return skipped;
  return {
    optimal,
    naive,
    greedy,
    savingsVsNaive: naive.cost - optimal.cost,
    savingsVsNaivePercent: naive.cost > 0 ? Math.round(((naive.cost - optimal.cost) / naive.cost) * 1000) / 10 : 0,
    savingsVsGreedy: greedy.repairs ? greedy.cost - optimal.cost : null,
    baselinesSkipped: false,
  };
}

export function synthesizeRepair(input: GovernanceModel, options: RepairOptions = {}): RepairResult {
  const startedAt = performance.now();
  // Private copy: per-model caches stay valid whatever the caller does with its object.
  const model = structuredClone(input);
  const budget = options.maxRuntimeMs ?? DEFAULT_MAX_RUNTIME_MS;
  const deadline = startedAt + budget;
  const expired = () => performance.now() >= deadline;
  const result: RepairResult = {
    status: 'ITERATION_LIMIT',
    reason: null,
    initialViolations: 0,
    iterations: [],
    selectedKnobs: [],
    optimalCost: 0,
    patchedModel: null,
    finalVerification: null,
    blocking: [],
    milp: { variables: 0, coveringRows: 0, packingRows: 0, nodesExplored: 0, runtimeMs: 0 },
    comparison: { optimal: NO_STRATEGY, naive: NO_STRATEGY, greedy: NO_STRATEGY, savingsVsNaive: 0, savingsVsNaivePercent: 0, savingsVsGreedy: 0, baselinesSkipped: false },
    runtimeMs: 0,
  };
  const finish = (status: RepairStatus, reason: string | null = null): RepairResult => {
    result.status = status;
    result.reason = reason;
    result.runtimeMs = performance.now() - startedAt;
    return result;
  };
  const outOfTime = () => finish('INCONCLUSIVE', `The ${budget} ms time budget ran out before a repair could be proven.`);

  if (model.inputGaps?.some((g) => g.blocksProof)) {
    return finish('INCONCLUSIVE', 'The model has input gaps that block any proof, so no repair can be certified.');
  }
  try {
    return solve();
  } catch (error) {
    if (error instanceof BudgetExceeded) return outOfTime();
    throw error;
  }

  function solve(): RepairResult {
    if (expired()) return outOfTime();
    const initial = verifyGovernanceModel(model, { deadline });
    result.initialViolations = initial.violations.length;
    if (!initial.complete) return expired() ? outOfTime() : finish('INCONCLUSIVE', 'The model is too large to verify completely.');
    const initiallyStranded = stranded(model, initial);
    if (initial.violations.length === 0 && initiallyStranded.length === 0) {
      result.patchedModel = model;
      result.finalVerification = initial;
      return finish('ALREADY_COMPLIANT');
    }

    const session = new RepairSession(model, options.knobFilter ?? (() => true), deadline);
    let selection = new Set<string>();
    let verdict = initial;
    let lost = initiallyStranded;
    const addCuts = (at: Set<string>, r: VerificationResult, projects: string[]): Cut[] => [
      ...r.violations.map((v) => session.addViolationCut(v, at)),
      ...projects.map((p) => session.addContinuityCut(p, at)),
    ];

    const limit = Math.max(1, options.maxIterations ?? MAX_ITERATIONS);
    for (let iteration = 1; iteration <= limit; iteration++) {
      if (expired()) return outOfTime();
      let fresh = addCuts(selection, verdict, lost);
      if (iteration >= HARVEST_FROM) {
        let probe = new Set(selection);
        for (let depth = 0; depth < HARVEST_DEPTH && !expired(); depth++) {
          probe = new Set(probe);
          for (const cut of fresh) {
            const id = session.cheapestBlocker(cut, probe);
            if (id) probe.add(id);
          }
          const r = session.verify(probe);
          if (!r || !r.complete || r.violations.length === 0) break;
          fresh = addCuts(probe, r, []);
        }
      }

      if (expired()) return outOfTime();
      const { milp, knobs } = session.problem();
      const solved = solveMilp({ ...milp, maxRuntimeMs: Math.max(0, deadline - performance.now()) });
      result.milp = {
        variables: milp.costs.length,
        coveringRows: milp.covering.length,
        packingRows: milp.packing.length,
        nodesExplored: result.milp.nodesExplored + solved.nodesExplored,
        runtimeMs: result.milp.runtimeMs + solved.runtimeMs,
      };
      if (solved.timedOut) return outOfTime();
      if (!solved.feasible) {
        const impossible = session.cuts.filter((c) => c.requires.size === 0 && c.blockers.size === 0);
        result.blocking = [...new Set((impossible.length ? impossible : session.cuts).map((c) => c.source))].sort();
        return finish('INFEASIBLE');
      }

      selection = new Set(knobs.filter((_, j) => solved.solution[j] === 1).map((k) => k.id));
      const patched = session.model(selection);
      const check = session.verify(selection);
      if (!patched || !check) return finish('INCONCLUSIVE', 'The selected mutations could not be applied together.');
      if (!check.complete) return expired() ? outOfTime() : finish('INCONCLUSIVE', 'The patched model is too large to verify completely.');
      verdict = check;
      lost = stranded(patched, verdict);
      result.iterations.push({
        iteration,
        cuts: session.cuts.length,
        cost: solved.optimalCost,
        selectedKnobIds: [...selection],
        nodesExplored: solved.nodesExplored,
        remaining: verdict.violations.map((v) => v.key),
        strandedProjects: lost,
      });
      if (verdict.violations.length > 0 || lost.length > 0) continue;

      result.selectedKnobs = [...selection].map((id) => session.pool.get(id)!);
      result.optimalCost = solved.optimalCost;
      result.patchedModel = patched;
      result.finalVerification = verdict;
      result.comparison = compareStrategies(session, [...selection], initial.violations, expired);
      return finish('REPAIRED');
    }
    return finish('ITERATION_LIMIT');
  }
}
