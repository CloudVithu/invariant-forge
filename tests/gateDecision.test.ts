/** What the runtime gate decides from an issue's history, how it says why, and who counts as external. */
import { describe, expect, it, vi } from 'vitest';
import { loadMissingActor } from '../src/adapters/actorLookup';
import { scanLiveJiraGovernance, type ScanOptions } from '../src/adapters/jiraScan';
import { verifyGovernanceModel } from '../src/engine/modelChecker';
import { createUiHandlers } from '../src/resolvers/uiResolver';
import { decideTransition, evaluateTransition, storeKeys, type ActorLoader, type ModelStore } from '../src/services/actions';
import { analyzeAuthorship, selfApprovalReason, type IssueHistory, type StatusChange } from '../src/services/changelogSod';
import type { GovernanceModel, PrincipalUser } from '../src/types/governance';
import { sodBadge } from '../ui/lib/verdict';
import { any, byId, inGroup, isAssignee, status, transition, variant } from './fixtures';
import { MEMBERS, mockSite, type SiteOptions } from './jiraFixtures';
import { mockApi, page } from './mockApi';

const change = (author: string, fromStatusId: string, toStatusId: string, n = 0): StatusChange => ({
  authorAccountId: author,
  authorDisplayName: author,
  fromStatusId,
  toStatusId,
  at: `2026-11-${10 + n}T09:00:00.000+0000`,
});
const history = (creator: string | null, ...steps: Array<[string, string, string]>): IssueHistory => ({
  creatorAccountId: creator,
  statusId: steps.at(-1)?.[2] ?? 'review',
  complete: true,
  statusChanges: steps.map(([a, f, t], i) => change(a, f, t, i)),
});

const memory = (seed: Record<string, unknown>): ModelStore => {
  const data = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
  return { get: async (k) => (data.has(k) ? JSON.parse(data.get(k)!) : undefined), set: async (k, v) => void data.set(k, JSON.stringify(v)), delete: async (k) => void data.delete(k) };
};

// ---------------------------------------------------------------------------------------------------
// The history rule when the latest move into the pending status was not a recognised submission
// ---------------------------------------------------------------------------------------------------

/** "review" can be entered by submitting from "todo", or by an unrecognised move from "rework". */
const twoRoutes = () =>
  variant((m) => {
    m.statuses.push(status('rework', 'INDETERMINATE'));
    m.transitions.push(transition('park', 'review', 'rework', 'standard'), transition('return-to-review', 'rework', 'review', 'standard'));
    byId(m.transitions, 'return-to-review').name = 'Move to Review';
  });

