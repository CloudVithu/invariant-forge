/** Reading the current access of somebody the last scan missed. Anything doubtful must fail. */
import { describe, expect, it } from 'vitest';
import { loadMissingActor } from '../src/adapters/actorLookup';
import { PROJECT_LEAD_ROLE } from '../src/adapters/jiraCompiler';
import type { ProductApi } from '../src/adapters/productApi';
import type { GovernanceModel } from '../src/types/governance';
import { variant } from './fixtures';
import { mockApi } from './mockApi';

const ID = '712020:acc-new';
const naming = (...roles: string[]): GovernanceModel =>
  variant((m) => void roles.forEach((parameter) => m.permissionGrants.EDIT_ISSUES.push({ type: 'projectRole', parameter })));
const model = naming('member', 'builders');

const user = (extra: Record<string, unknown> = {}, groups: Array<Record<string, unknown>> = [{ name: 'devs', groupId: 'g-devs' }]) => ({
  accountId: ID,
  accountType: 'atlassian',
  active: true,
  groups: { size: groups.length, items: groups },
  ...extra,
});
const ROLE_LIST = { member: 'https://x/rest/api/3/project/1/role/1', builders: 'https://x/rest/api/3/project/1/role/2' };
type Routes = Parameters<typeof mockApi>[0];
const site = (overrides: Routes = {}) =>
  mockApi({
    'GET /rest/api/3/user': { body: user() },
    'GET /rest/api/3/user/groups': { body: [{ name: 'devs', groupId: 'g-devs' }] },
    'GET /rest/api/3/project/CHG/role': { body: ROLE_LIST },
    'GET /rest/api/3/project/CHG/role/1': { body: { actors: [{ actorUser: { accountId: ID } }, { actorUser: { accountId: 'somebody-else' } }] } },
    'GET /rest/api/3/project/CHG/role/2': { body: { actors: [{ actorGroup: { groupId: 'g-devs' } }] } },
    ...overrides,
  });
const load = (api: ProductApi = site(), m: GovernanceModel = model, limit?: number) => loadMissingActor(m, 'CHG', ID, api, limit);
/** Both of Jira's group lists, agreeing. */
const memberOf = (groups: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): Routes => ({
  'GET /rest/api/3/user': { body: user(extra, groups) },
  'GET /rest/api/3/user/groups': { body: groups },
});
const as = (extra: Record<string, unknown>, groups: string[] = ['devs']) => load(site(memberOf(groups.map((name) => ({ name, groupId: `g-${name}` })), extra)));

