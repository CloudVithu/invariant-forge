import { describe, expect, it } from 'vitest';
import { BLUEPRINT_IDS, loadBlueprint, parseBlueprintId } from '../src/blueprints';
import { synthesizeRepair } from '../src/engine/cegarRepair';
import { Tri, evalCondition, type Facts } from '../src/engine/guardEval';
import { isPathAuthorized } from '../src/engine/knobs';
import { solveMilp, type MilpProblem } from '../src/engine/milpSolver';
import { verifyGovernanceModel } from '../src/engine/modelChecker';
import { buildQuotient } from '../src/engine/quotient';
import type { ConditionRule, GovernanceModel } from '../src/types/governance';
import { any, byId, cleanModel, inGroup, isApproverField, randomModel, seededRandom, user, variant } from './fixtures';

/** A covering problem whose proof of optimality needs far more than a few milliseconds. */
function hardMilp(): MilpProblem {
  const rnd = seededRandom(99);
  const n = 160;
  return {
    costs: Array.from({ length: n }, () => 50 + Math.floor(rnd() * 5)),
    covering: Array.from({ length: 110 }, () => ({ coefficients: Array.from({ length: n }, () => (rnd() < 0.07 ? 1 : 0)), bound: 2 })),
    packing: [],
  };
}

describe('wall-clock guard in the MILP solver', () => {
  it('stops at the budget and says so instead of claiming optimality', () => {
    const r = solveMilp({ ...hardMilp(), maxRuntimeMs: 60 });
    expect(r.timedOut).toBe(true);
    expect(r.runtimeMs).toBeLessThan(600);
  });
  it('reports timedOut false on a completed solve, feasible or not', () => {
    expect(solveMilp({ costs: [1], covering: [{ coefficients: [1], bound: 1 }], packing: [] }).timedOut).toBe(false);
    expect(solveMilp({ costs: [1], covering: [{ coefficients: [1], bound: 2 }], packing: [] }).timedOut).toBe(false);
  });
  it('defaults to a finite budget of 3500 ms', () => {
    const r = solveMilp(hardMilp());
    expect(r.timedOut).toBe(true);
    expect(r.runtimeMs).toBeGreaterThan(3000);
    expect(r.runtimeMs).toBeLessThan(5000);
  }, 20_000);
});

describe('repair limits', () => {
  const needsRounds = () => {
    // Seed 82 needed more than eight counterexample rounds in the Phase 1 stress run.
    return randomModel(82);
  };
  it('honours a caller limit above eight', () => {
    const capped = synthesizeRepair(needsRounds(), { maxIterations: 1, maxRuntimeMs: 60_000 });
    expect(capped.status).toBe('ITERATION_LIMIT');
    expect(capped.iterations).toHaveLength(1);
    const long = synthesizeRepair(needsRounds(), { maxIterations: 60, maxRuntimeMs: 60_000 });
    expect(long.status).not.toBe('ITERATION_LIMIT');
    expect(long.iterations.length).toBeGreaterThan(8);
  });
  it('defaults to 24 rounds', () => {
    let longest = 0;
    for (let seed = 0; seed < 330; seed++) {
      const m = randomModel(seed);
      if (verifyGovernanceModel(m).violations.length === 0) continue;
      const r = synthesizeRepair(m, { maxRuntimeMs: 60_000 });
      longest = Math.max(longest, r.iterations.length);
      expect(r.iterations.length).toBeLessThanOrEqual(24);
    }
    expect(longest).toBeGreaterThan(8);
  }, 120_000);
  it('treats a non-positive limit as one round', () => {
    expect(synthesizeRepair(needsRounds(), { maxIterations: 0 }).iterations).toHaveLength(1);
  });
  it('returns INCONCLUSIVE with no patch when the time budget is exhausted', () => {
    const r = synthesizeRepair(loadBlueprint('sox'), { maxRuntimeMs: 0 });
    expect(r).toMatchObject({ status: 'INCONCLUSIVE', patchedModel: null, selectedKnobs: [], finalVerification: null });
    expect(r.reason).toMatch(/time budget/i);
  });
});

describe('clean reference blueprint', () => {
  const model = loadBlueprint('clean');
  const r = verifyGovernanceModel(model);
  it('is registered', () => {
    expect(BLUEPRINT_IDS).toContain('clean');
    expect(parseBlueprintId('Clean')).toBe('clean');
  });
  it('covers three projects and proves clean with an exact certificate and no warnings', () => {
    expect(model.projects.map((p) => p.projectKey)).toEqual(['CLN1', 'CLN2', 'CLN3']);
    expect(r.violations).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.certificate).toMatchObject({ verdict: 'UNSAT', soundness: 'exact' });
  });
  it('is a substantive proof: every transition fires and the controls it names exist', () => {
    for (const key of Object.keys(r.reachableStatusIds)) expect(r.reachableStatusIds[key]).toHaveLength(model.statuses.length);
    for (const p of model.projects)
      for (const path of p.requiredAuthorizedPaths) expect(isPathAuthorized(model, p.projectKey, path)).toBe(true);
    expect(model.statuses.some((s) => s.transitionAllowedGroupsOverride)).toBe(true);
    expect(model.users.some((u) => u.isExternalContractor)).toBe(true);
    expect(model.confidentialSecurityHolders.length).toBeGreaterThan(0);
    expect(model.confluenceLinks.some((l) => l.attachedToConfidentialFlow)).toBe(true);
    expect(model.transitions.find((t) => t.transitionClass === 'reopen')!.postFunctions).toContain('system:clear-resolution');
    for (const t of model.transitions)
      if (model.statuses.find((s) => s.id === t.toStatusId)!.category === 'DONE') expect(t.postFunctions).toContain('system:set-resolution');
  });
  it('needs no repair', () => {
    expect(synthesizeRepair(model).status).toBe('ALREADY_COMPLIANT');
  });
});

