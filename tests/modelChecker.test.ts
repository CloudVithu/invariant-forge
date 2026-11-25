import { describe, expect, it } from 'vitest';
import { CHECKED_INVARIANTS, verifyGovernanceModel, type InvariantId, type VerificationResult } from '../src/engine/modelChecker';
import { buildQuotient } from '../src/engine/quotient';
import { Tri, applyMove, evalMove } from '../src/engine/guardEval';
import type { GovernanceModel } from '../src/types/governance';
import { all, any, byId, cleanModel, group, inGroup, inRole, isApproverField, isAssignee, largePopulation, opaque, status, transition, user, variant } from './fixtures';

const of = (r: VerificationResult, id: InvariantId) => r.violations.filter((v) => v.invariant === id);
const ids = (r: VerificationResult) => [...new Set(r.violations.map((v) => v.invariant))].sort();

/** Approver picker can stand in for approver-group membership, and developers may edit the picker. */
const fieldBypass = () =>
  variant((x) => (byId(x.transitions, 'approve').conditions = any(inGroup('approvers'), isApproverField)));

/** Every step of every witness must be executable on the concrete model and end where it says. */
function expectWitnessesReplay(model: GovernanceModel, r: VerificationResult) {
  for (const v of r.violations) {
    if (!v.replay) continue;
    let s = v.replay.start;
    v.replay.moves.forEach((move, i) => {
      const actor = model.users.find((u) => u.accountId === move.actor)!;
      expect(evalMove(model, actor, v.replay!.projectKey, s, move), `${v.key} step ${i + 1}`).not.toBe(Tri.FALSE);
      s = applyMove(model, s, move);
    });
    expect(v.witness).toHaveLength(v.replay.moves.length);
  }
}

describe('clean models', () => {
  it('yields no violations, no warnings and an exact certificate', () => {
    const r = verifyGovernanceModel(cleanModel());
    expect(r.violations).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.complete).toBe(true);
    expect(r.certificate).toMatchObject({
      algorithm: 'SHA-256',
      verdict: 'UNSAT',
      soundness: 'exact',
      checkedInvariants: CHECKED_INVARIANTS,
      quotientClassCount: r.quotientClassCount,
      exploredProductStates: r.exploredProductStates,
    });
    expect(r.certificate!.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(r.exploredProductStates).toBeGreaterThan(10);
  });

  it('certificate is reproducible, key-order independent and model sensitive', () => {
    const digest = (m: GovernanceModel) => verifyGovernanceModel(m).certificate!.digest;
    const m = cleanModel();
    const reordered = Object.fromEntries(Object.entries(m).reverse()) as unknown as GovernanceModel;
    expect(digest(reordered)).toBe(digest(m));
    expect(digest({ ...m, title: 'x' })).not.toBe(digest(m));
  });

  it('certificate hashes exactly the documented payload', async () => {
    const { createHash } = await import('node:crypto');
    const { canonicalJson } = await import('../src/engine/ast');
    const m = cleanModel();
    const r = verifyGovernanceModel(m);
    const payload = canonicalJson({
      model: m,
      checkedInvariants: CHECKED_INVARIANTS,
      quotientClassCount: r.quotientClassCount,
      exploredProductStates: r.exploredProductStates,
    });
    expect(r.certificate!.digest).toBe(createHash('sha256').update(payload).digest('hex'));
  });

  it('stays clean with the security level on, an approver field and assignment in play', () => {
    const m = variant((x) => {
      x.users.find((u) => u.accountId === 'con-1')!.groups = ['contractors'];
      x.confidentialSecurityHolders = [group('devs'), group('approvers'), group('release')];
      byId(x.transitions, 'approve').conditions = all(inGroup('approvers'), isApproverField);
      byId(x.transitions, 'submit').conditions = all(inGroup('devs'), isAssignee);
      x.confluenceLinks = [
        { pageId: 'p1', title: 'Controls', attachedToConfidentialFlow: true, allowedGroups: ['approvers'], anonymousAccess: false },
        { pageId: 'p2', title: 'Public', attachedToConfidentialFlow: false, allowedGroups: [], anonymousAccess: true },
      ];
    });
    expect(verifyGovernanceModel(m).violations).toEqual([]);
  });

  it('issues no certificate when there is a violation', () => {
    expect(verifyGovernanceModel(fieldBypass()).certificate).toBeNull();
  });
});

