import { describe, expect, it, vi } from 'vitest';
import { buildJiraPatchPreviewAndApply } from '../src/adapters/jiraPatch';
import { scanLiveJiraGovernance } from '../src/adapters/jiraScan';
import { synthesizeRepair } from '../src/engine/cegarRepair';
import { enumerateKnobs } from '../src/engine/knobs';
import { verifyGovernanceModel } from '../src/engine/modelChecker';
import { buildQuotient } from '../src/engine/quotient';
import { decideTransition, storeKeys, type ModelStore } from '../src/services/actions';
import type { GovernanceModel, PrincipalUser } from '../src/types/governance';
import { certificateDocument } from '../ui/lib/certificate';
import { peopleSummary } from '../ui/lib/format';
import { byId, cleanModel, inGroup, user, variant } from './fixtures';
import { page } from './mockApi';
import { GROUP_IDS, MEMBERS, liveWorkflow, mockSite, permissionScheme, type SiteOptions } from './jiraFixtures';

// ---------------------------------------------------------------------------------------------------
// The checking engine
// ---------------------------------------------------------------------------------------------------

const alice = user('alice', ['devs']);
const bot = user('bot', ['devs'], { displayName: 'Build Bot', kind: 'app' });
const reader = user('doc-reader', ['devs'], { kind: 'page-reader' });

/** Every grant open, no conditions: whoever is listed can submit and approve the same item. */
const open = (users: PrincipalUser[], edit: (m: GovernanceModel) => void = () => {}) =>
  variant((m) => {
    m.users = users;
    for (const key of Object.keys(m.permissionGrants) as Array<keyof typeof m.permissionGrants>) m.permissionGrants[key] = [{ type: 'anyone' }];
    for (const t of m.transitions) delete t.conditions;
    m.projects[0].requiredAuthorizedPaths = [];
    edit(m);
  });
const brokenBy = (m: GovernanceModel) => {
  const q = buildQuotient(m);
  const byClass = new Map(q.archetypes.map((a) => [a.id, a.representative.accountId]));
  return verifyGovernanceModel(m).violations.filter((v) => v.subject.archetypeId).map((v) => `${v.invariant}:${byClass.get(v.subject.archetypeId!)}`).sort();
};
const stuck = (m: GovernanceModel) => verifyGovernanceModel(m).violations.filter((v) => v.invariant === 'INV-DLK-03').map((v) => v.subject.statusId);
/** Only members of the group "bots" may move work out of review. */
const onlyBotsLeaveReview = (other: PrincipalUser) =>
  open([alice, other], (m) => {
    for (const id of ['approve', 'reject']) byId(m.transitions, id).conditions = inGroup('bots');
  });