describe('a submission only covers the route it took', () => {
  const m = twoRoutes();
  const reason = (actor: string, h: IssueHistory) => selfApprovalReason(m, analyzeAuthorship(h, m), actor, 'CHG-1');
  const detour = history('bob', ['bob', 'todo', 'review'], ['carol', 'review', 'rework'], ['alice', 'rework', 'review']);

  it('blocks whoever returned the issue to review by a move that is not a submission', () => {
    expect(reason('alice', detour)).toContain('INV-SOD-01 (runtime changelog)');
    expect(reason('alice', detour)).toContain('"Move to Review" (rework -> review');
    expect(reason('alice', detour)).toMatch(/not .*recognised as a submission/);
  });
  it('also blocks whoever else moved it since the last submission', () => {
    expect(reason('carol', detour)).toContain('INV-SOD-01');
  });
  it('still blocks the original submitter, and allows someone who never moved it', () => {
    expect(reason('bob', detour)).toContain('INV-SOD-01');
    expect(reason('dan', detour)).toBeNull();
  });
  it('blocks the mover when nothing was ever recognised as a submission, and allows an independent person', () => {
    const unrecognised = history('bob', ['alice', 'rework', 'review']);
    expect(reason('alice', unrecognised)).toContain('INV-SOD-01');
    expect(reason('charlie', unrecognised)).toBeNull();
  });
  it('adds nothing when the latest move into review is a submission', () => {
    const resubmitted = history('zed', ['carol', 'review', 'rework'], ['alice', 'rework', 'review'], ['alice', 'review', 'todo'], ['bob', 'todo', 'review']);
    expect(reason('carol', resubmitted)).toBeNull();
    expect(reason('bob', resubmitted)).toContain('INV-SOD-01');
  });
  it('forgets moves made before a rejection', () => {
    const afterReset = history('zed', ['carol', 'review', 'rework'], ['bob', 'review', 'todo'], ['dan', 'rework', 'review']);
    expect(reason('carol', afterReset)).toBeNull();
    expect(reason('dan', afterReset)).toContain('INV-SOD-01');
  });
  it('blocks the person whose rejection is itself the latest move', () => {
    const h = history('zed', ['ann', 'todo', 'review'], ['rex', 'review', 'todo']);
    expect(reason('rex', h)).toContain('INV-SOD-01');
    expect(reason('sam', h)).toBeNull();
  });
  it('refuses everybody when a move since the last reset has no author', () => {
    expect(reason('dan', history('bob', ['bob', 'todo', 'review'], ['', 'review', 'rework'], ['alice', 'rework', 'review']))).toMatch(/no recorded author/);
    expect(reason('dan', history('bob', ['', 'review', 'rework'], ['x', 'review', 'todo'], ['bob', 'todo', 'review']))).toBeNull();
  });
  it('judges an issue created straight into review by its creator', () => {
    expect(reason('dan', history('bob'))).toBeNull();
    expect(reason('bob', history('bob'))).toMatch(/your own work/);
    expect(reason('dan', history(null))).toMatch(/cannot be ruled out/);
  });
});

// ---------------------------------------------------------------------------------------------------
// The gate's decision
// ---------------------------------------------------------------------------------------------------

const scanSite = async (o: SiteOptions = {}) => (await scanLiveJiraGovernance({ projectKeys: ['FIN'] }, mockSite(o))).model;
/** On the mocked site a developer can submit, name themselves approver and approve. */
const REVIEW = '10001';
const APPROVED = '10002';
const submitted = (by: string) => history(by, [by, '10000', REVIEW]);
const loader = (h: IssueHistory) => vi.fn(async () => h);
const decide = async (actorAccountId: string, h: IssueHistory | undefined, model?: GovernanceModel, from = REVIEW, to = APPROVED) => {
  const issueLoader = h ? loader(h) : undefined;
  const result = await decideTransition(memory({ [storeKeys.live('FIN')]: model ?? (await scanSite()) }), { issueKey: 'FIN-1', projectKey: 'FIN', fromStatusId: from, toStatusId: to, actorAccountId }, issueLoader);
  return { ...result, issueLoader };
};

