import { describe, expect, it } from 'vitest';
import { doneReachability, synthesizeRepair, type RepairResult } from '../src/engine/cegarRepair';
import { brokenPaths, enumerateKnobs, isPathAuthorized, type CandidateKnob } from '../src/engine/knobs';
import { applyMutations, type Mutation } from '../src/engine/mutations';
import { verifyGovernanceModel } from '../src/engine/modelChecker';
import type { GovernanceModel } from '../src/types/governance';
import { all, any, byId, cleanModel, randomModel, seededRandom, group, inGroup, isApproverField, isAssignee, largePopulation, status, transition, user, variant } from './fixtures';

const kinds = (r: RepairResult) => r.selectedKnobs.map((k) => k.mutation.kind).sort();

/** Every guarantee a REPAIRED result claims, re-checked from scratch. */
function expectProven(model: GovernanceModel, r: RepairResult) {
  expect(r.status).toBe('REPAIRED');
  const patched = applyMutations(model, r.selectedKnobs.map((k) => k.mutation));
  expect(patched).toEqual(r.patchedModel);
  const check = verifyGovernanceModel(patched);
  expect(check.violations).toEqual([]);
  expect(check.certificate!.digest).toBe(r.finalVerification!.certificate!.digest);
  expect(r.optimalCost).toBe(r.selectedKnobs.reduce((s, k) => s + k.cost, 0));
  for (const [project, reachable] of Object.entries(doneReachability(patched))) expect(reachable, project).toBe(true);
  expect(r.iterations.length).toBeLessThanOrEqual(8);
}

const sodModel = () =>
  variant((x) => (byId(x.transitions, 'approve').conditions = any(inGroup('approvers'), isApproverField)));

const deadlockModel = () =>
  variant((x) => {
    x.statuses.push(status('hold', 'INDETERMINATE', { transitionAllowedGroupsOverride: ['breakglass'] }));
    x.transitions.push(
      transition('hold', 'review', 'hold', 'hold', inGroup('approvers')),
      transition('unhold', 'hold', 'review', 'unhold', inGroup('approvers')),
    );
  });

const phiModel = () =>
  variant((x) => {
    x.users.find((u) => u.accountId === 'con-1')!.groups = ['contractors'];
    x.confidentialSecurityHolders = [group('devs'), group('approvers'), group('release'), { type: 'assignee' }];
    byId(x.transitions, 'reopen').postFunctions.push('system:clear-security-level');
    x.confluenceLinks = [
      { pageId: 'p', title: 'Records', attachedToConfidentialFlow: true, allowedGroups: ['approvers', 'contractors'], anonymousAccess: true },
    ];
  });

const everything = () => {
  const m = phiModel();
  m.users.push(user('con-2', ['devs'], { isExternalContractor: true }));
  byId(m.transitions, 'approve').conditions = any(inGroup('approvers'), isApproverField);
  const d = deadlockModel();
  m.statuses.push(byId(d.statuses, 'hold'));
  m.transitions.push(byId(d.transitions, 'hold'), byId(d.transitions, 'unhold'));
  byId(m.transitions, 'deploy').postFunctions = [];
  byId(m.transitions, 'reopen').postFunctions = [];
  return m;
};