describe('apps and page readers in the checking engine', () => {
  it('never puts an app or a page reader in the same class as a person with identical access', () => {
    const q = buildQuotient(open([alice, bot, reader]));
    expect(new Set([q.archetypeOf('alice')!.sig, q.archetypeOf('bot')!.sig, q.archetypeOf('doc-reader')!.sig]).size).toBe(3);
  });
  it('keeps the class signatures of a model without apps or readers as they were', () => {
    const plain = buildQuotient(cleanModel()).archetypes.map((a) => a.sig);
    const withBot = buildQuotient(variant((m) => void m.users.push(bot))).archetypes.map((a) => a.sig);
    expect(withBot.every((sig) => sig.length === plain[0].length + 1)).toBe(true);
  });
  it('reports a person as breaking a rule, never an app or a page reader', () => {
    expect(brokenBy(open([alice, bot, reader]))).toEqual(['INV-SOD-01:alice']);
    expect(brokenBy(open([bot, reader]))).toEqual([]);
  });
  it('still lets an app keep work moving', () => {
    const botInGroup = { ...bot, groups: ['bots'] };
    expect(stuck(onlyBotsLeaveReview(botInGroup))).toEqual([]);
  });
  it('does not let a page reader keep work moving', () => {
    expect(stuck(onlyBotsLeaveReview({ ...reader, groups: ['bots'] }))).toContain('review');
  });
  it('finds stuck work and unset resolution even when only apps could ever work here', () => {
    const noPeople = open([bot], (m) => void (byId(m.transitions, 'deploy').postFunctions = []));
    expect(verifyGovernanceModel(noPeople).violations.map((v) => v.invariant)).toContain('INV-INT-05');
  });
  it('gives the same findings when every user is checked instead of one per class', () => {
    const m = open([alice, user('bob', ['approvers']), bot, { ...bot, accountId: 'bot-2' }, reader], (x) => void (byId(x.transitions, 'approve').conditions = inGroup('approvers')));
    const keys = (r: ReturnType<typeof verifyGovernanceModel>) => [...new Set(r.violations.map((v) => `${v.invariant}:${v.subject.transitionId ?? v.subject.statusId}`))].sort();
    expect(keys(verifyGovernanceModel(m, { candidates: 'all', environment: 'all' }))).toEqual(keys(verifyGovernanceModel(m)));
  });
  it('does not count an external app or page reader as somebody external to test', () => {
    const externals = variant((m) => {
      m.users = m.users.filter((u) => !u.isExternalContractor);
      m.users.push({ ...bot, isExternalContractor: true }, { ...reader, isExternalContractor: true });
    });
    expect(verifyGovernanceModel(externals).emptyChecks.find((e) => e.invariant === 'INV-ESC-02')?.reason).toBe('Nobody read into this model is identified as external.');
  });
  it('names the apps it did not report, and says their automation is not checked', () => {
    const warning = verifyGovernanceModel(open([alice, bot, { ...bot, accountId: 'b2', displayName: 'Chat App' }])).warnings.find((w) => w.code === 'APPS_NOT_REPORTED');
    expect(warning?.message).toBe(
      '2 app accounts have access here (Build Bot, Chat App). They count when checking whether work can move, but are not reported as people who could break a rule. Whether an app\'s own automation could misuse a step is not checked.',
    );
    expect(verifyGovernanceModel(cleanModel()).warnings.map((w) => w.code)).not.toContain('APPS_NOT_REPORTED');
  });
  it('shortens a long list of app names', () => {
    const many = Array.from({ length: 15 }, (_, n) => ({ ...bot, accountId: `b${n}`, displayName: `App ${String(n).padStart(2, '0')}` }));
    expect(verifyGovernanceModel(open([alice, ...many])).warnings.find((w) => w.code === 'APPS_NOT_REPORTED')?.message).toContain('App 11 and 3 more)');
  });
  it('never offers to take a page reader out of a group as a repair', () => {
    const m = open([alice, { ...reader, groups: ['approvers'] }], (x) => void (byId(x.transitions, 'approve').conditions = inGroup('approvers')));
    const offered = enumerateKnobs(m).flatMap((k) => (k.mutation.kind === 'removeGroupMembership' ? k.mutation.accountIds : []));
    expect(offered).not.toContain('doc-reader');
  });
});

// ---------------------------------------------------------------------------------------------------
// The run-time validator
// ---------------------------------------------------------------------------------------------------