describe('a configuration that allows self-approval', () => {
  it('is still reported by the scan', async () => {
    expect(verifyGovernanceModel(await scanSite()).violations.map((v) => v.invariant)).toContain('INV-SOD-01');
  });
  it('blocks the person who submitted this issue, citing its history', async () => {
    const r = await decide('acc-dev-1', submitted('acc-dev-1'));
    expect(r.result).toBe(false);
    expect(r.errorMessage).toContain('INV-SOD-01 (runtime changelog)');
    expect(r.errorMessage).not.toContain('A single user can submit and approve');
    expect(r.issueLoader).toHaveBeenCalledTimes(1);
  });
  it('lets somebody else approve it', async () => {
    const r = await decide('acc-dev-2', submitted('acc-dev-1'));
    expect(r.result).toBe(true);
    expect(r.issueLoader).toHaveBeenCalledTimes(1);
  });
  it('still blocks from the configuration when no history can be consulted', async () => {
    expect((await decide('acc-dev-2', undefined)).errorMessage).toContain('A single user can submit and approve');
  });
  it('still blocks from the configuration on a step that is not an approval', async () => {
    // Approving first and submitting afterwards puts the finding on the submit step.
    const m = variant((x) => {
      x.users = [{ accountId: 'ana', displayName: 'Ana', groups: ['devs'], projectRoles: {}, clearedForPhiAndFinancials: true }];
      x.statuses = [status('todo', 'TODO'), status('a', 'INDETERMINATE'), status('b', 'INDETERMINATE')];
      x.transitions = [transition('create', 'INITIAL', 'todo', 'initiate', inGroup('devs')), transition('approve', 'todo', 'a', 'approve', inGroup('devs')), transition('submit', 'a', 'b', 'submit', inGroup('devs'))];
      x.projects = [{ projectKey: 'FIN', projectName: 'F', workflowId: 'w', requiredAuthorizedPaths: [] }];
    });
    expect(verifyGovernanceModel(m).violations).toContainEqual(expect.objectContaining({ invariant: 'INV-SOD-01', subject: expect.objectContaining({ transitionId: 'submit' }) }));
    const r = await decide('ana', history('zed'), m, 'a', 'b');
    expect(r.errorMessage).toContain('INV-SOD-01');
  });
  it('blocks when the history cannot be read or is incomplete', async () => {
    const store = memory({ [storeKeys.live('FIN')]: await scanSite() });
    const request = { issueKey: 'FIN-1', projectKey: 'FIN', fromStatusId: REVIEW, toStatusId: APPROVED, actorAccountId: 'acc-dev-2' };
    expect((await decideTransition(store, request, async () => Promise.reject(new Error('403')))).errorMessage).toMatch(/history of FIN-1 could not be read \(403\)/);
    expect((await decideTransition(store, request, loader({ ...submitted('acc-dev-1'), complete: false }))).errorMessage).toMatch(/too long to read completely/);
  });
});

describe('every reason is reported', () => {
  it('names another violation even when the history is clean', async () => {
    const r = await decide('acc-con-1', submitted('acc-dev-1'));
    expect(r.errorMessage).toContain('INV-ESC-02');
    expect(r.errorMessage).not.toContain('INV-SOD-01');
  });
  it('names both a configuration violation and this person\'s own submission', async () => {
    const r = await decide('acc-con-1', submitted('acc-con-1'));
    expect(r.errorMessage!.match(/^Invariant Compliance Gate: /)).not.toBeNull();
    expect(r.errorMessage).toContain('INV-ESC-02');
    expect(r.errorMessage).toContain(' Also: INV-SOD-01 (runtime changelog)');
  });
  it('writes them all to the audit log', async () => {
    const log = vi.fn();
    const store = memory({ [storeKeys.live('FIN')]: await scanSite(), [storeKeys.validatorMode('FIN')]: 'audit-open' });
    const event = { issue: { key: 'FIN-1' }, transition: { from: { id: REVIEW }, to: { id: APPROVED } } };
    expect(await evaluateTransition(store, event, { actorAccountId: 'acc-con-1', issueLoader: loader(submitted('acc-con-1')), log })).toEqual({ result: true });
    expect(log.mock.calls[0][0]).toMatch(/would be blocked\..*INV-ESC-02.*INV-SOD-01 \(runtime changelog\)/);
  });
  it('says what to do when the scan did not read this account', async () => {
    const r = await decide('acc-stranger', submitted('acc-dev-1'));
    expect(r.errorMessage).toMatch(/not in any group or role read by the last scan, or permissions changed since/);
    expect(r.errorMessage).toContain('rescan FIN');
  });

  let lastPanelCalls: string[] = [];
  async function panel(accountId: string, by: string) {
    const api = mockSite({
      overrides: {
        'GET /rest/api/3/myself': { body: { accountId, displayName: accountId } },
        'GET /rest/api/3/issue/FIN-1': {
          body: {
            fields: { creator: { accountId: by }, status: { id: REVIEW, name: 'In Review' }, assignee: null, reporter: { accountId: by } },
            changelog: { total: 1, histories: [{ id: '1', created: '2026-11-20T08:00:00.000+0000', author: { accountId: by, displayName: by }, items: [{ field: 'status', fieldId: 'status', from: '10000', to: REVIEW }] }] },
          },
        },
        'GET /rest/api/3/issue/FIN-1/remotelink': { body: [] },
      },
    });
    const store = memory({ [storeKeys.live('FIN')]: await scanSite(), [storeKeys.liveMeta('FIN')]: { scannedAt: '2026-11-20T00:00:00.000Z', digest: 'd' } });
    const handlers = createUiHandlers({ store, api: () => api });
    const shown = (await handlers.getIssueCompliancePanel({ payload: { issueKey: 'FIN-1' }, accountId, context: {} })) as any;
    lastPanelCalls = api.calls.map((c) => c.path);
    return shown;
  }
  it('does not give a verdict about a viewer the scan missed', async () => {
    const r = await panel('acc-stranger', 'acc-dev-1');
    expect(r.sod).toMatchObject({
      canCurrentUserApprove: null,
      reason: 'Your account was not in the last scan, so this panel does not assess it. Where the Invariant validator is on a step, it checks your current access when you try it.',
    });
    expect(sodBadge(r.sod).label).toBe('Not assessed');
    expect(r.sod.priorSubmitters).toHaveLength(1);
    // The panel reads as the viewer and does not look anybody up.
    expect(lastPanelCalls.filter((path) => path.startsWith('/rest/api/3/user'))).toEqual([]);
  });
  it('shows them all in the issue panel too', async () => {
    const r = await panel('acc-con-1', 'acc-con-1');
    expect(r.sod.canCurrentUserApprove).toBe(false);
    expect(r.sod.reason).toContain('INV-ESC-02');
    expect(r.sod.reason).toContain('INV-SOD-01 (runtime changelog)');
    expect(r.sod.reason).not.toContain('Invariant Compliance Gate:');
    expect(sodBadge(r.sod).label).toBe('Blocked: prior submitter or creator');
  });
  it('lets the panel agree with the gate for somebody else', async () => {
    const r = await panel('acc-dev-2', 'acc-dev-1');
    expect(r.sod.canCurrentUserApprove).toBe(true);
    expect(r.sod.reason).toContain('You may execute "Approve"');
    expect(r.sod.reason).not.toContain('verified configuration forbids');
  });
});