describe('applyMutations', () => {
  const apply = (m: GovernanceModel, ...mutations: Mutation[]) => applyMutations(m, mutations);
  it('never alters its input and shares the user list when users are untouched', () => {
    const m = sodModel();
    const before = structuredClone(m);
    const out = apply(m, { kind: 'lockStatusEditing', statusId: 'review' });
    expect(m).toEqual(before);
    expect(out.users).toBe(m.users);
    expect(byId(out.statuses, 'review').editable).toBe(false);
  });
  it('addresses sibling branches by their original position', () => {
    const m = variant((x) => (byId(x.transitions, 'approve').conditions = any(inGroup('a'), inGroup('b'), inGroup('c'))));
    const remove = (i: number): Mutation => ({ kind: 'removeConditionBranch', site: { transitionId: 'approve', root: 'condition', path: [i] } });
    expect(byId(apply(m, remove(0), remove(1)).transitions, 'approve').conditions).toEqual(any(inGroup('c')));
    expect(byId(apply(m, remove(1), remove(0)).transitions, 'approve').conditions).toEqual(any(inGroup('c')));
  });
  it('edits one branch only when two branches share a rule object', () => {
    const m = variant((x) => (byId(x.transitions, 'approve').conditions = any(isAssignee, isAssignee)));
    const out = apply(m, { kind: 'removeConditionBranch', site: { transitionId: 'approve', root: 'condition', path: [0] } });
    expect(byId(out.transitions, 'approve').conditions).toEqual(any(isAssignee));
  });
  it('refuses to empty a group, which would lift the guard', () => {
    const m = sodModel();
    const remove = (i: number): Mutation => ({ kind: 'removeConditionBranch', site: { transitionId: 'approve', root: 'condition', path: [i] } });
    expect(() => apply(m, remove(0), remove(1))).toThrow(/empty/);
  });
  it('refuses to empty the security level, which would switch it off', () => {
    const m = variant((x) => (x.confidentialSecurityHolders = [group('devs')]));
    expect(() => apply(m, { kind: 'removeSchemeHolder', scheme: 'CONFIDENTIAL', holder: group('devs') })).toThrow(/empty/);
  });
  it('removes memberships only from the named accounts', () => {
    const out = apply(cleanModel(), { kind: 'removeGroupMembership', group: 'devs', accountIds: ['con-1'] });
    expect(out.users.find((u) => u.accountId === 'con-1')!.groups).toEqual(['contractors']);
    expect(out.users.find((u) => u.accountId === 'dev-1')!.groups).toEqual(['devs']);
  });
  it('adds a group guard in front of the existing condition', () => {
    const out = apply(cleanModel(), { kind: 'addGroupGuard', transitionId: 'approve', group: 'release' });
    expect(byId(out.transitions, 'approve').conditions).toEqual(all(inGroup('approvers'), inGroup('release')));
  });
});

