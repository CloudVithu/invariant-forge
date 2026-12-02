import { describe, expect, it } from 'vitest';
import {
  Tri,
  applyMove,
  describeHolder,
  canEditFields,
  evalCondition,
  evalTransition,
  explainTransition,
  factsFor,
  holdsPermission,
  initialIssueState,
  isVisible,
  type Facts,
} from '../src/engine/guardEval';
import { enumerateKnobs } from '../src/engine/knobs';
import type { ConditionNode, ConditionRule } from '../src/types/governance';
import { all, any, byId, cleanModel, group, inGroup, inRole, isApproverField, isAssignee, opaque, user, variant } from './fixtures';

const base = cleanModel();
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
const field = (name: string, value: string, comparator?: string): ConditionRule => ({
  kind: 'rule',
  ruleKey: 'system:value-field-condition',
  parameters: { field: name, value, ...(comparator ? { comparator } : {}) },
});
const perm = (permissionKey: string): ConditionRule => ({
  kind: 'rule',
  ruleKey: 'system:check-permission-validator',
  parameters: { permissionKey },
});

describe('evalCondition', () => {
  const cases: Array<[string, ConditionNode, Partial<Facts>, number]> = [
    ['group member', inGroup('devs'), {}, Tri.TRUE],
    ['group non-member', inGroup('approvers'), {}, Tri.FALSE],
    ['any listed group', inGroup('approvers, devs'), {}, Tri.TRUE],
    ['role held in this project', inRole('lead'), { user: user('x', [], { projectRoles: { CHG: ['lead'] } }) }, Tri.TRUE],
    ['role held elsewhere only', inRole('lead'), { user: user('x', [], { projectRoles: { OPS: ['lead'] } }) }, Tri.FALSE],
    ['assignee', isAssignee, { isAssignee: true }, Tri.TRUE],
    ['not assignee', isAssignee, {}, Tri.FALSE],
    ['approver field', isApproverField, { isApprover: true }, Tri.TRUE],
    ['opaque is unknown', opaque, {}, Tri.UNKNOWN],
    ['ALL with false wins over unknown', all(opaque, inGroup('approvers')), {}, Tri.FALSE],
    ['ALL of true and unknown', all(opaque, inGroup('devs')), {}, Tri.UNKNOWN],
    ['ANY with true wins over unknown', any(opaque, inGroup('devs')), {}, Tri.TRUE],
    ['ANY of false and unknown', any(opaque, inGroup('approvers')), {}, Tri.UNKNOWN],
    ['empty ALL is unrestricted', all(), {}, Tri.TRUE],
    ['empty ANY is unrestricted', any(), {}, Tri.TRUE],
    ['nested', all(any(inGroup('nope'), isAssignee), inGroup('devs')), { isAssignee: true }, Tri.TRUE],
    ['resolution empty', field('resolution', 'EMPTY'), {}, Tri.TRUE],
    ['resolution not empty', field('resolution', 'EMPTY', '!='), { resolutionSet: true }, Tri.TRUE],
    ['specific resolution while unset', field('resolution', 'Done'), {}, Tri.FALSE],
    ['specific resolution while set', field('resolution', 'Done'), { resolutionSet: true }, Tri.UNKNOWN],
    ['assignee empty', field('assignee', 'EMPTY'), { assigneeEmpty: false }, Tri.FALSE],
    ['security empty', field('security', 'EMPTY'), { securityActive: true }, Tri.FALSE],
    ['unmodeled field', field('customfield_10001', 'High'), {}, Tri.UNKNOWN],
    ['permission held', perm('TRANSITION_ISSUES'), {}, Tri.TRUE],
    ['permission missing', perm('EDIT_ISSUES'), { user: user('x', ['release']) }, Tri.FALSE],
    ['unmodeled permission', perm('DELETE_ISSUES'), {}, Tri.UNKNOWN],
  ];
  it.each(cases)('%s', (_name, node, over, expected) => {
    expect(evalCondition(base, node, facts(over))).toBe(expected);
  });
});