describe('INV-SOD-01', () => {
  it('finds approver-field tampering with the shortest single-user trace', () => {
    const m = fieldBypass();
    const r = verifyGovernanceModel(m);
    const v = of(r, 'INV-SOD-01').find((x) => x.replay!.candidate === 'dev-1')!;
    expect(v.witness.map((s) => s.actionLabel)).toEqual([
      'create',
      expect.stringContaining('approver field'),
      'submit',
      'approve',
    ]);
    expect(new Set(v.replay!.moves.map((x) => x.actor))).toEqual(new Set(['dev-1']));
    expect(v.witness[3]).toMatchObject({
      stepIndex: 4,
      transitionId: 'approve',
      fromStatus: 'review',
      toStatus: 'approved',
      enablingClause: expect.stringContaining('named in the approver field'),
      stateSummary: expect.stringContaining('approver=self'),
    });
    expect(v.witness[3].archetypeId).toBe(buildQuotient(m).archetypeOf('dev-1')!.id);
    expect(v.teammateCanAct).toBe(true);
    expectWitnessesReplay(m, r);
  });

  it('finds static dual membership', () => {
    const r = verifyGovernanceModel(variant((x) => x.users.push(user('dual', ['devs', 'approvers']))));
    expect(of(r, 'INV-SOD-01').map((v) => v.replay!.candidate)).toEqual(['dual']);
  });

  it('is silent once no editable status lets anyone set the approver field', () => {
    const m = fieldBypass();
    m.statuses.forEach((s) => (s.editable = false));
    expect(of(verifyGovernanceModel(m), 'INV-SOD-01')).toEqual([]);
  });

  it('still finds the pair when the only order is approve first, resubmit later', () => {
    const m = variant((x) => {
      x.users.push(user('dual', ['devs', 'approvers']));
      x.transitions.push(transition('import', 'INITIAL', 'review', 'initiate', inGroup('approvers')));
      byId(x.transitions, 'submit').toStatusId = 'approved';
    });
    const v = of(verifyGovernanceModel(m), 'INV-SOD-01');
    expect(v.map((x) => x.subject.transitionId)).toEqual(['submit']);
    expect(v[0].witness.map((s) => s.transitionId)).toContain('approve');
  });

  it('says when no independent approver exists', () => {
    const m = variant((x) => {
      x.users = [user('dual', ['devs', 'approvers', 'release'])];
    });
    expect(of(verifyGovernanceModel(m), 'INV-SOD-01')[0].teammateCanAct).toBe(false);
  });
});

describe('INV-ESC-02', () => {
  it('finds a contractor approving through the approver field', () => {
    const m = fieldBypass();
    const r = verifyGovernanceModel(m);
    const v = of(r, 'INV-ESC-02');
    expect(v).toHaveLength(1);
    expect(v[0].replay!.candidate).toBe('con-1');
    expect(v[0].subject.transitionId).toBe('approve');
    expect(v[0].witness.at(-1)!.actorDisplay).toBe('con-1');
  });

  it('finds a contractor who can deploy, including when a colleague must first assign them', () => {
    const m = variant((x) => {
      x.users.find((u) => u.accountId === 'con-1')!.groups = ['contractors'];
      x.permissionGrants.TRANSITION_ISSUES.push({ type: 'assignee' });
      byId(x.transitions, 'deploy').conditions = any(inGroup('release'), isAssignee);
    });
    const r = verifyGovernanceModel(m);
    const v = of(r, 'INV-ESC-02');
    expect(v.map((x) => x.subject.transitionId)).toEqual(['deploy']);
    const assignStep = v[0].replay!.moves.find((x) => x.kind === 'assign')!;
    expect(assignStep).toMatchObject({ target: 'con-1' });
    expect(assignStep.actor).not.toBe('con-1');
    expectWitnessesReplay(m, r);
  });

  it('ignores contractors on non-sensitive transitions', () => {
    expect(of(verifyGovernanceModel(cleanModel()), 'INV-ESC-02')).toEqual([]);
  });
});

