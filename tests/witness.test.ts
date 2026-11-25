import { describe, expect, it } from 'vitest';
import { verifyGovernanceModel, type Violation } from '../src/engine/modelChecker';
import { isStuck, violationPersists } from '../src/engine/witness';
import type { GovernanceModel } from '../src/types/governance';
import { any, byId, cleanModel, group, inGroup, isApproverField, isAssignee, status, transition, variant } from './fixtures';

const find = (m: GovernanceModel, test: (v: Violation) => boolean) => verifyGovernanceModel(m).violations.find(test)!;

describe('violationPersists', () => {
  const bypass = () =>
    variant((x) => (byId(x.transitions, 'approve').conditions = any(inGroup('approvers'), isApproverField)));

  it('holds on the model that produced every violation', () => {
    const m = bypass();
    byId(m.transitions, 'reopen').postFunctions = [];
    m.confluenceLinks = [{ pageId: 'p', title: 'p', attachedToConfidentialFlow: true, allowedGroups: ['contractors'], anonymousAccess: false }];
    const r = verifyGovernanceModel(m);
    expect(r.violations.length).toBeGreaterThanOrEqual(5);
    for (const v of r.violations) expect(violationPersists(m, v), v.key).toBe(true);
  });
  it('fails once the branch the trace used is gone', () => {
    const m = bypass();
    const v = find(m, (x) => x.invariant === 'INV-SOD-01');
    const fixed = structuredClone(m);
    byId(fixed.transitions, 'approve').conditions = any(inGroup('approvers'));
    expect(violationPersists(fixed, v)).toBe(false);
  });
  it('survives an unrelated edit', () => {
    const m = bypass();
    const v = find(m, (x) => x.invariant === 'INV-SOD-01');
    const other = structuredClone(m);
    other.permissionGrants.ASSIGN_ISSUES = [];
    expect(violationPersists(other, v)).toBe(true);
  });
  it('fails when the acting user has been removed from the group they relied on', () => {
    const m = bypass();
    const v = find(m, (x) => x.invariant === 'INV-ESC-02');
    const fixed = structuredClone(m);
    fixed.users.find((u) => u.accountId === 'con-1')!.groups = ['contractors'];
    expect(violationPersists(fixed, v)).toBe(false);
  });
  it('integrity: fails after the missing post function is added', () => {
    const m = variant((x) => (byId(x.transitions, 'reopen').postFunctions = []));
    const v = find(m, (x) => x.invariant === 'INV-INT-05');
    expect(violationPersists(cleanModel(), v)).toBe(false);
  });
  it('admission: fails when that holder leaves the security level', () => {
    const m = variant((x) => {
      x.users.find((u) => u.accountId === 'con-1')!.groups = ['contractors'];
      x.confidentialSecurityHolders = [group('devs'), { type: 'assignee' }];
    });
    const v = find(m, (x) => x.invariant === 'INV-PHI-04');
    const fixed = structuredClone(m);
    fixed.confidentialSecurityHolders = [group('devs')];
    expect(violationPersists(m, v)).toBe(true);
    expect(violationPersists(fixed, v)).toBe(false);
  });
  it('deadlock: fails when the override is aligned', () => {
    const m = variant((x) => {
      x.statuses.push(status('hold', 'INDETERMINATE', { transitionAllowedGroupsOverride: ['nobody'] }));
      x.transitions.push(
        transition('hold', 'review', 'hold', 'hold', inGroup('approvers')),
        transition('unhold', 'hold', 'review', 'unhold', inGroup('approvers')),
      );
    });
    const v = find(m, (x) => x.invariant === 'INV-DLK-03');
    expect(violationPersists(m, v)).toBe(true);
    const fixed = structuredClone(m);
    byId(fixed.statuses, 'hold').transitionAllowedGroupsOverride = ['approvers'];
    expect(violationPersists(fixed, v)).toBe(false);
  });
});

describe('isStuck', () => {
  it('takes reassignment by others into account', () => {
    const m = variant((x) => {
      byId(x.transitions, 'approve').conditions = isAssignee;
      x.transitions = x.transitions.filter((t) => t.id !== 'reject');
    });
    const at = { statusId: 'review', assignee: null, approver: null, reporter: null, resolutionSet: false, securityActive: false };
    expect(isStuck(m, 'CHG', at)).toBe(false);
    byId(m.statuses, 'review').editable = false;
    expect(isStuck(m, 'CHG', at)).toBe(true);
  });
});