// ---------------------------------------------------------------------------------------------------
// Somebody the last scan did not include
// ---------------------------------------------------------------------------------------------------

describe('a person the scan missed', () => {
  const missed = (extra: Partial<PrincipalUser> = {}): PrincipalUser => ({
    accountId: 'acc-new',
    displayName: 'acc-new',
    groups: ['devs'],
    projectRoles: { FIN: [] },
    isExternalContractor: false,
    clearedForPhiAndFinancials: true,
    ...extra,
  });
  const request = { issueKey: 'FIN-1', projectKey: 'FIN', fromStatusId: REVIEW, toStatusId: APPROVED, actorAccountId: 'acc-new' };
  const found = (person = missed()) => vi.fn<ActorLoader>(async () => person);
  const failing = () => vi.fn<ActorLoader>(async () => Promise.reject(new Error('HTTP 403 from a Jira request')));
  const stored = async (extra: Record<string, unknown> = {}) => memory({ [storeKeys.live('FIN')]: await scanSite(), ...extra });
  const judge = async (actorLoader: ActorLoader, h = submitted('acc-dev-1')) => decideTransition(await stored(), request, loader(h), undefined, actorLoader);

  it('is allowed to approve somebody else\'s submission', async () => {
    const lookup = found();
    expect(await judge(lookup)).toEqual({ result: true });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup.mock.calls[0].slice(0, 2)).toEqual(['acc-new', 'FIN']);
  });
  it('is blocked from approving their own submission', async () => {
    expect((await judge(found(), submitted('acc-new'))).errorMessage).toContain('INV-SOD-01 (runtime changelog)');
  });
  it('is blocked by whatever else their access breaks', async () => {
    const outsider = missed({ groups: ['approvers', 'contractors'], isExternalContractor: true, clearedForPhiAndFinancials: false });
    expect((await judge(found(outsider))).errorMessage).toContain('INV-ESC-02');
  });
  it('is judged on a copy that includes them, not on a verification made without them', async () => {
    // Nobody scanned is an external approver, so only a verification that includes this person finds it.
    const model = await scanSite();
    const without = verifyGovernanceModel(model);
    const outsider = missed({ groups: ['approvers', 'contractors'], isExternalContractor: true, clearedForPhiAndFinancials: false });
    const r = await decideTransition(memory({ [storeKeys.live('FIN')]: model }), request, loader(submitted('acc-dev-1')), without, found(outsider));
    expect(r.errorMessage).toContain('INV-ESC-02');
  });
  it('is blocked when what the scan read cannot explain how they may take the step', async () => {
    // The approvers group was renamed after the scan. Jira lets its new member approve; the saved model, which
    // knows the group by its old name, gives that person no way to, so none of its findings can reach them.
    const renamed = missed({ groups: ['vendor-approvers'], isExternalContractor: true, clearedForPhiAndFinancials: false });
    const r = await judge(found(renamed));
    expect(r.result).toBe(false);
    expect(r.errorMessage).toMatch(/does not explain how you may take this step/);
    expect(r.errorMessage).toContain('rescan FIN');
  });
  it('is judged, not refused, when the scanned access does explain the step', async () => {
    expect(await judge(found(missed({ groups: ['approvers'] })))).toEqual({ result: true });
  });
  it('is matched by account id where the configuration names them', async () => {
    const named = variant((m) => (byId(m.transitions, 'approve').conditions = { kind: 'rule', ruleKey: 'system:user-is-account', parameters: { accountId: 'acc-new' } }));
    const r = await decideTransition(
      memory({ [storeKeys.live('CHG')]: named }),
      { issueKey: 'CHG-1', projectKey: 'CHG', fromStatusId: 'review', toStatusId: 'approved', actorAccountId: 'acc-new' },
      undefined,
      undefined,
      found(missed({ projectRoles: { CHG: [] } })),
    );
    expect(r.errorMessage).toContain('INV-SOD-01');
  });
  it('is not looked up when the scan already has them', async () => {
    const lookup = found();
    await decideTransition(await stored(), { ...request, actorAccountId: 'acc-dev-2' }, loader(submitted('acc-dev-1')), undefined, lookup);
    expect(lookup).not.toHaveBeenCalled();
  });
  it('is blocked, with the reason, when the lookup fails', async () => {
    const r = await judge(failing());
    expect(r.result).toBe(false);
    expect(r.errorMessage).toContain('could not be established (HTTP 403');
    expect(r.errorMessage).toContain('rescan FIN');
  });
  it('is only logged in audit-open when the lookup fails', async () => {
    const log = vi.fn();
    const store = await stored({ [storeKeys.validatorMode('FIN')]: 'audit-open' });
    const event = { issue: { key: 'FIN-1' }, transition: { from: { id: REVIEW }, to: { id: APPROVED } } };
    expect(await evaluateTransition(store, event, { actorAccountId: 'acc-new', actorLoader: failing(), log })).toEqual({ result: true });
    expect(log.mock.calls[0][0]).toContain('could not be established');
    expect(log.mock.calls[0][0]).not.toContain('acc-new');
  });
  it('reaches the same decision through the enforcement wrapper', async () => {
    const event = { issue: { key: 'FIN-1' }, transition: { from: { id: REVIEW }, to: { id: APPROVED } } };
    const lookup = found();
    expect(await evaluateTransition(await stored(), event, { actorAccountId: 'acc-new', actorLoader: lookup, issueLoader: loader(submitted('acc-dev-1')) })).toEqual({ result: true });
    expect(lookup).toHaveBeenCalledTimes(1);
  });
  it('is blocked if the lookup describes somebody else', async () => {
    expect((await judge(found(missed({ accountId: 'somebody-else' })))).result).toBe(false);
  });
  it('is blocked if verifying the copy cannot finish', async () => {
    const store = await stored();
    let clock = 0;
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 10_000));
    try {
      expect((await decideTransition(store, request, loader(submitted('acc-dev-1')), undefined, found())).errorMessage).toMatch(/did not finish/);
    } finally {
      spy.mockRestore();
    }
  });
  it('leaves nothing behind in storage', async () => {
    const base = await stored();
    const written: string[] = [];
    const store: ModelStore = { get: base.get, set: async (k) => void written.push(k), delete: async (k) => void written.push(k) };
    expect(await decideTransition(store, request, loader(submitted('acc-dev-1')), undefined, found())).toEqual({ result: true });
    expect(written).toEqual([]);
    expect(JSON.stringify(await base.get(storeKeys.live('FIN')))).not.toContain('acc-new');
  });
  it('works end to end with the real lookup', async () => {
    const jira = mockApi({
      'GET /rest/api/3/user': { body: { accountId: 'acc-new', accountType: 'atlassian', active: true, groups: { size: 1, items: [{ name: 'devs', groupId: 'gid-devs' }] } } },
      'GET /rest/api/3/user/groups': { body: [{ name: 'devs', groupId: 'gid-devs' }] },
      'GET /rest/api/3/project/FIN/role': { body: { Developers: 'https://x/rest/api/3/project/101/role/10002' } },
      'GET /rest/api/3/project/FIN/role/10002': { body: { actors: [{ actorGroup: { name: 'devs', groupId: 'gid-devs' } }] } },
    });
    expect(await judge((id, key, model) => loadMissingActor(model, key, id, jira))).toEqual({ result: true });
    expect(jira.calls[0].path).toContain('/rest/api/3/user?accountId=acc-new');
  });
});