describe('INV-DLK-03', () => {
  const withHold = (edit: (m: GovernanceModel) => void = () => {}) =>
    variant((x) => {
      x.statuses.push(status('hold', 'INDETERMINATE', { transitionAllowedGroupsOverride: ['breakglass'] }));
      x.transitions.push(
        transition('hold', 'review', 'hold', 'hold', inGroup('approvers')),
        transition('unhold', 'hold', 'review', 'unhold', inGroup('approvers')),
      );
      edit(x);
    });

  it('finds a status whose override contradicts its outgoing guard, which WL008 cannot see', () => {
    const m = withHold();
    const r = verifyGovernanceModel(m);
    const v = of(r, 'INV-DLK-03');
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ subject: { statusId: 'hold' }, outDegree: 1, missedBySyntacticLinter: true });
    expect(v[0].witness.at(-1)!.toStatus).toBe('hold');
    expect(ids(r)).toEqual(['INV-DLK-03']);
  });

  it('is silent when somebody satisfies both sides', () => {
    const r = verifyGovernanceModel(withHold((x) => x.users.push(user('bg', ['breakglass', 'approvers']))));
    expect(of(r, 'INV-DLK-03')).toEqual([]);
  });

  it('marks a status with no outgoing transition as visible to a syntactic linter', () => {
    const m = withHold((x) => (x.transitions = x.transitions.filter((t) => t.id !== 'unhold')));
    expect(of(verifyGovernanceModel(m), 'INV-DLK-03')[0]).toMatchObject({ outDegree: 0, missedBySyntacticLinter: false });
  });

  it('does not count a self-loop as progress', () => {
    const m = withHold((x) => {
      byId(x.statuses, 'hold').transitionAllowedGroupsOverride = undefined;
      byId(x.transitions, 'unhold').toStatusId = 'hold';
    });
    expect(of(verifyGovernanceModel(m), 'INV-DLK-03')[0]).toMatchObject({ subject: { statusId: 'hold' }, outDegree: 0 });
  });

  it('does not report an unreachable deadlock', () => {
    const m = withHold((x) => (x.transitions = x.transitions.filter((t) => t.id !== 'hold')));
    expect(of(verifyGovernanceModel(m), 'INV-DLK-03')).toEqual([]);
  });

  it('finds a deadlock that depends on dynamic assignment, and clears it once someone can reassign', () => {
    const build = (editable: boolean) =>
      variant((x) => {
        byId(x.statuses, 'review').editable = editable;
        byId(x.transitions, 'submit').postFunctions = ['system:clear-assignee'];
        x.transitions = x.transitions.filter((t) => t.id !== 'reject');
        byId(x.transitions, 'approve').conditions = all(inGroup('approvers'), isAssignee);
      });
    expect(of(verifyGovernanceModel(build(false)), 'INV-DLK-03').map((v) => v.subject.statusId)).toEqual(['review']);
    expect(of(verifyGovernanceModel(build(true)), 'INV-DLK-03')).toEqual([]);
  });

  it('counts global transitions as a way out', () => {
    const m = withHold((x) => {
      byId(x.statuses, 'hold').transitionAllowedGroupsOverride = undefined;
      byId(x.transitions, 'unhold').conditions = inGroup('nobody');
      x.transitions.push(transition('cancel', 'GLOBAL', 'todo', 'standard', inGroup('devs')));
    });
    expect(of(verifyGovernanceModel(m), 'INV-DLK-03')).toEqual([]);
  });

  it('reports a workflow nobody can create an issue in, instead of a vacuous proof', () => {
    const r = verifyGovernanceModel(variant((x) => (byId(x.transitions, 'create').conditions = inGroup('nobody'))));
    expect(of(r, 'INV-DLK-03')[0].goal.kind).toBe('creationBlocked');
    expect(r.certificate).toBeNull();
  });
});