describe('blast radius', () => {
  const pool = (m: GovernanceModel) => enumerateKnobs(m);
  const knob = (m: GovernanceModel, test: (k: CandidateKnob) => boolean) => pool(m).find(test)!;

  it('charges base weight plus every required path the knob alone breaks, in every project', () => {
    const m = sodModel();
    m.projects.push({ ...m.projects[0], projectKey: 'OPS' });
    const revoke = knob(m, (k) => k.mutation.kind === 'removeSchemeHolder' && k.mutation.scheme === 'EDIT_ISSUES' && k.mutation.holder.parameter === 'devs');
    expect(revoke.naive).toBe(true);
    // Only the in-place edit path (weight 4) breaks, once per project.
    expect(revoke.brokenPaths.map((p) => [p.projectKey, p.weight])).toEqual([['CHG', 4], ['OPS', 4]]);
    expect(revoke.cost).toBe(revoke.baseEditWeight + 8);
    const surgical = knob(m, (k) => k.mutation.kind === 'removeConditionBranch');
    expect(surgical.brokenPaths).toEqual([]);
    expect(surgical.cost).toBeLessThan(revoke.cost);
  });
  it('prices a global TRANSITION_ISSUES revocation by the paths it kills', () => {
    const m = sodModel();
    const revoke = knob(m, (k) => k.mutation.kind === 'removeSchemeHolder' && k.mutation.scheme === 'TRANSITION_ISSUES' && k.mutation.holder.parameter === 'devs');
    expect(revoke.brokenPaths.map((p) => `${p.fromStatusId}>${p.toStatusId}`)).toEqual(['todo>review']);
  });
  it('counts a path as broken when one class of its members loses it, even if another keeps it', () => {
    const m = variant((x) => x.users.push(user('dual', ['devs', 'approvers'])));
    const after = applyMutations(m, [{ kind: 'removeSchemeHolder', scheme: 'TRANSITION_ISSUES', holder: group('devs') }]);
    expect(isPathAuthorized(after, 'CHG', { archetypeGroup: 'devs', fromStatusId: 'todo', toStatusId: 'review', weight: 1 })).toBe(true);
    expect(brokenPaths(m, after).map((p) => `${p.fromStatusId}>${p.toStatusId}`)).toEqual(['todo>review']);
  });
  it('does not count members who left the group, unless nobody capable is left in it', () => {
    const m = variant((x) => x.users.push(user('dual', ['devs', 'approvers'])));
    const leave = (...accountIds: string[]) => brokenPaths(m, applyMutations(m, [{ kind: 'removeGroupMembership', group: 'approvers', accountIds }]));
    expect(leave('dual')).toEqual([]);
    expect(leave('dual', 'app-1', 'app-2').map((p) => p.archetypeGroup)).toEqual(['approvers']);
  });
  it('evaluates direct, in-place and multi-step paths', () => {
    const m = cleanModel();
    const path = (archetypeGroup: string, fromStatusId: string, toStatusId: string) =>
      isPathAuthorized(m, 'CHG', { archetypeGroup, fromStatusId, toStatusId, weight: 1 });
    expect(path('devs', 'todo', 'review')).toBe(true);
    expect(path('approvers', 'todo', 'review')).toBe(false);
    expect(path('devs', 'todo', 'todo')).toBe(true);
    expect(path('release', 'todo', 'todo')).toBe(false);
    expect(path('release', 'todo', 'done')).toBe(false);
    expect(path('release', 'approved', 'todo')).toBe(true);
    expect(path('ghosts', 'todo', 'review')).toBe(false);
  });
  it('offers the concrete atomic mutations named in the specification', () => {
    const offered = new Set(pool(everything()).map((k) => k.mutation.kind));
    for (const kind of ['removeConditionBranch', 'tightenAnyToAll', 'addPostFunction', 'alignStatusOverride', 'removeSchemeHolder', 'restrictConfluencePage', 'lockStatusEditing', 'addGroupGuard'])
      expect(offered, kind).toContain(kind);
    const ids = pool(everything()).map((k) => k.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('synthesizeRepair', () => {
  it('returns an already compliant model untouched', () => {
    const r = synthesizeRepair(cleanModel());
    expect(r).toMatchObject({ status: 'ALREADY_COMPLIANT', optimalCost: 0, selectedKnobs: [] });
    expect(r.finalVerification!.certificate).not.toBeNull();
  });

  it('SOD + ESC: removes just the approver-field bypass', () => {
    const m = sodModel();
    const r = synthesizeRepair(m);
    expectProven(m, r);
    expect(kinds(r)).toEqual(['removeConditionBranch']);
    expect(r.optimalCost).toBe(1);
  });

  it('DLK: aligns the status override', () => {
    const m = deadlockModel();
    const r = synthesizeRepair(m);
    expectProven(m, r);
    expect(kinds(r)).toEqual(['alignStatusOverride']);
  });

  it('INT: adds the missing post functions', () => {
    const m = variant((x) => {
      byId(x.transitions, 'deploy').postFunctions = [];
      byId(x.transitions, 'reopen').postFunctions = [];
    });
    const r = synthesizeRepair(m);
    expectProven(m, r);
    expect(kinds(r)).toContain('addPostFunction');
  });

  it('PHI: drops the dynamic holder, keeps the level and closes the page', () => {
    const m = phiModel();
    const r = synthesizeRepair(m);
    expectProven(m, r);
    expect(kinds(r)).toEqual(['removePostFunction', 'removeSchemeHolder', 'restrictConfluencePage']);
    expect(r.patchedModel!.confluenceLinks[0]).toMatchObject({ anonymousAccess: false, allowedGroups: ['approvers'] });
  });

  it('dual-hatted user: repairs without touching the scheme', () => {
    const m = variant((x) => x.users.push(user('dual', ['devs', 'approvers'])));
    const r = synthesizeRepair(m);
    expectProven(m, r);
    expect(r.selectedKnobs.every((k) => !k.naive)).toBe(true);
  });

  it('all five classes at once, strictly cheaper than naive revocation', () => {
    const m = everything();
    const initial = verifyGovernanceModel(m);
    expect(new Set(initial.violations.map((v) => v.invariant)).size).toBe(5);
    const r = synthesizeRepair(m);
    expectProven(m, r);
    expect(r.comparison.naive.cost).toBeGreaterThan(r.optimalCost);
    expect(r.comparison.naive.disruption).toBeGreaterThan(r.comparison.optimal.disruption);
    expect(r.comparison.naive.residualViolations).toBeGreaterThan(0);
    expect(r.comparison.optimal.residualViolations).toBe(0);
    expect(r.comparison.optimal.repairs).toBe(true);
    if (r.comparison.greedy.repairs) expect(r.comparison.savingsVsGreedy).toBeGreaterThanOrEqual(0);
    else expect(r.comparison.savingsVsGreedy).toBeNull();
    expect(r.comparison.savingsVsNaive).toBe(r.comparison.naive.cost - r.optimalCost);
  });

  it('loops when the first patch uncovers a second route', () => {
    const m = variant((x) => {
      byId(x.transitions, 'approve').conditions = any(inGroup('approvers'), isApproverField, isAssignee);
    });
    const r = synthesizeRepair(m);
    expectProven(m, r);
    expect(r.iterations.length).toBeGreaterThan(1);
    expect(r.selectedKnobs.length).toBe(r.selectedKnobs.filter((k) => k.mutation.kind === 'removeConditionBranch').length);
    expect(r.selectedKnobs.length).toBe(2);
  });

  it('does not trade one violation for a deadlock', () => {
    // Removing the bypass leaves approvers only, and nobody is an approver.
    const m = sodModel();
    m.users = m.users.filter((u) => !u.groups.includes('approvers'));
    m.transitions = m.transitions.filter((t) => t.id !== 'reject');
    const r = synthesizeRepair(m);
    if (r.status === 'REPAIRED') expectProven(m, r);
    else {
      expect(r.status).toBe('INFEASIBLE');
      expect(r.patchedModel).toBeNull();
    }
  });

  it('reports INFEASIBLE rather than an unproven patch when no mutation can help', () => {
    const m = variant((x) => {
      x.statuses.push(status('limbo', 'INDETERMINATE'));
      x.transitions.push(transition('park', 'GLOBAL', 'limbo', 'hold'));
      x.transitions = x.transitions.map((t) => (t.id === 'park' ? { ...t, type: 'directed', fromStatusIds: ['todo'] } : t));
    });
    const r = synthesizeRepair(m, { knobFilter: (k) => k.mutation.kind === 'addPostFunction' });
    expect(r.status).toBe('INFEASIBLE');
    expect(r.patchedModel).toBeNull();
    expect(r.blocking.length).toBeGreaterThan(0);
  });

  it('rejects a cheaper, violation-free patch that strands issues in a loop short of DONE', () => {
    // Nobody is in the approver group, so deleting the field branch (cost 1) leaves review <-> todo
    // alive but DONE unreachable.
    const m = sodModel();
    m.users = m.users.filter((u) => !u.groups.includes('approvers'));
    byId(m.transitions, 'reject').conditions = inGroup('release');
    m.projects[0].requiredAuthorizedPaths = [];
    const cut = enumerateKnobs(m).find((k) => k.mutation.kind === 'removeConditionBranch' && k.label.includes('approver field'))!;
    const cheap = applyMutations(m, [cut.mutation]);
    expect(verifyGovernanceModel(cheap).violations).toEqual([]);
    expect(doneReachability(cheap)).toEqual({ CHG: false });

    const r = synthesizeRepair(m);
    expectProven(m, r);
    expect(r.optimalCost).toBeGreaterThan(cut.cost);
    expect(r.iterations.some((i) => i.strandedProjects.includes('CHG'))).toBe(true);
  });

  it('keeps every project able to reach DONE', () => {
    // Contractors hold deploy; the only non-contractor release manager must survive the repair.
    const m = variant((x) => {
      x.users.find((u) => u.accountId === 'con-1')!.groups = ['release', 'contractors'];
    });
    expectProven(m, synthesizeRepair(m));
  });

  it('compares against a greedy baseline that can be suboptimal but never better', () => {
    for (const m of [sodModel(), phiModel(), deadlockModel(), everything()]) {
      const r = synthesizeRepair(m);
      if (r.comparison.greedy.repairs) expect(r.comparison.greedy.cost).toBeGreaterThanOrEqual(r.optimalCost);
    }
  });

  it('gives the same answer every time', () => {
    const strip = (r: RepairResult) => ({ ids: r.selectedKnobs.map((k) => k.id), cost: r.optimalCost, n: r.iterations.length });
    expect(strip(synthesizeRepair(everything()))).toEqual(strip(synthesizeRepair(everything())));
  });

  it('result survives JSON serialisation for the resolver and Rovo actions', () => {
    const r = synthesizeRepair(sodModel());
    expect(JSON.parse(JSON.stringify(r)).selectedKnobs[0].id).toBe(r.selectedKnobs[0].id);
  });

  it('handles 5,000 users', () => {
    const m = sodModel();
    m.users = largePopulation();
    const r = synthesizeRepair(m);
    expectProven(m, r);
  });
});

describe('optimality against exhaustive search over the same knobs', () => {
  const cases: Array<[string, () => GovernanceModel]> = [
    ['sod', sodModel],
    ['deadlock', deadlockModel],
    ['phi', phiModel],
    [
      'two routes',
      () => variant((x) => (byId(x.transitions, 'approve').conditions = any(inGroup('approvers'), isApproverField, isAssignee))),
    ],
    [
      'override and condition must both be relaxed',
      () => {
        const m = deadlockModel();
        byId(m.transitions, 'unhold').conditions = all(inGroup('approvers'), inGroup('release'));
        return m;
      },
    ],
    ['dual hat', () => variant((x) => x.users.push(user('dual', ['devs', 'approvers'])))],
  ];
  it.each(cases)('%s', (_name, build) => {
    const model = build();
    const pool = enumerateKnobs(model);
    // A window of 11 knobs that always contains a real repair: the chosen ones plus the cheapest others.
    const chosen = synthesizeRepair(model);
    expect(chosen.status).toBe('REPAIRED');
    const chosenIds = new Set(chosen.selectedKnobs.map((k) => k.id));
    const rest = pool.filter((k) => !chosenIds.has(k.id)).sort((a, b) => a.cost - b.cost || (a.id < b.id ? -1 : 1));
    const window = [...chosen.selectedKnobs, ...rest].slice(0, 11);

    const cost = (ks: CandidateKnob[]) => ks.reduce((s, k) => s + k.cost, 0);
    let best = Infinity;
    for (let mask = 0; mask < 1 << window.length; mask++) {
      const subset = window.filter((_, j) => (mask >> j) & 1);
      if (cost(subset) >= best) continue;
      let patched: GovernanceModel;
      try {
        patched = applyMutations(model, subset.map((k) => k.mutation));
      } catch {
        continue;
      }
      if (verifyGovernanceModel(patched).violations.length > 0) continue;
      if (!Object.values(doneReachability(patched)).every(Boolean)) continue;
      best = cost(subset);
    }
    expect(chosen.optimalCost).toBe(best);
    const ids = new Set(window.map((k) => k.id));
    const restricted = synthesizeRepair(model, { knobFilter: (k) => ids.has(k.id) });
    expect(restricted.status).toBe('REPAIRED');
    expect(restricted.optimalCost).toBe(best);
  });
});

describe('random models: repair against exhaustive search', () => {
  /** Cheapest violation-free subset of the window, or null. */
  function exhaustive(model: GovernanceModel, window: CandidateKnob[]): number | null {
    let best: number | null = null;
    for (let mask = 0; mask < 1 << window.length; mask++) {
      const subset = window.filter((_, j) => (mask >> j) & 1);
      const cost = subset.reduce((s, k) => s + k.cost, 0);
      if (best !== null && cost >= best) continue;
      let patched: GovernanceModel;
      try {
        patched = applyMutations(model, subset.map((k) => k.mutation));
      } catch {
        continue;
      }
      if (verifyGovernanceModel(patched).violations.length > 0) continue;
      if (!Object.values(doneReachability(patched)).every(Boolean)) continue;
      best = cost;
    }
    return best;
  }

  it('agrees on feasibility and cost', () => {
    const tally = { feasible: 0, infeasible: 0, limit: 0, multi: 0 };
    // 53, 716 and 760 once exposed cuts (or a pool) that missed the optimum.
    for (const seed of [...Array.from({ length: 150 }, (_, i) => i), 716, 760]) {
      const model = randomModel(seed);
      const initial = verifyGovernanceModel(model);
      if (initial.violations.length === 0) continue;
      const full = synthesizeRepair(model, { maxRuntimeMs: 60_000 });
      const wanted = new Set(full.selectedKnobs.map((k) => k.id));
      const pool = enumerateKnobs(model);
      const rnd = seededRandom(seed * 31 + 7);
      const rest = pool.filter((k) => !wanted.has(k.id)).map((k) => ({ k, r: rnd() })).sort((a, b) => a.r - b.r).map((x) => x.k);
      const window = [...full.selectedKnobs, ...rest].slice(0, 7);
      const ids = new Set(window.map((k) => k.id));
      const r = synthesizeRepair(model, { knobFilter: (k) => ids.has(k.id), maxRuntimeMs: 60_000 });
      const expected = exhaustive(model, window);
      if (r.status === 'ITERATION_LIMIT') {
        tally.limit++;
        continue;
      }
      if (r.iterations.length > 1) tally.multi++;
      if (expected === null) {
        tally.infeasible++;
        expect(r.status, `seed ${seed}`).toBe('INFEASIBLE');
      } else {
        tally.feasible++;
        expect([r.status, r.optimalCost], `seed ${seed}`).toEqual(['REPAIRED', expected]);
        expectProven(model, r);
      }
    }
    expect(tally.feasible).toBeGreaterThan(15);
    expect(tally.infeasible).toBeGreaterThan(15);
    expect(tally.multi).toBeGreaterThan(5);
    expect(tally.limit).toBeLessThan(6);
  }, 300_000);
});