const facts = (over: Partial<Facts> = {}): Facts => ({
  user: user('x', ['devs']),
  projectKey: 'CHG',
  statusId: 'todo',
  isAssignee: false,
  isApprover: false,
  isReporter: false,
  assigneeEmpty: true,
  approverEmpty: true,
  resolutionSet: false,
  securityActive: false,
  ...over,
});
const isReporterRule: ConditionRule = { kind: 'rule', ruleKey: 'system:user-is-reporter', parameters: {} };
const account = (accountId: string): ConditionRule => ({ kind: 'rule', ruleKey: 'system:user-is-account', parameters: { accountId } });

describe('rules needed for live Jira restrictions', () => {
  it('evaluates reporter and named-account rules exactly', () => {
    const m = cleanModel();
    expect(evalCondition(m, isReporterRule, facts({ isReporter: true }))).toBe(Tri.TRUE);
    expect(evalCondition(m, isReporterRule, facts())).toBe(Tri.FALSE);
    expect(evalCondition(m, account('x'), facts())).toBe(Tri.TRUE);
    expect(evalCondition(m, account('y, x'), facts())).toBe(Tri.TRUE);
    expect(evalCondition(m, account('y'), facts())).toBe(Tri.FALSE);
  });
  it('keeps a named account in its own equivalence class', () => {
    const m = variant((x) => (byId(x.transitions, 'approve').conditions = account('app-1')));
    const q = buildQuotient(m);
    expect(q.archetypeOf('app-1')).not.toBe(q.archetypeOf('app-2'));
  });
  it('tracks the reporter when only a condition reads it', () => {
    // Only the creator may approve, so a developer who creates can also submit and approve.
    const m = variant((x) => {
      byId(x.transitions, 'approve').conditions = isReporterRule;
      x.permissionGrants.TRANSITION_ISSUES.push({ type: 'anyone' });
    });
    expect(verifyGovernanceModel(m).violations.map((v) => v.invariant)).toContain('INV-SOD-01');
  });
  it('produces no warnings for the new rules', () => {
    const m = variant((x) => (byId(x.transitions, 'approve').conditions = any(inGroup('approvers'), isReporterRule, account('app-1'))));
    expect(verifyGovernanceModel(m).warnings).toEqual([]);
  });
});

describe('incomplete live input never yields a false proof', () => {
  const gapped = (blocksProof: boolean): GovernanceModel => ({
    ...cleanModel(),
    inputGaps: [{ code: 'GROUP_MEMBERS_TRUNCATED', message: 'group devs has more members than were read', blocksProof }],
  });
  it('withholds the certificate for a blocking gap', () => {
    const r = verifyGovernanceModel(gapped(true));
    expect(r.violations).toEqual([]);
    expect(r.certificate).toBeNull();
    expect(r.warnings).toEqual([expect.objectContaining({ code: 'INPUT_GAP', message: expect.stringContaining('group devs') })]);
  });
  it('qualifies the certificate for a non-blocking gap', () => {
    const r = verifyGovernanceModel(gapped(false));
    expect(r.certificate!.soundness).toBe('modulo-opaque-rules');
    expect(r.warnings.map((w) => w.code)).toEqual(['INPUT_GAP']);
  });
  it('refuses to claim a repair over a blocking gap', () => {
    const m = gapped(true);
    byId(m.transitions, 'approve').conditions = any(inGroup('approvers'), isApproverField);
    expect(synthesizeRepair(m)).toMatchObject({ status: 'INCONCLUSIVE', patchedModel: null });
    expect(synthesizeRepair(gapped(true)).status).toBe('INCONCLUSIVE');
  });
  it('marks a finding conditional when page viewers are only an upper bound', () => {
    const page = { pageId: 'p', title: 'P', attachedToConfidentialFlow: true, allowedGroups: ['contractors'], anonymousAccess: false };
    const definite = verifyGovernanceModel(variant((x) => (x.confluenceLinks = [page])));
    const bounded = verifyGovernanceModel(variant((x) => (x.confluenceLinks = [{ ...page, viewersUpperBound: true }])));
    expect(definite.violations[0].conditional).toBe(false);
    expect(bounded.violations[0].conditional).toBe(true);
    expect(bounded.violations[0].description).toMatch(/upper bound/i);
  });
  it('still proves clean when even the upper bound of viewers is safe', () => {
    const m = variant((x) => (x.confluenceLinks = [{ pageId: 'p', title: 'P', attachedToConfidentialFlow: true, allowedGroups: ['approvers'], anonymousAccess: false, viewersUpperBound: true }]));
    expect(verifyGovernanceModel(m).certificate!.soundness).toBe('exact');
  });
});

describe('verification deadline', () => {
  it('abandons the search without a certificate once the deadline has passed', () => {
    const r = verifyGovernanceModel(loadBlueprint('clean'), { deadline: performance.now() - 1 });
    expect(r.complete).toBe(false);
    expect(r.certificate).toBeNull();
    expect(r.warnings.map((w) => w.code)).toContain('STATE_LIMIT');
  });
  it('does not change the certificate when the deadline is generous', () => {
    const m = loadBlueprint('clean');
    expect(verifyGovernanceModel(m, { deadline: performance.now() + 60_000 }).certificate).toEqual(verifyGovernanceModel(m).certificate);
  });
});