describe('INV-PHI-04', () => {
  const secured = (edit: (m: GovernanceModel) => void = () => {}) =>
    variant((x) => {
      x.confidentialSecurityHolders = [group('devs'), group('approvers'), group('release')];
      x.users.find((u) => u.accountId === 'con-1')!.groups = ['contractors'];
      edit(x);
    });

  it('finds a transition that drops the security level', () => {
    const m = secured((x) => byId(x.transitions, 'reopen').postFunctions.push('system:clear-security-level'));
    const r = verifyGovernanceModel(m);
    const v = of(r, 'INV-PHI-04');
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ subject: { transitionId: 'reopen' }, goal: { kind: 'securityDrop' } });
    expectWitnessesReplay(m, r);
  });

  it('accepts a transition that clears and immediately restores the level', () => {
    const m = secured((x) =>
      byId(x.transitions, 'reopen').postFunctions.push('system:clear-security-level', 'system:set-security-level'),
    );
    expect(of(verifyGovernanceModel(m), 'INV-PHI-04')).toEqual([]);
  });

  it.each([
    ['assignee', 'assign'],
    ['userCustomField', 'setApprover'],
  ] as const)('finds an uncleared user admitted through %s', (type, moveKind) => {
    const m = secured((x) => x.confidentialSecurityHolders.push({ type }));
    const r = verifyGovernanceModel(m);
    const v = of(r, 'INV-PHI-04');
    expect(v).toHaveLength(1);
    expect(v[0].replay!.candidate).toBe('con-1');
    expect(v[0].replay!.moves.at(-1)).toMatchObject({ kind: moveKind, target: 'con-1' });
    expectWitnessesReplay(m, r);
  });

  it('respects BROWSE_PROJECTS as the other half of the intersection', () => {
    const m = secured((x) => {
      x.confidentialSecurityHolders.push({ type: 'assignee' });
      x.permissionGrants.BROWSE_PROJECTS = [group('devs'), group('approvers'), group('release')];
    });
    expect(of(verifyGovernanceModel(m), 'INV-PHI-04')).toEqual([]);
  });

  it('finds static membership of an uncleared user', () => {
    const m = secured((x) => x.confidentialSecurityHolders.push(group('contractors')));
    expect(of(verifyGovernanceModel(m), 'INV-PHI-04')[0].goal).toMatchObject({ kind: 'admit', holder: 'group:contractors' });
  });

  it.each([
    ['anonymous access', { anonymousAccess: true, allowedGroups: ['approvers'] }, 1],
    ['an uncleared group', { anonymousAccess: false, allowedGroups: ['approvers', 'contractors'] }, 1],
    ['cleared groups only', { anonymousAccess: false, allowedGroups: ['approvers'] }, 0],
  ])('Confluence page with %s', (_name, page, count) => {
    const m = variant((x) => {
      x.confluenceLinks = [{ pageId: 'p', title: 'Ledger', attachedToConfidentialFlow: true, ...page }];
    });
    const v = of(verifyGovernanceModel(m), 'INV-PHI-04');
    expect(v).toHaveLength(count);
    if (count) expect(v[0]).toMatchObject({ subject: { pageId: 'p' }, goal: { kind: 'confluence' } });
  });

  it('warns rather than silently trusting an attached page with no groups listed', () => {
    const m = variant((x) => {
      x.confluenceLinks = [{ pageId: 'p', title: 'L', attachedToConfidentialFlow: true, allowedGroups: [], anonymousAccess: false }];
    });
    expect(verifyGovernanceModel(m).warnings.map((w) => w.code)).toEqual(['UNLISTED_CONFLUENCE_VIEWERS']);
  });
});

describe('INV-INT-05', () => {
  it('finds a DONE status reached without a resolution', () => {
    const v = of(verifyGovernanceModel(variant((x) => (byId(x.transitions, 'deploy').postFunctions = []))), 'INV-INT-05');
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ subject: { transitionId: 'deploy', statusId: 'done' }, goal: { mode: 'unresolvedDone' } });
  });
  it('finds a reopen that keeps the resolution, reported once at its origin', () => {
    const v = of(verifyGovernanceModel(variant((x) => (byId(x.transitions, 'reopen').postFunctions = []))), 'INV-INT-05');
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ subject: { transitionId: 'reopen', statusId: 'todo' }, goal: { mode: 'resolvedActive' } });
    expect(v[0].witness.map((s) => s.transitionId)).toEqual(['create', 'submit', 'approve', 'deploy', 'reopen']);
  });
});

describe('undecidable rules', () => {
  it('reports a possible violation as conditional and warns', () => {
    const m = variant((x) => (byId(x.transitions, 'approve').conditions = opaque));
    const r = verifyGovernanceModel(m);
    const v = of(r, 'INV-ESC-02')[0];
    expect(v.conditional).toBe(true);
    expect(r.warnings.map((w) => w.code)).toContain('UNDECIDABLE_RULE');
  });
  it('scopes the certificate when a decidable conjunct already secures the guard', () => {
    const m = variant((x) => (byId(x.transitions, 'approve').conditions = all(inGroup('approvers'), opaque)));
    const r = verifyGovernanceModel(m);
    expect(r.violations).toEqual([]);
    expect(r.certificate!.soundness).toBe('modulo-opaque-rules');
  });
  it('warns, without claiming a deadlock, when progress hangs on an undecidable rule', () => {
    const m = variant((x) => {
      byId(x.transitions, 'approve').conditions = all(inGroup('approvers'), opaque);
      x.transitions = x.transitions.filter((t) => t.id !== 'reject');
    });
    const r = verifyGovernanceModel(m);
    expect(of(r, 'INV-DLK-03')).toEqual([]);
    expect(r.warnings.some((w) => w.code === 'PROGRESS_UNDECIDABLE' && w.message.includes('review'))).toBe(true);
  });
  it('prefers nothing over a definite violation: decidable bypass is not conditional', () => {
    expect(of(verifyGovernanceModel(fieldBypass()), 'INV-SOD-01').every((v) => !v.conditional)).toBe(true);
  });
});