describe('effective permissions', () => {
  it('matches each dynamic holder only through its own relation', () => {
    for (const [type, flag] of [
      ['assignee', 'isAssignee'],
      ['reporter', 'isReporter'],
      ['userCustomField', 'isApprover'],
    ] as const) {
      const m = variant((x) => (x.permissionGrants.EDIT_ISSUES = [{ type }]));
      expect(holdsPermission(m, 'EDIT_ISSUES', facts())).toBe(false);
      expect(holdsPermission(m, 'EDIT_ISSUES', facts({ [flag]: true }))).toBe(true);
    }
  });
  it('matches an explicit account', () => {
    const m = variant((x) => (x.permissionGrants.EDIT_ISSUES = [{ type: 'user', parameter: 'x' }]));
    expect(holdsPermission(m, 'EDIT_ISSUES', facts())).toBe(true);
    expect(holdsPermission(m, 'EDIT_ISSUES', facts({ user: user('y', []) }))).toBe(false);
  });
  it('denies every permission to someone outside an active security level', () => {
    const m = variant((x) => (x.confidentialSecurityHolders = [group('approvers')]));
    expect(isVisible(m, facts({ securityActive: true }))).toBe(false);
    expect(holdsPermission(m, 'TRANSITION_ISSUES', facts({ securityActive: true }))).toBe(false);
    expect(holdsPermission(m, 'TRANSITION_ISSUES', facts({ securityActive: false }))).toBe(true);
  });
  it('denies permissions without BROWSE_PROJECTS', () => {
    const m = variant((x) => (x.permissionGrants.BROWSE_PROJECTS = [group('approvers')]));
    expect(holdsPermission(m, 'TRANSITION_ISSUES', facts())).toBe(false);
  });
  it('gates field edits on the status being editable', () => {
    expect(canEditFields(base, facts({ statusId: 'todo' }))).toBe(true);
    expect(canEditFields(base, facts({ statusId: 'approved' }))).toBe(false);
  });
});

describe('evalTransition', () => {
  const submit = byId(base.transitions, 'submit');
  it('requires permission, condition and validators together', () => {
    expect(evalTransition(base, submit, facts())).toBe(Tri.TRUE);
    expect(evalTransition(base, submit, facts({ user: user('x', ['approvers']) }))).toBe(Tri.FALSE);
    expect(evalTransition(base, { ...submit, validators: [inGroup('approvers')] }, facts())).toBe(Tri.FALSE);
    expect(evalTransition(base, { ...submit, validators: [opaque] }, facts())).toBe(Tri.UNKNOWN);
  });
  it('applies the status transition-group override', () => {
    const m = variant((x) => (byId(x.statuses, 'todo').transitionAllowedGroupsOverride = ['release']));
    expect(evalTransition(m, submit, facts())).toBe(Tri.FALSE);
  });
  it('treats an empty override as allowing nobody', () => {
    const m = variant((x) => (byId(x.statuses, 'todo').transitionAllowedGroupsOverride = []));
    expect(evalTransition(m, submit, facts())).toBe(Tri.FALSE);
  });
  it('does not ask for TRANSITION_ISSUES on creation', () => {
    const m = variant((x) => (x.permissionGrants.TRANSITION_ISSUES = []));
    expect(evalTransition(m, byId(m.transitions, 'create'), facts({ statusId: '' }))).toBe(Tri.TRUE);
  });
});

describe('explainTransition', () => {
  it('names the permission holder and the ANY branch that let the actor through', () => {
    const t = { ...byId(base.transitions, 'approve'), conditions: any(inGroup('approvers'), isApproverField) };
    const e = explainTransition(base, t, facts({ statusId: 'review', isApprover: true }));
    expect(e.result).toBe(Tri.TRUE);
    expect(e.clause).toContain('TRANSITION_ISSUES via group devs');
    expect(e.clause).toContain('named in the approver field');
    expect(e.clause).not.toContain('member of approvers');
  });
  it('restricting to a derivation ignores other ways to satisfy the guard', () => {
    const t = { ...byId(base.transitions, 'approve'), conditions: any(inGroup('approvers'), isApproverField) };
    const f = facts({ statusId: 'review', isApprover: true, user: user('x', ['devs', 'approvers']) });
    const viaField = explainTransition(base, t, facts({ statusId: 'review', isApprover: true })).derivation;
    expect(evalTransition(base, t, f, viaField)).toBe(Tri.TRUE);
    const without = { ...t, conditions: any(inGroup('approvers')) };
    expect(evalTransition(base, without, f)).toBe(Tri.TRUE);
    expect(evalTransition(base, without, f, viaField)).toBe(Tri.FALSE);
  });
});