describe('the validator with labelled accounts', () => {
  const memory = (model: GovernanceModel): ModelStore => ({ get: async (k) => (k === storeKeys.live('CHG') ? (structuredClone(model) as any) : undefined), set: async () => {}, delete: async () => {} });
  const request = (actorAccountId: string) => ({ issueKey: 'CHG-1', projectKey: 'CHG', fromStatusId: 'review', toStatusId: 'approved', actorAccountId });
  const history = async () => ({ creatorAccountId: 'zed', statusId: 'review', complete: true, statusChanges: [{ authorAccountId: 'zed', authorDisplayName: 'z', fromStatusId: 'todo', toStatusId: 'review', at: '2026-11-29T05:00:00.000+0000' }] });
  const model = () => open([alice, bot, reader]);

  it('looks up somebody listed only as a page reader, as it does anybody the scan missed', async () => {
    const loader = vi.fn(async () => user('doc-reader', ['devs']));
    expect(await decideTransition(memory(model()), request('doc-reader'), history, undefined, loader)).toEqual({ result: true });
    expect(loader).toHaveBeenCalledOnce();
  });
  it('blocks that page reader when the lookup fails', async () => {
    const loader = async () => { throw new Error('boom'); };
    const decision = await decideTransition(memory(model()), request('doc-reader'), history, undefined, loader);
    expect(decision.result).toBe(false);
    expect(decision.errorMessage).toContain('was not in the last scan');
  });
  it('judges a listed app from the scan, without a lookup', async () => {
    const loader = vi.fn();
    expect(await decideTransition(memory(model()), request('bot'), history, undefined, loader)).toEqual({ result: true });
    expect(loader).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------------------------------

type Account = { accountType?: string; displayName?: string; status?: number };
const userRoute = (accounts: Record<string, Account> = {}) => ({
  'GET /rest/api/3/user': (_c: unknown, url: URL) => {
    const accountId = url.searchParams.get('accountId')!;
    const a = accounts[accountId] ?? {};
    return a.status ? { status: a.status } : { body: { accountId, accountType: a.accountType ?? 'atlassian', displayName: a.displayName ?? `Name of ${accountId}`, active: true } };
  },
});
/** The Developers role holds the devs group plus the given accounts directly; a grant also names `named`. */
const roleSite = (direct: string[], accounts: Record<string, Account> = {}, extra: SiteOptions & { named?: string[] } = {}) => {
  const scheme: any = permissionScheme();
  for (const accountId of extra.named ?? []) scheme.permissions.push({ id: 700 + scheme.permissions.length, permission: 'BROWSE_PROJECTS', holder: { type: 'user', parameter: accountId, value: accountId } });
  const actors = [
    { type: 'atlassian-group-role-actor', actorGroup: { name: 'devs', groupId: 'gid-devs' } },
    ...direct.map((accountId) => ({ type: 'atlassian-user-role-actor', actorUser: { accountId } })),
  ];
  const role = { body: { id: 10002, name: 'Developers', actors } };
  return mockSite({ ...extra, scheme, overrides: { 'GET /rest/api/3/project/FIN/role/10002': role, 'GET /rest/api/3/project/FIN2/role/10002': role, ...userRoute(accounts), ...extra.overrides } });
};
const person = (m: GovernanceModel, id: string) => m.users.find((u) => u.accountId === id);
const lookedUp = (site: ReturnType<typeof mockSite>) => site.calls.filter((c) => c.path.startsWith('/rest/api/3/user?')).map((c) => new URL(c.path, 'https://x').searchParams.get('accountId'));
const scan = (site: ReturnType<typeof mockSite>, options: { scannedBy?: string; confluencePageIds?: string[] } = {}) => scanLiveJiraGovernance({ projectKeys: ['FIN'], ...options }, site);

describe('what the scan records about each account', () => {
  it('marks an app held directly by a role, and uses its name', async () => {
    const { model } = await scan(roleSite(['acc-app'], { 'acc-app': { accountType: 'app', displayName: 'Chat App' } }));
    expect(person(model, 'acc-app')).toMatchObject({ kind: 'app', displayName: 'Chat App' });
  });
  it('does the same for an account a permission names directly, replacing the raw id', async () => {
    const { model } = await scan(roleSite([], { '712020:raw': { accountType: 'app', displayName: 'Hidden App' } }, { named: ['712020:raw'] }));
    expect(person(model, '712020:raw')).toMatchObject({ kind: 'app', displayName: 'Hidden App' });
  });
  it('leaves a person unlabelled and treats a portal customer as external', async () => {
    const { model } = await scan(roleSite(['acc-human', 'acc-portal'], { 'acc-portal': { accountType: 'customer' } }));
    expect(person(model, 'acc-human')!.kind).toBeUndefined();
    expect(person(model, 'acc-portal')).toMatchObject({ isExternalContractor: true });
    expect(person(model, 'acc-portal')!.kind).toBeUndefined();
  });
  it('does not look up anybody a group listing already described', async () => {
    const site = roleSite(['acc-human', 'acc-dev-1']);
    await scan(site);
    expect(lookedUp(site)).toEqual(['acc-human']);
  });
  it.each([
    ['the lookup is refused', { status: 403 }],
    ['Jira calls the type unknown', { accountType: 'unknown' }],
    ['Jira sends no type', { accountType: '' }],
  ])('checks the account as a person, with a warning, when %s', async (_case, account) => {
    const { model, warnings } = await scan(roleSite(['acc-odd'], { 'acc-odd': account }));
    expect(person(model, 'acc-odd')!.kind).toBeUndefined();
    expect(warnings.join('\n')).toContain("1 account's type could not be confirmed, so it is checked as a person.");
  });
  it('does not believe a reply about a different account', async () => {
    const site = roleSite(['acc-odd'], {}, { overrides: { 'GET /rest/api/3/user': { body: { accountId: 'someone-else', accountType: 'app', displayName: 'X' } } } });
    expect(person((await scan(site)).model, 'acc-odd')!.kind).toBeUndefined();
  });
  it('looks up at most 100 accounts and says how many were left unconfirmed', async () => {
    const direct = Array.from({ length: 103 }, (_, n) => `acc-x${String(n).padStart(3, '0')}`);
    const site = roleSite(direct);
    const { warnings } = await scan(site);
    expect(lookedUp(site)).toHaveLength(100);
    expect(warnings.join('\n')).toContain("3 accounts' type could not be confirmed, so they are checked as people.");
  });
});

const pageRoutes = (principals: Array<{ type: string; id: string }>) => ({
  'GET /wiki/api/v2/pages/111': { body: { id: '111', title: 'Notes', spaceId: '900' } },
  'GET /wiki/api/v2/pages/111/restriction-state': { body: { state: 'OPEN' } },
  'GET /wiki/api/v2/spaces/900/permissions': { body: { results: principals.map((principal) => ({ principal, operation: { key: 'read', targetType: 'space' } })) } },
});

describe('people who only read a linked Confluence page', () => {
  /** A group Jira has, which nothing in Jira's configuration here names. Only the page does. */
  const pageOnlyGroup = {
    members: { ...MEMBERS, 'doc-viewers': [{ accountId: 'acc-doc-member', displayName: 'Doc Member', accountType: 'atlassian', active: true }] },
    groups: {
      'GET /rest/api/3/group/bulk': (_c: unknown, url: URL) => {
        const [ids, names] = [url.searchParams.getAll('groupId'), url.searchParams.getAll('groupName')];
        const all = !ids.length && !names.length;
        const known = Object.entries({ ...GROUP_IDS, 'doc-viewers': 'gid-doc-viewers' });
        return page(known.filter(([n, id]) => all || ids.includes(id) || names.includes(n)).map(([name, groupId]) => ({ name, groupId })), url);
      },
    },
  };

  it('are labelled as page readers, individually or through a group only the page names', async () => {
    const principals = [{ type: 'user', id: 'acc-only-confluence' }, { type: 'group', id: 'gid-doc-viewers' }, { type: 'group', id: 'gid-devs' }];
    const site = roleSite([], {}, { members: pageOnlyGroup.members, overrides: { ...pageOnlyGroup.groups, ...pageRoutes(principals) } });
    const { model } = await scan(site, { confluencePageIds: ['111'] });
    expect(person(model, 'acc-only-confluence')!.kind).toBe('page-reader');
    expect(person(model, 'acc-doc-member')).toMatchObject({ kind: 'page-reader', groups: ['doc-viewers'] });
    expect(person(model, 'acc-dev-1')!.kind).toBeUndefined();
    expect(lookedUp(site)).not.toContain('acc-only-confluence');
  });
  it('stay unlabelled when Jira lists them too', async () => {
    const { model } = await scan(roleSite([], {}, { overrides: pageRoutes([{ type: 'user', id: 'acc-dev-1' }]) }), { confluencePageIds: ['111'] });
    expect(person(model, 'acc-dev-1')!.kind).toBeUndefined();
  });
  it('do not change who the Jira checks report', async () => {
    const reported = async (ids: string[]) => {
      const everyone: any = permissionScheme();
      everyone.permissions.push({ id: 801, permission: 'BROWSE_PROJECTS', holder: { type: 'applicationRole' } }, { id: 802, permission: 'TRANSITION_ISSUES', holder: { type: 'applicationRole' } });
      const workflow: any = liveWorkflow();
      for (const t of workflow.transitions) { delete t.conditions; delete t.validators; }
      const site = mockSite({ workflow, scheme: everyone, overrides: { ...userRoute(), ...pageRoutes([{ type: 'user', id: 'acc-only-confluence' }]) } });
      return verifyGovernanceModel((await scan(site, { confluencePageIds: ids })).model).violations.map((v) => v.invariant).sort();
    };
    expect(await reported(['111'])).toEqual(await reported([]));
  });
});

describe('the person who runs the scan', () => {
  it('is listed with their name even when no group or role the scan read holds them', async () => {
    const { model, source } = await scan(roleSite([], { 'acc-outsider': { displayName: 'Scanning Admin' } }), { scannedBy: 'acc-outsider' });
    expect(person(model, 'acc-outsider')).toMatchObject({ displayName: 'Scanning Admin', groups: [], projectRoles: {}, isExternalContractor: false });
    expect(source.scannedBy).toBe('acc-outsider');
  });
  it('is not added twice, and keeps what the scan read about them', async () => {
    const { model } = await scan(roleSite([]), { scannedBy: 'acc-dev-1' });
    expect(model.users.filter((u) => u.accountId === 'acc-dev-1')).toHaveLength(1);
    expect(person(model, 'acc-dev-1')!.groups).toContain('devs');
  });
  it('does not make an unchanged site look changed when a repair is applied', async () => {
    const site = mockSite({ overrides: userRoute() });
    const scanned = await scanLiveJiraGovernance({ projectKeys: ['FIN', 'FIN2'], scannedBy: 'acc-outsider' }, site);
    const repair = synthesizeRepair(scanned.model, { maxRuntimeMs: 20_000 });
    const r = await buildJiraPatchPreviewAndApply(scanned.model, repair.selectedKnobs, true, { api: site, source: scanned.source });
    expect(r.reason ?? '').not.toMatch(/live configuration changed/i);
    expect(site.calls.filter((c) => c.path.includes('accountId=acc-outsider')).length).toBeGreaterThan(1);
  });
});

// ---------------------------------------------------------------------------------------------------
// What the screen and the export say
// ---------------------------------------------------------------------------------------------------

describe('how accounts are counted for people', () => {
  it('keeps the old wording when every listed account is a person', () => {
    expect(peopleSummary(cleanModel().users)).toEqual({ count: 6, noun: 'principals', aside: '' });
  });
  it('counts people apart from apps and page readers', () => {
    expect(peopleSummary([alice, bot, { ...bot, accountId: 'b2' }, reader])).toEqual({ count: 1, noun: 'principal', aside: '2 apps and 1 page reader listed apart' });
    expect(peopleSummary([alice, user('bob', []), bot])).toEqual({ count: 2, noun: 'principals', aside: '1 app listed apart' });
  });
  it('says the same in the exported certificate', () => {
    const m = variant((x) => void x.users.push(bot, reader));
    const doc = certificateDocument(m, verifyGovernanceModel(m), { source: 'live', simulated: false, appliedLive: false }, '2026-11-29T00:00:00.000Z')!;
    expect(doc.model).toMatchObject({ principals: 6, apps: 1, pageReaders: 1 });
  });
});