describe('project contexts', () => {
  it('attributes a role-based violation only to the projects where the role is held', () => {
    const m = variant((x) => {
      x.projects.push({ ...x.projects[0], projectKey: 'OPS' });
      byId(x.transitions, 'approve').conditions = any(inGroup('approvers'), inRole('signer'));
      x.users[0].projectRoles = { OPS: ['signer'] };
    });
    const v = of(verifyGovernanceModel(m), 'INV-SOD-01');
    expect(v).toHaveLength(1);
    expect(v[0].projectKeys).toEqual(['OPS']);
  });
  it('lists every affected project when the context is shared', () => {
    const m = fieldBypass();
    m.projects.push({ ...m.projects[0], projectKey: 'OPS' });
    expect(of(verifyGovernanceModel(m), 'INV-ESC-02')[0].projectKeys).toEqual(['CHG', 'OPS']);
  });
  it('warns when projects name different workflows', () => {
    const m = cleanModel();
    m.projects.push({ ...m.projects[0], projectKey: 'OPS', workflowId: 'other' });
    expect(verifyGovernanceModel(m).warnings.map((w) => w.code)).toEqual(['MULTIPLE_WORKFLOWS']);
  });
});

describe('guards against vacuous or unfinished proofs', () => {
  it.each([
    ['no users', (m: GovernanceModel) => (m.users = [])],
    ['no statuses', (m: GovernanceModel) => (m.statuses = [])],
    ['unknown target status', (m: GovernanceModel) => (m.transitions[1].toStatusId = 'ghost')],
    ['unknown source status', (m: GovernanceModel) => (m.transitions[1].fromStatusIds = ['ghost'])],
    ['duplicate account', (m: GovernanceModel) => m.users.push(m.users[0])],
    ['duplicate status', (m: GovernanceModel) => m.statuses.push(m.statuses[0])],
    ['duplicate transition', (m: GovernanceModel) => m.transitions.push(m.transitions[1])],
  ])('rejects a model with %s', (_name, edit) => {
    expect(() => verifyGovernanceModel(variant((m) => void edit(m)))).toThrow(/Invalid governance model/);
  });
  it('withholds the certificate when the state limit is hit', () => {
    const r = verifyGovernanceModel(cleanModel(), { maxStates: 3 });
    expect(r.complete).toBe(false);
    expect(r.certificate).toBeNull();
    expect(r.warnings.map((w) => w.code)).toContain('STATE_LIMIT');
  });
  it('warns when no approval is ever exercised', () => {
    const m = variant((x) => {
      byId(x.transitions, 'approve').conditions = inGroup('nobody');
    });
    expect(verifyGovernanceModel(m).warnings.map((w) => w.code)).toContain('VACUOUS_APPROVAL');
  });
  it('explores from the first TODO status when no initial transition is declared', () => {
    const m = fieldBypass();
    m.transitions = m.transitions.filter((t) => t.id !== 'create');
    const v = of(verifyGovernanceModel(m), 'INV-SOD-01')[0];
    expect(v.witness[0].fromStatus).toBe('todo');
  });
});

describe('quotient soundness at scale', () => {
  const flawed = () => {
    const m = fieldBypass();
    m.users = largePopulation();
    byId(m.transitions, 'reopen').postFunctions = [];
    return m;
  };
  /** Violations with archetypes replaced by signatures, so runs with different partitions compare. */
  const normalized = (m: GovernanceModel, r: VerificationResult) => {
    const q = buildQuotient(m);
    return [
      ...new Set(
        r.violations.map((v) =>
          JSON.stringify([
            v.invariant,
            v.goal,
            v.subject.archetypeId ? q.archetypeOf(v.replay!.candidate)!.sig : null,
            v.subject.statusId ?? null,
            v.subject.transitionId ?? null,
            v.witness.length,
          ]),
        ),
      ),
    ].sort();
  };

  it('5,000 users: checking every user individually gives the same verdicts as 10 archetypes', () => {
    const m = flawed();
    const quotiented = verifyGovernanceModel(m);
    const everyUser = verifyGovernanceModel(m, { candidates: 'all' });
    expect(quotiented.quotientClassCount).toBe(10);
    expect(quotiented.violations.length).toBeGreaterThan(5);
    expect(everyUser.exploredProductStates).toBeGreaterThan(100 * quotiented.exploredProductStates);
    expect(normalized(m, everyUser)).toEqual(normalized(m, quotiented));
  });

  it('small populations: fully unquotiented search (all candidates, all colleagues) agrees', () => {
    for (const size of [10, 14]) {
      const m = flawed();
      m.users = largePopulation(size);
      const full = verifyGovernanceModel(m, { candidates: 'all', environment: 'all' });
      expect(normalized(m, full)).toEqual(normalized(m, verifyGovernanceModel(m)));
    }
  });
});