describe('loadMissingActor', () => {
  it('returns the person with roles held directly and through a group id', async () => {
    expect(await load()).toEqual({
      accountId: ID,
      displayName: ID,
      groups: ['devs'],
      projectRoles: { CHG: ['builders', 'member'] },
      isExternalContractor: false,
      clearedForPhiAndFinancials: true,
    });
  });
  it('matches a group actor by name when it has no id', async () => {
    const r = await load(site({ 'GET /rest/api/3/project/CHG/role/2': { body: { actors: [{ actorGroup: { name: 'devs' } }] } } }));
    expect(r.projectRoles.CHG).toContain('builders');
  });
  it('does not hold a role the project does not list, and does not ask for it', async () => {
    const api = site({ 'GET /rest/api/3/project/CHG/role': { body: { member: ROLE_LIST.member } } });
    expect((await load(api)).projectRoles.CHG).toEqual(['member']);
    expect(api.calls.some((c) => c.path.endsWith('/role/2'))).toBe(false);
  });
  it('reads no role when the model names none', async () => {
    const api = site();
    await load(api, naming());
    expect(api.calls.map((c) => c.path.split('?')[0])).toEqual(['/rest/api/3/user', '/rest/api/3/user/groups']);
  });
  it('reads the lead only when the model names the lead role', async () => {
    const api = site({ 'GET /rest/api/3/project/CHG': { body: { lead: { accountId: ID } } } });
    expect((await load(api, naming(PROJECT_LEAD_ROLE))).projectRoles.CHG).toEqual([PROJECT_LEAD_ROLE]);
    expect(api.calls.some((c) => c.path.includes('/role'))).toBe(false);
    const other = site({ 'GET /rest/api/3/project/CHG': { body: { lead: { accountId: 'x' } } } });
    expect((await load(other, naming(PROJECT_LEAD_ROLE))).projectRoles.CHG).toEqual([]);
    const unasked = site();
    await load(unasked);
    expect(unasked.calls.some((c) => c.path === '/rest/api/3/project/CHG')).toBe(false);
  });

  it('judges who is external the way the scan does', async () => {
    const external = async (extra: Record<string, unknown>, groups: string[]) => (await as(extra, groups)).isExternalContractor;
    expect(await external({ accountType: 'customer' }, ['administrators'])).toBe(true);
    expect(await external({}, ['vendor-x', 'jira-admins-acme'])).toBe(true);
    expect(await external({}, ['jira-guests-acme', 'jira-software-users-acme'])).toBe(true);
    expect(await external({}, ['jira-guests-acme', 'jira-admins-acme'])).toBe(false);
  });
  it('judges an external group the scan never saw', async () => {
    const r = await as({}, ['new-contractors']);
    expect(r).toMatchObject({ isExternalContractor: true, clearedForPhiAndFinancials: false });
  });

  it.each([[{ active: false }], [{ accountType: 'app' }], [{ accountType: 'something-new' }]])('refuses %j', async (extra) => {
    await expect(as(extra)).rejects.toThrow(/not an active person/);
  });
  it.each(['/rest/api/3/user', '/rest/api/3/user/groups', '/rest/api/3/project/CHG/role', '/rest/api/3/project/CHG/role/1', '/rest/api/3/project/CHG/role/2'])('fails when %s is refused', async (path) => {
    await expect(load(site({ [`GET ${path}`]: { status: 403 } }))).rejects.toThrow(/HTTP 403/);
  });
  it('fails when the lead cannot be read', async () => {
    await expect(load(site({ 'GET /rest/api/3/project/CHG': { status: 403 } }), naming(PROJECT_LEAD_ROLE))).rejects.toThrow(/HTTP 403/);
  });
  it('refuses part of the group list', async () => {
    await expect(load(site({ 'GET /rest/api/3/user': { body: user({ groups: { size: 3, items: [{ name: 'devs' }] } }) } }))).rejects.toThrow(/only part of your groups/);
  });
  it.each<[string, Array<Record<string, unknown>>]>([
    ['a group the first list lacks', [{ name: 'devs' }, { name: 'new-contractors' }]],
    ['one group fewer', []],
    ['another group', [{ name: 'other' }]],
  ])('fails when the second group list has %s', async (_name, second) => {
    await expect(load(site({ 'GET /rest/api/3/user/groups': { body: second } }))).rejects.toThrow(/two different group lists/);
  });
  it('accepts the two lists in any order', async () => {
    const api = site({ ...memberOf([{ name: 'b' }, { name: 'a' }]), 'GET /rest/api/3/user/groups': { body: [{ name: 'a' }, { name: 'b' }] } });
    expect((await load(api, naming())).groups).toEqual(['a', 'b']);
  });
  it.each<[string, unknown]>([
    ['not a list', {}],
    ['a group without a name', [{ groupId: 'g-devs' }]],
  ])('fails when the second group list is %s', async (_name, body) => {
    await expect(load(site({ 'GET /rest/api/3/user/groups': { body } }))).rejects.toThrow(/unexpected reply/);
  });
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['ids that are both null', { name: 'devs', groupId: null }, { name: 'other-group', groupId: null }],
    ['ids that are both empty', { name: 'devs', groupId: '' }, { name: 'other-group', groupId: '' }],
  ])('does not match a role through group %s', async (_name, mine, actorGroup) => {
    const api = site({ ...memberOf([mine]), 'GET /rest/api/3/project/CHG/role/2': { body: { actors: [{ actorGroup }] } } });
    expect((await load(api)).projectRoles.CHG).toEqual(['member']);
  });

  it.each<[string, Routes]>([
    ['no account type', { 'GET /rest/api/3/user': { body: user({ accountType: undefined }) } }],
    ['no active flag', { 'GET /rest/api/3/user': { body: user({ active: undefined }) } }],
    ['no group list', { 'GET /rest/api/3/user': { body: user({ groups: undefined }) } }],
    ['no group count', { 'GET /rest/api/3/user': { body: user({ groups: { items: [] } }) } }],
    ['a group without a name', { 'GET /rest/api/3/user': { body: user({}, [{ groupId: 'g' }]) } }],
    ['another account', { 'GET /rest/api/3/user': { body: user({ accountId: 'somebody-else' }) } }],
    ['an empty reply', { 'GET /rest/api/3/user': { body: null } }],
    ['a role list that is not an object', { 'GET /rest/api/3/project/CHG/role': { body: [] } }],
    ['a role address without a number', { 'GET /rest/api/3/project/CHG/role': { body: { member: 'https://x/role/abc' } } }],
    ['a role without actors', { 'GET /rest/api/3/project/CHG/role/1': { body: {} } }],
    ['a group actor with neither id nor name', { 'GET /rest/api/3/project/CHG/role/2': { body: { actors: [{ actorGroup: {} }] } } }],
    ['a person actor without an account', { 'GET /rest/api/3/project/CHG/role/1': { body: { actors: [{ actorUser: {} }] } } }],
    ['an actor of no known kind', { 'GET /rest/api/3/project/CHG/role/1': { body: { actors: [{ displayName: 'x' }] } } }],
  ])('fails on %s', async (_name, overrides) => {
    await expect(load(site(overrides))).rejects.toThrow(/unexpected reply/);
  });
  it('fails on a lead reply without a lead', async () => {
    await expect(load(site({ 'GET /rest/api/3/project/CHG': { body: {} } }), naming(PROJECT_LEAD_ROLE))).rejects.toThrow(/unexpected reply/);
  });
  it('refuses more than ten named roles without reading any', async () => {
    const api = site();
    await expect(load(api, naming(...Array.from({ length: 11 }, (_, i) => `role-${i}`)))).rejects.toThrow(/too many project roles/);
    expect(api.calls.some((c) => c.path.includes('/role'))).toBe(false);
  });
  it('gives up at the time limit', async () => {
    const silent: ProductApi = { requestJira: () => new Promise(() => {}), requestConfluence: () => new Promise(() => {}) };
    await expect(load(silent, model, 20)).rejects.toThrow(/took too long/);
  });
  it('never repeats what Jira or an error said', async () => {
    const said = async (api: ProductApi) => load(api).then(() => 'resolved', (e: Error) => e.message);
    const refused = await said(site({ 'GET /rest/api/3/user': { status: 403, body: { errorMessages: [`no access to ${ID} secret-body`] } } }));
    const thrown = await said({
      requestJira: async () => {
        throw new Error(`socket closed for ${ID} secret-body`);
      },
      requestConfluence: async () => {
        throw new Error('unused');
      },
    });
    // The request helper turns most errors into a reply, but passes a missing-consent error straight on.
    const passedOn = await said({
      requestJira: async () => {
        throw Object.assign(new Error(`consent needed for ${ID} secret-body`), { name: 'NEEDS_AUTHENTICATION_ERR' });
      },
      requestConfluence: async () => {
        throw new Error('unused');
      },
    });
    expect(passedOn).toBe('a Jira request failed');
    for (const text of [refused, thrown, passedOn]) {
      expect(text).not.toBe('resolved');
      expect(text).not.toContain(ID);
      expect(text).not.toContain('secret-body');
    }
  });
});