// ---------------------------------------------------------------------------------------------------
// An external person at an approval or deployment
// ---------------------------------------------------------------------------------------------------

describe('an external person trying to approve or deploy', () => {
  /**
   * The saved model offers a route through "is the assignee" that none of its own states can reach:
   * nobody may edit or assign. Exploration therefore never finds this person approving.
   */
  const unreachable = (edit: (m: GovernanceModel) => void = () => {}) =>
    variant((m) => {
      byId(m.transitions, 'approve').conditions = any(inGroup('approvers'), isAssignee);
      byId(m.transitions, 'deploy').conditions = any(inGroup('release'), isAssignee);
      for (const s of m.statuses) s.editable = false;
      edit(m);
    });
  const outsider: PrincipalUser = {
    accountId: 'new-outsider',
    displayName: 'new-outsider',
    groups: ['devs', 'contractors'],
    projectRoles: { CHG: [] },
    isExternalContractor: true,
    clearedForPhiAndFinancials: false,
  };
  const steps = { approve: ['review', 'approved'], deploy: ['approved', 'done'], submit: ['todo', 'review'] } as const;
  const attempt = (model: GovernanceModel, step: keyof typeof steps, actorAccountId = 'new-outsider', person: PrincipalUser = outsider) => {
    const [fromStatusId, toStatusId] = steps[step];
    return decideTransition(
      memory({ [storeKeys.live('CHG')]: model }),
      { issueKey: 'CHG-1', projectKey: 'CHG', fromStatusId, toStatusId, actorAccountId },
      loader(history('zed', ['zed', 'todo', 'review'])),
      undefined,
      async () => person,
    );
  };
  const times = (text: string | undefined, part: string) => (text ?? '').split(part).length - 1;

  it('is a case the verification alone does not catch', () => {
    const judged = unreachable((m) => void m.users.push(outsider));
    expect(verifyGovernanceModel(judged).violations.filter((v) => v.invariant === 'INV-ESC-02')).toEqual([]);
  });
  it.each(['approve', 'deploy'] as const)('is refused on %s even when no saved state could bring them there', async (step) => {
    const r = await attempt(unreachable(), step);
    expect(r.result).toBe(false);
    expect(r.errorMessage).toContain(`INV-ESC-02: An external contractor can execute ${step} transition "${step}".`);
  });
  it('is refused the same way when the scan already lists them', async () => {
    const r = await attempt(unreachable((m) => void m.users.push(outsider)), 'approve');
    expect(r.errorMessage).toContain('INV-ESC-02');
  });
  it('is told once when the verification finds it too', async () => {
    const reachable = variant((m) => void (byId(m.transitions, 'approve').conditions = inGroup('devs')));
    const r = await attempt(reachable, 'approve');
    expect(times(r.errorMessage, 'INV-ESC-02')).toBe(1);
  });
  it('is not refused for this on a step that neither approves nor deploys', async () => {
    expect(await attempt(unreachable(), 'submit')).toEqual({ result: true });
  });
  it('leaves an internal person with the same route alone', async () => {
    const insider = { ...outsider, groups: ['devs'], isExternalContractor: false, clearedForPhiAndFinancials: true };
    expect(await attempt(unreachable(), 'approve', 'new-outsider', insider)).toEqual({ result: true });
  });
  it('is logged and let through in audit-open', async () => {
    const log = vi.fn();
    const store = memory({ [storeKeys.live('CHG')]: unreachable(), [storeKeys.validatorMode('CHG')]: 'audit-open' });
    const event = { issue: { key: 'CHG-1' }, transition: { from: { id: 'review' }, to: { id: 'approved' } } };
    expect(await evaluateTransition(store, event, { actorAccountId: 'new-outsider', actorLoader: async () => outsider, log })).toEqual({ result: true });
    expect(log.mock.calls[0][0]).toContain('INV-ESC-02');
  });
});