describe('derivations pin the membership that was used', () => {
  const t = { ...byId(base.transitions, 'submit'), conditions: inGroup('devs, approvers') };
  const both = user('x', ['devs', 'approvers']);
  it('for a multi-group condition', () => {
    const { derivation } = explainTransition(base, t, facts({ user: both }));
    expect(evalTransition(base, t, facts({ user: both }), derivation)).toBe(Tri.TRUE);
    const f = facts({ user: user('x', ['approvers']) });
    const m = variant((x) => (x.permissionGrants.TRANSITION_ISSUES = [{ type: 'anyone' }]));
    const viaDevs = explainTransition(m, t, facts({ user: both })).derivation;
    expect(evalTransition(m, t, f)).toBe(Tri.TRUE);
    expect(evalTransition(m, t, f, viaDevs)).toBe(Tri.FALSE);
  });
  it('for a status override', () => {
    const m = variant((x) => {
      x.permissionGrants.TRANSITION_ISSUES = [{ type: 'anyone' }];
      byId(x.statuses, 'todo').transitionAllowedGroupsOverride = ['devs', 'approvers'];
    });
    const open = { ...t, conditions: undefined };
    const viaDevs = explainTransition(m, open, facts({ user: both })).derivation;
    const f = facts({ user: user('x', ['approvers']) });
    expect(evalTransition(m, open, f)).toBe(Tri.TRUE);
    expect(evalTransition(m, open, f, viaDevs)).toBe(Tri.FALSE);
    const lifted = variant((x) => (x.permissionGrants.TRANSITION_ISSUES = [{ type: 'anyone' }]));
    expect(evalTransition(lifted, open, f, viaDevs)).toBe(Tri.TRUE);
  });
});

describe('applyMove', () => {
  const start = () => ({ ...initialIssueState(base), statusId: 'todo' });
  it('runs post functions in order', () => {
    const t = { ...byId(base.transitions, 'submit') };
    t.postFunctions = ['system:assign-to-current-user', 'system:set-resolution', 'system:clear-resolution'];
    const m = variant((x) => (x.transitions = [t]));
    const next = applyMove(m, start(), { kind: 'transition', actor: 'dev-1', transitionId: 'submit' });
    expect(next).toMatchObject({ statusId: 'review', assignee: 'dev-1', resolutionSet: false });
  });
  it('records the creator as reporter', () => {
    const next = applyMove(base, initialIssueState(base), { kind: 'transition', actor: 'dev-1', transitionId: 'create' });
    expect(next).toMatchObject({ statusId: 'todo', reporter: 'dev-1' });
  });
  it('sets and clears fields', () => {
    const a = applyMove(base, start(), { kind: 'setApprover', actor: 'dev-1', target: 'dev-2' });
    expect(a.approver).toBe('dev-2');
    const b = applyMove(base, { ...start(), assignee: 'dev-1' }, { kind: 'assign', actor: 'dev-1', target: null });
    expect(b.assignee).toBeNull();
  });
  it('ignores security post functions when no security level is configured', () => {
    const m = variant((x) => (byId(x.transitions, 'submit').postFunctions = ['system:set-security-level']));
    expect(applyMove(m, start(), { kind: 'transition', actor: 'dev-1', transitionId: 'submit' }).securityActive).toBe(false);
  });
  it('derives facts from the concrete state', () => {
    const f = factsFor(user('dev-1', []), 'CHG', { ...start(), assignee: 'dev-1', approver: 'dev-2', reporter: 'dev-1' });
    expect(f).toMatchObject({ isAssignee: true, isApprover: false, isReporter: true, assigneeEmpty: false, approverEmpty: false });
  });
});

describe('an open grant is described for the person reading it', () => {
  // In Jira, "Anyone" can mean the public. The app counts every licensed user, so it says that.
  const open = variant((x) => (x.permissionGrants.TRANSITION_ISSUES = [{ type: 'anyone' }]));
  it('names who it covers', () => {
    expect(describeHolder({ type: 'anyone' })).toBe('every licensed user');
  });
  it('says so in the reason a step is allowed', () => {
    const e = explainTransition(open, { ...byId(open.transitions, 'submit'), conditions: undefined }, facts());
    expect(e.clause).toContain('TRANSITION_ISSUES via every licensed user');
    expect(e.clause).not.toMatch(/\banyone\b/);
  });
  it('says so in the repairs it offers', () => {
    const labels = enumerateKnobs(open).map((k) => k.label);
    expect(labels).toContain('Revoke TRANSITION_ISSUES from every licensed user');
    expect(labels.join('\n')).not.toMatch(/\banyone\b/);
  });
});
