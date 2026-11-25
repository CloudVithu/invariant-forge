import { describe, expect, it } from 'vitest';
import { buildQuotient, canTeammateAct, collectReferences } from '../src/engine/quotient';
import { any, byId, cleanModel, group, inGroup, inRole, largePopulation, user, variant } from './fixtures';

describe('collectReferences', () => {
  it('gathers groups, roles and accounts from every corner of the model', () => {
    const m = variant((x) => {
      x.permissionGrants.EDIT_ISSUES.push({ type: 'projectRole', parameter: 'editors' }, { type: 'user', parameter: 'dev-1' });
      x.confidentialSecurityHolders = [group('phi-readers')];
      byId(x.statuses, 'review').transitionAllowedGroupsOverride = ['override-group'];
      byId(x.transitions, 'approve').conditions = any(inGroup('g1, g2'), any(inRole('reviewers')));
      byId(x.transitions, 'deploy').validators = [inGroup('validator-group')];
      x.projects[0].requiredAuthorizedPaths[0].archetypeGroup = 'path-group';
      x.confluenceLinks = [
        { pageId: 'p', title: 'p', attachedToConfidentialFlow: true, allowedGroups: ['wiki-group'], anonymousAccess: false },
      ];
    });
    const refs = collectReferences(m);
    for (const g of ['devs', 'phi-readers', 'override-group', 'g1', 'g2', 'validator-group', 'path-group', 'wiki-group'])
      expect(refs.groups).toContain(g);
    expect(refs.roles).toEqual(['editors', 'reviewers']);
    expect(refs.accountIds).toEqual(['dev-1']);
  });
});

describe('buildQuotient', () => {
  it('merges users that differ only in unreferenced groups and roles', () => {
    const m = variant((x) => {
      x.users = [
        user('a', ['devs', 'chess-club']),
        user('b', ['book-club', 'devs'], { projectRoles: { CHG: ['unreferenced'] } }),
      ];
    });
    const q = buildQuotient(m);
    expect(q.archetypes).toHaveLength(1);
    expect(q.archetypes[0]).toMatchObject({ memberCount: 2, representative: { accountId: 'a' } });
  });

  it.each([
    ['contractor flag', { isExternalContractor: true }],
    ['clearance flag', { clearedForPhiAndFinancials: false }],
  ])('keeps users apart on the %s', (_name, extra) => {
    const m = variant((x) => (x.users = [user('a', ['devs']), user('b', ['devs'], extra)]));
    expect(buildQuotient(m).archetypes).toHaveLength(2);
  });

  it('treats an absent clearance as not cleared', () => {
    const m = variant((x) => {
      const bare = user('b', ['devs']);
      delete bare.clearedForPhiAndFinancials;
      x.users = [user('a', ['devs'], { clearedForPhiAndFinancials: false }), bare];
    });
    expect(buildQuotient(m).archetypes).toHaveLength(1);
  });

  it('splits on a referenced role per project', () => {
    const m = variant((x) => {
      x.permissionGrants.EDIT_ISSUES.push({ type: 'projectRole', parameter: 'lead' });
      x.projects.push({ ...x.projects[0], projectKey: 'OPS' });
      x.users = [
        user('a', [], { projectRoles: { CHG: ['lead'] } }),
        user('b', [], { projectRoles: { OPS: ['lead'] } }),
        user('c', [], { projectRoles: { ELSEWHERE: ['lead'] } }),
        user('d', []),
      ];
    });
    const q = buildQuotient(m);
    // ELSEWHERE is not in the model, so c and d are indistinguishable.
    expect(q.archetypes.map((a) => a.memberCount).sort()).toEqual([1, 1, 2]);
  });

  it('isolates a user named explicitly in a grant', () => {
    const m = variant((x) => {
      x.permissionGrants.EDIT_ISSUES.push({ type: 'user', parameter: 'a' });
      x.users = [user('a', ['devs']), user('b', ['devs']), user('c', ['devs'])];
    });
    expect(buildQuotient(m).archetypes.map((a) => a.memberCount).sort()).toEqual([1, 2]);
  });

  it('is deterministic under user reordering', () => {
    const m = cleanModel();
    const reversed = { ...m, users: [...m.users].reverse() };
    const key = (x: typeof m) => buildQuotient(x).archetypes.map((a) => [a.sig, a.memberCount, a.representative.accountId]);
    expect(key(m)).toEqual(key(reversed));
  });

  it('maps every user to its class', () => {
    const m = cleanModel();
    const q = buildQuotient(m);
    expect(q.archetypes.reduce((s, a) => s + a.memberCount, 0)).toBe(m.users.length);
    expect(q.archetypeOf('dev-2')).toBe(q.archetypeOf('dev-1'));
    expect(q.archetypeOf('con-1')).not.toBe(q.archetypeOf('dev-1'));
  });

  it('keeps the three smallest members as samples for teammate modelling', () => {
    const m = variant((x) => (x.users = ['d', 'b', 'a', 'c'].map((id) => user(id, ['devs']))));
    expect(buildQuotient(m).archetypes[0].sampleMembers.map((u) => u.accountId)).toEqual(['a', 'b', 'c']);
  });

  it('compresses 5,000 users into at most 10 archetypes in under 10 ms', () => {
    const m = { ...cleanModel(), users: largePopulation() };
    const times: number[] = [];
    let classes = 0;
    for (let i = 0; i < 9; i++) {
      const t = performance.now();
      classes = buildQuotient(m).archetypes.length;
      times.push(performance.now() - t);
    }
    expect(classes).toBe(10);
    times.sort((a, b) => a - b);
    expect(times[4]).toBeLessThan(10);
  });
});

describe('canTeammateAct', () => {
  const m = variant((x) => (x.users = [user('a', ['devs']), user('b', ['devs']), user('c', ['approvers'])]));
  const q = buildQuotient(m);
  const devs = q.archetypeOf('a')!;
  const approver = q.archetypeOf('c')!;
  it('is true for a second member of the same class', () => {
    expect(canTeammateAct(q.archetypes, devs, (a) => a === devs)).toBe(true);
  });
  it('is false when the only capable class is a singleton containing the actor', () => {
    expect(canTeammateAct(q.archetypes, approver, (a) => a === approver)).toBe(false);
  });
  it('is true when another class can act', () => {
    expect(canTeammateAct(q.archetypes, approver, (a) => a === devs)).toBe(true);
  });
});