// ---------------------------------------------------------------------------------------------------
// Who counts as external
// ---------------------------------------------------------------------------------------------------

type Person = (typeof MEMBERS)[string][number];
const person = (accountId: string, accountType = 'atlassian'): Person => ({ accountId, displayName: accountId, accountType, active: true });

/** The mocked site with extra groups. Every id listed in `unreadable` answers 403. */
async function scanWithGroups(extra: Record<string, Person[]>, options: ScanOptions = {}, unreadable: string[] = []) {
  const members = { ...MEMBERS, ...extra };
  const catalog = Object.keys(members).map((name) => ({ name, groupId: `gid-${name}` }));
  const api = mockSite({
    members,
    overrides: {
      'GET /rest/api/3/group/bulk': (_c, url) => {
        const ids = url.searchParams.getAll('groupId');
        const names = url.searchParams.getAll('groupName');
        return page(catalog.filter((g) => (!ids.length && !names.length) || ids.includes(g.groupId) || names.includes(g.name)), url);
      },
      'GET /rest/api/3/group/member': (_c, url) => {
        const name = url.searchParams.get('groupname')!;
        if (unreadable.includes(name)) return { status: 403 };
        return members[name] ? page(members[name], url) : { status: 404 };
      },
    },
  });
  const scan = await scanLiveJiraGovernance({ projectKeys: ['FIN'], ...options }, api);
  const read = api.calls.filter((c) => c.path.startsWith('/rest/api/3/group/member')).map((c) => new URL(c.path, 'https://x').searchParams.get('groupname'));
  return { ...scan, read, user: (id: string) => scan.model.users.find((u) => u.accountId === id) };
}
const GUESTS = 'jira-guests-acme';
const ADMINS = 'jira-admins-acme';
const note = (warnings: string[]) => warnings.filter((w) => w.includes('administrator group')).join('\n');

describe('guest-named groups and administrators', () => {
  it.each(['administrators', 'site-admins', 'org-admins', 'jira-admins', ADMINS, 'jira-administrators', 'system-administrators'])(
    'does not call a guest external who is also in %s',
    async (admins) => {
      const r = await scanWithGroups({ [GUESTS]: [person('acc-boss')], [admins]: [person('acc-boss')] });
      expect(r.user('acc-boss')).toMatchObject({ isExternalContractor: false, clearedForPhiAndFinancials: true });
      expect(note(r.warnings)).toContain(admins);
      expect(note(r.warnings)).toMatch(/^1 account\(s\) in guest-named groups/);
      expect(note(r.warnings)).not.toContain('acc-boss');
      // Read to judge the guest label only: the group does not become part of the model.
      expect(r.user('acc-boss')!.groups).toEqual([GUESTS]);
    },
  );

  it('keeps a guest who only has normal product access', async () => {
    const r = await scanWithGroups({ [GUESTS]: [person('acc-guest')], 'jira-software-users-acme': [person('acc-guest')], [ADMINS]: [person('acc-boss')] });
    expect(r.user('acc-guest')).toMatchObject({ isExternalContractor: true, clearedForPhiAndFinancials: false });
    expect(note(r.warnings)).toBe('');
  });

  it.each(['acme-contractors', 'vendor-engineers', 'external-guests', 'partner-guest', 'outsourced-qa'])('keeps an administrator who is also in %s', async (name) => {
    const r = await scanWithGroups({ [GUESTS]: [person('acc-boss')], [name]: [person('acc-boss')], [ADMINS]: [person('acc-boss')] });
    expect(r.user('acc-boss')).toMatchObject({ isExternalContractor: true });
  });

  it('keeps a portal customer', async () => {
    const r = await scanWithGroups({ [GUESTS]: [person('acc-cust', 'customer')], [ADMINS]: [person('acc-cust', 'customer')] });
    expect(r.user('acc-cust')).toMatchObject({ isExternalContractor: true });
    // Nor may the note claim an exception that was not made.
    expect(note(r.warnings)).toBe('');
  });

  it.each(['my-jira-admins-fans', 'confluence-admins-acme', 'jira-admins-guests', 'vendor-administrators'])('does not treat %s as an administrator group', async (name) => {
    const r = await scanWithGroups({ [GUESTS]: [person('acc-guest')], [name]: [person('acc-guest')] });
    expect(r.user('acc-guest')).toMatchObject({ isExternalContractor: true });
  });

  it('keeps the label when the administrator group cannot be read, without blocking the proof', async () => {
    const r = await scanWithGroups({ [GUESTS]: [person('acc-boss')], [ADMINS]: [person('acc-boss')] }, {}, [ADMINS]);
    expect(r.user('acc-boss')).toMatchObject({ isExternalContractor: true });
    expect((r.model.inputGaps ?? []).filter((g) => g.message.includes(ADMINS))).toEqual([]);
    expect(r.warnings.join('\n')).toContain(`Members of ${ADMINS} could not be read`);
  });

  it('reads no administrator group when nobody depends on the answer', async () => {
    const r = await scanWithGroups({ [ADMINS]: [person('acc-boss')] });
    expect(r.read).not.toContain(ADMINS);
  });

  it('adds nobody to the model by reading an administrator group', async () => {
    const r = await scanWithGroups({ [GUESTS]: [person('acc-guest')], [ADMINS]: [person('acc-only-admin')] });
    expect(r.read).toContain(ADMINS);
    expect(r.user('acc-only-admin')).toBeUndefined();
  });

  it('makes no exception for a pattern the caller chose', async () => {
    const r = await scanWithGroups({ [GUESTS]: [person('acc-boss')], [ADMINS]: [person('acc-boss')] }, { contractorGroupPattern: /guest/i });
    expect(r.user('acc-boss')).toMatchObject({ isExternalContractor: true });
  });

  it('no longer lets a guest label hide this administrator\'s self-approval', async () => {
    const r = await scanWithGroups({ [GUESTS]: [person('acc-dev-1')], [ADMINS]: [person('acc-dev-1')] });
    const found = await decide('acc-dev-1', submitted('acc-dev-1'), r.model);
    expect(found.errorMessage).toContain('INV-SOD-01 (runtime changelog)');
    expect(found.errorMessage).not.toContain('INV-ESC-02');
  });
});
