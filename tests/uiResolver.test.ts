import { gunzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { loadBlueprint } from '../src/blueprints';
import { createUiHandlers, UI_RESOLVER_KEYS } from '../src/resolvers/uiResolver';
import { evaluateTransition, loadBlueprintAction, type ModelStore } from '../src/services/actions';
import { analyzeAuthorship, formatInstant, selfApprovalReason, type IssueHistory, type StatusChange } from '../src/services/changelogSod';
import { createKvStore } from '../src/services/kvStore';
import type { GovernanceModel } from '../src/types/governance';
import { any, byId, cleanModel, inGroup, isApproverField, transition, variant } from './fixtures';
import { MEMBERS, liveWorkflow, mockSite, permissionScheme, type SiteOptions } from './jiraFixtures';

function memoryStore(seed: Record<string, unknown> = {}): ModelStore & { data: Map<string, string>; read<T = any>(key: string): T | undefined } {
  const data = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
  const read = (key: string) => (data.has(key) ? JSON.parse(data.get(key)!) : undefined);
  return { data, read, get: async (key) => read(key), set: async (key, value) => void data.set(key, JSON.stringify(value)), delete: async (key) => void data.delete(key) };
}

// ---------------------------------------------------------------------------------------------------
// Runtime changelog segregation of duties
// ---------------------------------------------------------------------------------------------------

const change = (author: string, fromStatusId: string, toStatusId: string, n: number): StatusChange => ({
  authorAccountId: author, authorDisplayName: author.toUpperCase(), fromStatusId, toStatusId, at: `2026-11-${10 + n}T09:00:00.000+0000`,
});
const history = (creator: string | null, ...steps: Array<[string, string, string]>): IssueHistory => ({
  creatorAccountId: creator, statusId: steps.at(-1)?.[2] ?? 'todo', complete: true, statusChanges: steps.map(([a, f, t], i) => change(a, f, t, i)),
});

/** One class of people may both author and approve, so only the changelog can tell them apart per issue. */
const peers = () => {
  const m = cleanModel();
  m.users = [
    { accountId: 'ana', displayName: 'Ana', groups: ['devs', 'approvers', 'release'], projectRoles: {}, clearedForPhiAndFinancials: true },
    { accountId: 'bo', displayName: 'Bo', groups: ['devs', 'approvers', 'release'], projectRoles: {}, clearedForPhiAndFinancials: true },
  ];
  return m;
};

describe('analyzeAuthorship', () => {
  const m = cleanModel();
  const reasonFor = (actor: string, h: IssueHistory) => selfApprovalReason(m, analyzeAuthorship(h, m), actor, 'CHG-1');

  it('cites the submission that makes approval self-approval', () => {
    const reason = reasonFor('ana', history('zed', ['ana', 'todo', 'review']))!;
    expect(reason).toContain('INV-SOD-01');
    expect(reason).toContain('"submit" (todo -> review, 2026-11-10 09:00 UTC)');
    expect(reason).toContain('CHG-1');
  });
  it('formats the time of the submission for people, in UTC', () => {
    expect(formatInstant('2026-11-20T08:00:00.000+0000')).toBe('2026-11-20 08:00 UTC');
    expect(formatInstant('2026-11-20T01:15:30.000+0530')).toBe('2026-11-19 19:45 UTC');
    expect(formatInstant('2026-11-20T23:30:00.000-08:00')).toBe('2026-11-21 07:30 UTC');
    expect(formatInstant('2026-01-02T03:04:05Z')).toBe('2026-01-02 03:04 UTC');
    expect(formatInstant('not a date')).toBe('not a date');
    expect(formatInstant('')).toBe('an unknown time');
  });
  it('formats it in every reason that cites a submission', () => {
    expect(reasonFor('ana', history('ana', ['ana', 'todo', 'review'], ['bo', 'review', 'todo']))).toMatch(/2026-11-10 09:00 UTC\)/);
  });
  it('allows somebody who did not author it', () => {
    expect(reasonFor('bo', history('ana', ['ana', 'todo', 'review']))).toBeNull();
  });
  it.each([
    ['rejection', [['ana', 'todo', 'review'], ['bo', 'review', 'todo'], ['cy', 'todo', 'review']]],
    ['reopen', [['ana', 'todo', 'review'], ['x', 'review', 'approved'], ['x', 'approved', 'done'], ['x', 'done', 'todo'], ['cy', 'todo', 'review']]],
  ] as const)('forgets a non-creator submission after a %s', (_n, steps) => {
    expect(reasonFor('ana', history('zed', ...(steps as unknown as Array<[string, string, string]>)))).toBeNull();
  });
  it('keeps the creator who submitted as author even after a rejection', () => {
    expect(reasonFor('ana', history('ana', ['ana', 'todo', 'review'], ['bo', 'review', 'todo'], ['cy', 'todo', 'review']))).toMatch(/remain its author/);
  });
  it('does not reset authorship when one of several matching moves is not a rejection', () => {
    const ambiguous = cleanModel();
    ambiguous.transitions.push(transition('park', 'review', 'todo', 'standard', inGroup('devs')));
    const h = history('zed', ['ana', 'todo', 'review'], ['bo', 'review', 'todo']);
    expect(selfApprovalReason(ambiguous, analyzeAuthorship(h, ambiguous), 'ana', 'CHG-1')).toContain('INV-SOD-01');
    expect(selfApprovalReason(m, analyzeAuthorship(h, m), 'ana', 'CHG-1')).toBeNull();
  });
  it('treats a creator as author when nobody ever submitted', () => {
    expect(reasonFor('ana', history('ana'))).toMatch(/your own work/);
  });
  it('allows a creator whose issue somebody else submitted', () => {
    expect(reasonFor('ana', history('ana', ['bo', 'todo', 'review']))).toBeNull();
  });
});

describe('workflow validator: changelog gate and enforcement mode', () => {
  const event = (from = 'review', to = 'approved') => ({ issue: { key: 'CHG-7' }, transition: { from: { id: from }, to: { id: to } } });
  const loader = (h: IssueHistory) => vi.fn(async () => h);
  const gate = (store: ModelStore, actor: string | null, h: IssueHistory | Error, e = event(), log = vi.fn()) =>
    evaluateTransition(store, e, { actorAccountId: actor, issueLoader: h instanceof Error ? async () => Promise.reject(h) : loader(h), log });
  // peers() violates SoD at model level by construction, so the instance rule is tested against a
  // model whose violations do not touch the pending transition.
  const separated = () => cleanModel();
  const enforced = (m: GovernanceModel, extra: Record<string, unknown> = {}) => memoryStore({ 'live-model:CHG': m, ...extra });

  it('blocks real self-approval on this issue with a cited trace', async () => {
    const r = await gate(enforced(separated()), 'app-1', history('dev-1', ['app-1', 'todo', 'review']));
    expect(r.result).toBe(false);
    expect(r.errorMessage).toContain('INV-SOD-01 (runtime changelog)');
    expect(r.errorMessage).toContain('submit');
  });
  it('allows an independent approver on the same issue', async () => {
    expect(await gate(enforced(separated()), 'app-2', history('dev-1', ['app-1', 'todo', 'review']))).toEqual({ result: true });
  });
  it('does not read history for a step that is not an approval', async () => {
    const issueLoader = loader(history('dev-1'));
    expect(await evaluateTransition(enforced(separated()), event('todo', 'review'), { actorAccountId: 'dev-1', issueLoader })).toEqual({ result: true });
    expect(issueLoader).not.toHaveBeenCalled();
  });
  it('fails closed when the history cannot be read or is incomplete', async () => {
    expect((await gate(enforced(separated()), 'app-2', new Error('403'))).errorMessage).toMatch(/history/i);
    expect((await gate(enforced(separated()), 'app-2', { ...history('dev-1'), complete: false })).result).toBe(false);
  });
  it('takes the actor from the invocation context when the payload has no user', async () => {
    const r = await evaluateTransition(enforced(separated()), event('todo', 'review'), { actorAccountId: 'dev-1' });
    expect(r).toEqual({ result: true });
  });
  it('blocks with a clear reason when no acting user is identified', async () => {
    const r = await evaluateTransition(enforced(separated()), event(), { actorAccountId: null });
    expect(r).toMatchObject({ result: false, errorMessage: expect.stringMatching(/acting user/i) });
  });
  it('asks for setup when attached without a saved model', async () => {
    const r = await gate(memoryStore(), 'app-1', history(null));
    expect(r.result).toBe(false);
    expect(r.errorMessage).toMatch(/administrator/i);
    expect(r.errorMessage).toContain('CHG');
    expect(r.errorMessage).toMatch(/audit-open/);
  });
  it('audit-open lets the transition through but records what it would have blocked', async () => {
    const log = vi.fn();
    const store = enforced(separated(), { 'validator-mode:CHG': 'audit-open' });
    expect(await gate(store, 'app-1', history('dev-1', ['app-1', 'todo', 'review']), event(), log)).toEqual({ result: true });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('INV-SOD-01'));
    expect(await gate(memoryStore({ 'validator-mode:CHG': 'audit-open' }), 'app-1', history(null))).toEqual({ result: true });
  });
  it('treats an unknown mode value as enforce-closed', async () => {
    const store = enforced(separated(), { 'validator-mode:CHG': 'off' });
    expect((await gate(store, 'app-1', history('dev-1', ['app-1', 'todo', 'review']))).result).toBe(false);
  });
  it('lets the issue history decide a self-approval the configuration allows', async () => {
    const flawed = variant((x) => (byId(x.transitions, 'approve').conditions = any(inGroup('approvers'), isApproverField)));
    const submittedBy = history('zed', ['dev-1', 'todo', 'review']);
    expect(await gate(enforced(flawed), 'dev-2', submittedBy)).toEqual({ result: true });
    expect((await gate(enforced(flawed), 'dev-1', submittedBy)).errorMessage).toContain('INV-SOD-01 (runtime changelog)');
  });
  it('recognises a sign-off step that is only named by its destination status', async () => {
    const m = cleanModel();
    m.statuses.find((s) => s.id === 'approved')!.name = 'Signed';
    Object.assign(byId(m.transitions, 'approve'), { transitionClass: 'standard', name: 'Move forward' });
    m.transitions.push(transition('qa', 'todo', 'todo', 'standard'));
    const r = await gate(enforced(m), 'app-1', history('dev-1', ['app-1', 'todo', 'review']));
    expect(r.errorMessage).toContain('runtime changelog');
  });
  it('peers model: the instance rule separates two people of one class', async () => {
    const m = peers();
    byId(m.transitions, 'approve').conditions = inGroup('approvers');
    expect((await gate(enforced(m), 'ana', history('ana', ['ana', 'todo', 'review']))).result).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------
// KVS adapter
// ---------------------------------------------------------------------------------------------------

describe('createKvStore', () => {
  const raw = () => {
    const data = new Map<string, any>();
    return { data, get: async (k: string) => data.get(k), set: async (k: string, v: unknown) => void data.set(k, JSON.parse(JSON.stringify(v))), delete: async (k: string) => void data.delete(k) };
  };
  it('stores small values as they are', async () => {
    const r = raw();
    await createKvStore(r).set('k', { a: 1 });
    expect(r.data.get('k')).toEqual({ a: 1 });
  });
  it('compresses a large model transparently', async () => {
    const r = raw();
    const store = createKvStore(r);
    const model = { ...cleanModel(), users: Array.from({ length: 1500 }, (_, i) => ({ accountId: `u${i}`, displayName: `User number ${i}`, groups: ['devs', 'approvers'], projectRoles: { CHG: ['dev'] } })) };
    await store.set('k', model);
    expect(Object.keys(r.data.get('k'))).toEqual(['__invariantGzip']);
    expect(JSON.parse(gunzipSync(Buffer.from(r.data.get('k').__invariantGzip, 'base64')).toString())).toEqual(model);
    expect(await store.get('k')).toEqual(model);
  });
  it('refuses clearly when even compression cannot fit the KVS limit', async () => {
    let n = 1;
    const noise = Array.from({ length: 60_000 }, () => ((n = (n * 48271) % 2147483647)).toString(36)).join('');
    await expect(createKvStore(raw()).set('k', { noise })).rejects.toThrow(/too large/i);
  });
  it('returns undefined for a missing key', async () => {
    expect(await createKvStore(raw()).get('nope')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------
// UI resolvers
// ---------------------------------------------------------------------------------------------------

function app(site: SiteOptions = {}, seed: Record<string, unknown> = {}) {
  const store = memoryStore(seed);
  const api = mockSite(site);
  const handlers = createUiHandlers({ store, api: () => api, now: () => new Date('2026-11-25T12:00:00Z') });
  const call = (name: string, payload: Record<string, unknown> = {}, accountId: string | null = 'acc-admin', context: any = {}) =>
    handlers[name as keyof typeof handlers]({ payload, accountId, context }) as Promise<any>;
  return { store, api, call, handlers };
}

describe('resolver surface', () => {
  it('defines every endpoint, keeping the Phase 1 four', () => {
    expect([...UI_RESOLVER_KEYS].sort()).toEqual(
      ['applyMilpRepair', 'deleteMyStoredData', 'getBootstrapState', 'getIssueCompliancePanel', 'loadBlueprint', 'purgeProjectEnforcedModel', 'repair', 'runMilpRepair', 'seedDemoWorkflow', 'selectModelSource', 'setValidatorMode', 'trace', 'verify'].sort(),
    );
    expect(Object.keys(app().handlers).sort()).toEqual([...UI_RESOLVER_KEYS].sort());
  });
  it('keeps the Phase 1 endpoints working', async () => {
    const { call } = app();
    expect(await call('loadBlueprint', { framework: 'fda' })).toMatchObject({ ok: true, modelId: 'blueprint-fda' });
    expect(await call('verify')).toMatchObject({ ok: true, certified: false });
    expect((await call('trace', { invariant: 'INV-SOD-01' })).traces.length).toBeGreaterThan(0);
    expect(await call('repair')).toMatchObject({ ok: true, status: 'REPAIRED' });
  });
  it.each(['getBootstrapState', 'selectModelSource', 'runMilpRepair', 'applyMilpRepair', 'setValidatorMode'])('%s refuses an anonymous caller', async (name) => {
    expect(await app().call(name, { source: 'sox' }, null)).toMatchObject({ ok: false });
  });
});

describe('getBootstrapState', () => {
  it('seeds SOX on the very first visit so the UI never boots empty', async () => {
    const { call, store } = app();
    const r = await call('getBootstrapState');
    expect(r).toMatchObject({ ok: true, caller: { isJiraAdmin: true, accountId: 'acc-admin' }, origin: { source: 'sox', simulated: false } });
    expect(r.model.statuses.length).toBeGreaterThan(0);
    expect(r.model.transitions.length).toBeGreaterThan(0);
    expect(r.model.users.length).toBeGreaterThan(0);
    const dlk = r.verification.violations.find((v: any) => v.invariant === 'INV-DLK-03');
    expect(dlk).toMatchObject({ outDegree: 1, missedBySyntacticLinter: true });
    expect(dlk.witness.length).toBeGreaterThan(0);
    expect(r.blueprints.map((b: any) => b.id)).toEqual(['sox', 'hipaa', 'fda', 'clean']);
    expect(store.read('working-model:acc-admin').modelId).toBe('blueprint-sox');
  });
  it('keeps an existing working model', async () => {
    const { call } = app({}, { 'working-model:acc-admin': loadBlueprint('clean') });
    const r = await call('getBootstrapState');
    expect(r.model.modelId).toBe('blueprint-clean');
    expect(r.verification.certificate.verdict).toBe('UNSAT');
  });
  it('replaces an unreadable stored model and says so', async () => {
    const { call } = app({}, { 'working-model:acc-admin': { ...cleanModel(), users: [] } });
    const r = await call('getBootstrapState');
    expect(r).toMatchObject({ ok: true, model: { modelId: 'blueprint-sox' }, notice: expect.stringContaining('no users') });
  });
  it('still boots, without admin rights, when permissions cannot be read', async () => {
    const r = await app({ overrides: { 'GET /rest/api/3/mypermissions': { status: 500 } } }).call('getBootstrapState');
    expect(r).toMatchObject({ ok: true, caller: { isJiraAdmin: false, canBrowse: false, warning: expect.any(String) } });
  });
  it('records that a blueprint loaded through the Rovo action is not a simulation', async () => {
    const { store, call } = app({}, { 'working-meta:acc-admin': { source: 'sox', simulated: true, appliedLive: false } });
    await loadBlueprintAction(store, 'acc-admin', { framework: 'clean' });
    expect((await call('getBootstrapState')).origin).toMatchObject({ source: 'clean', simulated: false });
  });
});

describe('selectModelSource', () => {
  it('loads a blueprint without touching any enforced model', async () => {
    const { call, store, api } = app();
    const r = await call('selectModelSource', { source: 'clean' });
    expect(r).toMatchObject({ ok: true, model: { modelId: 'blueprint-clean' }, verification: { certificate: { soundness: 'exact' } } });
    expect([...store.data.keys()].some((k) => k.startsWith('live-model:'))).toBe(false);
    expect(api.calls).toEqual([]);
  });
  it('scans live and, for an administrator, saves the enforced model per project', async () => {
    const { call, store } = app();
    const r = await call('selectModelSource', { source: 'live', projectKeys: ['FIN', 'FIN2'] });
    expect(r).toMatchObject({ ok: true, model: { framework: 'CUSTOM_LIVE' }, enforcement: { savedProjects: ['FIN', 'FIN2'] } });
    expect(r.scan.classifications.length).toBeGreaterThan(0);
    expect(store.read('live-model:FIN2').modelId).toBe(r.model.modelId);
    expect(store.read('live-meta:FIN').scannedAt).toBe('2026-11-25T12:00:00.000Z');
    expect(store.read('live-source:acc-admin').workflowId).toBe('wf-uuid-1');
  });
  it('keeps the scan report for later page loads, but only while the live model is loaded', async () => {
    const { call } = app();
    expect((await call('getBootstrapState')).scan).toBeNull();
    const r = await call('selectModelSource', { source: 'live', projectKeys: ['FIN', 'OTH'] });
    expect(r.scan.excludedProjects.length).toBeGreaterThan(0);
    expect((await call('getBootstrapState')).scan).toEqual(r.scan);
    await call('applyMilpRepair', { applyLive: false });
    expect((await call('getBootstrapState')).scan).toEqual(r.scan);
    expect((await call('getBootstrapState', {}, 'acc-other')).scan).toBeNull();
    await call('selectModelSource', { source: 'sox' });
    expect((await call('getBootstrapState')).scan).toBeNull();
  });
  it('replaces the report on the next scan', async () => {
    const { call } = app();
    await call('selectModelSource', { source: 'live', projectKeys: ['FIN', 'OTH'] });
    await call('selectModelSource', { source: 'live', projectKeys: ['FIN'] });
    expect((await call('getBootstrapState')).scan.excludedProjects).toEqual([]);
  });
  it('ignores a stored report that belongs to another model', async () => {
    const { call, store } = app();
    await call('selectModelSource', { source: 'live', projectKeys: ['FIN'] });
    await store.set('scan-report:acc-admin', { ...(store.read('scan-report:acc-admin') as object), modelId: 'live-ZZZ' });
    expect((await call('getBootstrapState')).scan).toBeNull();
    // A blueprint never carries one, whatever is stored.
    await call('selectModelSource', { source: 'sox' });
    await store.set('scan-report:acc-admin', { ...(store.read('scan-report:acc-admin') as object), modelId: 'blueprint-sox' });
    expect((await call('getBootstrapState')).scan).toBeNull();
  });
  it('never lets a non-administrator change what is enforced', async () => {
    const { call, store } = app({ admin: false });
    const r = await call('selectModelSource', { source: 'live', projectKeys: ['FIN'] });
    expect(r).toMatchObject({ ok: true, enforcement: { savedProjects: [], reason: expect.stringMatching(/administrator/i) } });
    expect(store.read('live-model:FIN')).toBeUndefined();
  });
  it('does not enforce a model that has blocking gaps', async () => {
    const { call, store } = app({ overrides: { 'GET /rest/api/3/group/member': { status: 403 } } });
    const r = await call('selectModelSource', { source: 'live', projectKeys: ['FIN'] });
    expect(r.enforcement).toMatchObject({ savedProjects: [], reason: expect.stringMatching(/could not be read.*left unchanged/i) });
    expect(r.verification.certificate).toBeNull();
    expect(store.read('live-model:FIN')).toBeUndefined();
  });
  it('reports a failed scan and leaves the working model alone', async () => {
    const { call, store } = app({ overrides: { 'GET /rest/api/3/project/search': { status: 403 } } }, { 'working-model:acc-admin': loadBlueprint('fda') });
    expect(await call('selectModelSource', { source: 'live' })).toMatchObject({ ok: false, error: expect.stringContaining('403') });
    expect(store.read('working-model:acc-admin').modelId).toBe('blueprint-fda');
  });
  it.each([[{ source: 'gdpr' }], [{}], [{ source: 'live', projectKeys: ['../x'] }], [{ source: 'live', projectKeys: 'FIN' }]])('rejects bad input %j', async (payload) => {
    const { call, api } = app();
    expect(await call('selectModelSource', payload)).toMatchObject({ ok: false });
    expect(api.calls).toEqual([]);
  });
});

describe('runMilpRepair and applyMilpRepair', () => {
  it('returns the full repair, comparisons and a REST preview', async () => {
    const { call } = app();
    await call('selectModelSource', { source: 'sox' });
    const r = await call('runMilpRepair');
    expect(r.repair).toMatchObject({ status: 'REPAIRED', optimalCost: 4, finalVerification: { certificate: { verdict: 'UNSAT' } } });
    expect(r.repair.iterations.length).toBeGreaterThan(0);
    expect(r.repair.comparison.naive.cost).toBeGreaterThan(4);
    expect(r.repair.patchedModel.statuses.length).toBeGreaterThan(0);
    expect(r.preview.operations).toHaveLength(r.repair.selectedKnobs.length);
    expect(r.preview.appliedLive).toBe(false);
  });
  it('applies as a labelled simulation by default', async () => {
    const { call, store, api } = app();
    await call('selectModelSource', { source: 'sox' });
    const r = await call('applyMilpRepair');
    expect(r).toMatchObject({ ok: true, appliedLive: false, simulated: true, verification: { violations: [], certificate: { verdict: 'UNSAT' } } });
    expect(store.read('working-model:acc-admin').statuses).toEqual(r.model.statuses);
    expect((await call('getBootstrapState')).origin).toMatchObject({ simulated: true, appliedLive: false });
    expect(api.calls.every((c) => c.method === 'GET' && !c.path.includes('workflows'))).toBe(true);
  });
  it('says there is nothing to apply for a compliant model', async () => {
    const { call } = app();
    await call('selectModelSource', { source: 'clean' });
    expect(await call('applyMilpRepair')).toMatchObject({ ok: false, error: expect.stringMatching(/no problems were found.*nothing to apply/i) });
  });
  it('refuses to apply a blueprint to Jira', async () => {
    const { call, store, api } = app();
    await call('selectModelSource', { source: 'sox' });
    expect(await call('applyMilpRepair', { applyLive: true })).toMatchObject({ ok: false, appliedLive: false, error: expect.stringMatching(/live scan/i) });
    expect(api.calls.some((c) => c.path.includes('workflows/update'))).toBe(false);
    expect(store.read('working-model:acc-admin').modelId).toBe('blueprint-sox');
  });

  const liveApp = (site: SiteOptions = {}) => {
    let handle: ReturnType<typeof app>;
    handle = app({
      ...site,
      overrides: {
        'POST /rest/api/3/workflows/update': (c) => {
          const next = c.body.workflows[0];
          handle.api.state.workflow = { ...handle.api.state.workflow, statuses: next.statuses, transitions: next.transitions, version: { id: 'ver-2', versionNumber: 4 } };
          return { body: {} };
        },
        ...site.overrides,
      },
    });
    return handle;
  };

  it('applies live after a simulation, then enforces what Jira actually holds', async () => {
    const { call, store, api } = liveApp();
    await call('selectModelSource', { source: 'live', projectKeys: ['FIN', 'FIN2'] });
    expect(await call('applyMilpRepair')).toMatchObject({ ok: true, simulated: true });
    const enforcedBefore = store.read('live-model:FIN');
    expect(enforcedBefore.transitions.find((t: any) => t.name === 'Reopen').postFunctions).toEqual([]);

    const r = await call('applyMilpRepair', { applyLive: true });
    expect(r).toMatchObject({ ok: true, appliedLive: true, simulated: false, live: { verification: { violations: [] }, enforcementUpdated: true, manualSteps: [] } });
    expect(api.calls.filter((c) => c.path === '/rest/api/3/workflows/update')).toHaveLength(1);
    expect(store.read('live-model:FIN').transitions.find((t: any) => t.name === 'Reopen').postFunctions).toEqual(['system:clear-resolution']);
    expect(r.verification.certificate.verdict).toBe('UNSAT');
  });
  it('with manual steps left over, enforces the real state of Jira and not the proposal', async () => {
    // The page exposure can only be fixed by hand, so Jira holds less than the verified proposal.
    const { call, store } = liveApp({
      securityLevels: [{ id: '2', name: 'Confidential', isDefault: true }],
      securityMembers: [{ type: 'group', parameter: 'devs' }, { type: 'group', parameter: 'approvers' }, { type: 'group', parameter: 'release' }],
      members: { ...MEMBERS, devs: MEMBERS.devs.filter((m) => m.accountId !== 'acc-con-1') },
      overrides: {
        'GET /wiki/api/v2/pages/111': { body: { id: '111', title: 'Ledger', spaceId: '900' } },
        'GET /wiki/api/v2/pages/111/restriction-state': { body: { state: 'OPEN' } },
        'GET /wiki/api/v2/spaces/900/permissions': {
          body: { results: [{ principal: { type: 'group', id: 'gid-approvers' }, operation: { key: 'read', targetType: 'space' } }, { principal: { type: 'group', id: 'gid-contractors' }, operation: { key: 'read', targetType: 'space' } }] },
        },
      },
    });
    await call('selectModelSource', { source: 'live', projectKeys: ['FIN', 'FIN2'], confluencePageIds: ['111'] });
    const r = await call('applyMilpRepair', { applyLive: true });
    expect(r).toMatchObject({ ok: true, appliedLive: true, simulated: true, live: { enforcementUpdated: true } });
    expect(r.live.manualSteps.map((o: any) => o.channel)).toEqual(['confluence']);
    expect(r.live.verification.violations.map((v: any) => v.key)).toEqual(['INV-PHI-04|confluence|111']);
    expect(r.live.verification.certificate).toBeNull();
    // The proposal restricts the page; Jira and Confluence do not yet, and enforcement must say so.
    expect(r.model.confluenceLinks[0].allowedGroups).toEqual(['approvers']);
    expect(store.read('live-model:FIN').confluenceLinks[0].allowedGroups).toEqual(['approvers', 'contractors']);
    expect(store.read('live-model:FIN').transitions.find((t: any) => t.name === 'Reopen').postFunctions).toEqual(['system:clear-resolution']);
    expect((await call('getBootstrapState')).origin).toMatchObject({ simulated: true, appliedLive: true });
    expect(store.read('repair-base:acc-admin').confluenceLinks[0].allowedGroups).toEqual(['approvers', 'contractors']);
  });
  it('leaves the enforced model alone when Jira rejects the update', async () => {
    const { call, store } = liveApp({ overrides: { 'POST /rest/api/3/workflows/update': { status: 409, body: { errorMessages: ['Version conflict'] } } } });
    await call('selectModelSource', { source: 'live', projectKeys: ['FIN', 'FIN2'] });
    const before = store.data.get('live-model:FIN');
    expect(await call('applyMilpRepair', { applyLive: true })).toMatchObject({ ok: false, appliedLive: false, error: expect.stringContaining('Version conflict') });
    expect(store.data.get('live-model:FIN')).toBe(before);
  });
  it('checks administrator rights on the server before a live apply', async () => {
    const { call, store, api } = liveApp();
    await call('selectModelSource', { source: 'live', projectKeys: ['FIN', 'FIN2'] });
    const other = createUiHandlers({ store, api: () => mockSite({ admin: false }), now: () => new Date() });
    const r: any = await other.applyMilpRepair({ payload: { applyLive: true }, accountId: 'acc-admin', context: {} });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/admin/i) });
    expect(api.calls.some((c) => c.path.includes('workflows/update'))).toBe(false);
  });
});

describe('seedDemoWorkflow and setValidatorMode', () => {
  it('runs the seeder', async () => {
    expect(await app().call('seedDemoWorkflow', { blueprintId: 'sox' })).toMatchObject({ ok: true, mode: 'DIGITAL_TWIN_SANDBOX' });
    expect(await app().call('seedDemoWorkflow', { blueprintId: 'gdpr' })).toMatchObject({ ok: false });
  });
  it('lets only an administrator change enforcement', async () => {
    const admin = app();
    expect(await admin.call('setValidatorMode', { projectKey: 'FIN', mode: 'audit-open' })).toMatchObject({ ok: true });
    expect(admin.store.read('validator-mode:FIN')).toBe('audit-open');
    const user = app({ admin: false });
    expect(await user.call('setValidatorMode', { projectKey: 'FIN', mode: 'audit-open' })).toMatchObject({ ok: false });
    expect(user.store.read('validator-mode:FIN')).toBeUndefined();
    expect(await admin.call('setValidatorMode', { projectKey: 'FIN', mode: 'off' })).toMatchObject({ ok: false });
  });
});

describe('getIssueCompliancePanel consent', () => {
  // Opening an issue may be somebody's first contact with the app, before any admin page.
  const consentError = Object.assign(new Error('Authentication Required'), { name: 'NEEDS_AUTHENTICATION_ERR' });
  const refusing = () => createUiHandlers({ store: memoryStore(), api: () => ({ requestJira: async () => { throw consentError; }, requestConfluence: async () => { throw consentError; } }) });
  it('lets the missing-consent error reach Forge, which then shows its consent screen', async () => {
    await expect(refusing().getIssueCompliancePanel({ payload: { issueKey: 'FIN-9' }, accountId: 'u', context: {} })).rejects.toBe(consentError);
  });
  it('still answers any other failure with an error object', async () => {
    const other = createUiHandlers({ store: memoryStore(), api: () => ({ requestJira: async () => { throw new Error('socket closed'); }, requestConfluence: async () => { throw new Error('socket closed'); } }) });
    expect(await other.getIssueCompliancePanel({ payload: { issueKey: 'FIN-9' }, accountId: 'u', context: {} })).toMatchObject({ ok: false, error: expect.stringContaining('socket closed') });
  });
});

describe('getIssueCompliancePanel', () => {
  const issue = (statusId: string, security?: string) => ({
    'GET /rest/api/3/issue/FIN-9': {
      body: {
        fields: { project: { key: 'FIN' }, status: { id: statusId, name: 'In Review', statusCategory: { key: 'indeterminate' } }, creator: { accountId: 'acc-dev-1' }, ...(security ? { security: { id: '2', name: security } } : {}) },
        changelog: { total: 1, histories: [{ id: '1', created: '2026-11-20T08:00:00.000+0000', author: { accountId: 'acc-dev-1', displayName: 'Dev One' }, items: [{ fieldId: 'status', from: '10000', to: '10001' }] }] },
      },
    },
    'GET /rest/api/3/serverInfo': { body: { baseUrl: 'https://x' } },
    'GET /rest/api/3/issue/FIN-9/remotelink': { body: [{ application: { type: 'com.atlassian.confluence' }, globalId: 'appId=a&pageId=111', object: { title: 'Ledger', url: 'https://x/wiki/pages/viewpage.action?pageId=111' } }] },
    'GET /wiki/api/v2/pages/111': { body: { id: '111', title: 'Ledger', spaceId: '900' } },
    'GET /wiki/api/v2/pages/111/restriction-state': { body: { state: 'OPEN' } },
    'GET /wiki/api/v2/spaces/900/permissions': { body: { results: [{ principal: { type: 'group', id: 'gid-contractors' }, operation: { key: 'read', targetType: 'space' } }] } },
  });
  const panel = async (account: string, options: { model?: boolean; status?: string; security?: string; site?: SiteOptions } = {}) => {
    const setup = app({ ...options.site, overrides: { ...issue(options.status ?? '10001', options.security), ...options.site?.overrides } });
    if (options.model !== false) await setup.call('selectModelSource', { source: 'live', projectKeys: ['FIN'] });
    return setup.call('getIssueCompliancePanel', { issueKey: 'FIN-9' }, account);
  };

  it('reports status, security, authorship, exposure and the project proof state', async () => {
    const r = await panel('acc-apr-1', { security: 'Confidential' });
    expect(r).toMatchObject({
      ok: true,
      issueKey: 'FIN-9',
      projectKey: 'FIN',
      status: { id: '10001', name: 'In Review' },
      security: { secured: true, levelName: 'Confidential' },
      certificate: { status: 'VIOLATIONS', mode: 'enforce-closed', scannedAt: '2026-11-25T12:00:00.000Z' },
      confluence: { pages: [{ pageId: '111', state: 'EXPOSED', exposedGroups: ['contractors'] }] },
    });
    expect(r.sod.priorSubmitters).toEqual([{ accountId: 'acc-dev-1', displayName: 'Dev One', transitionName: 'Submit for review', at: '2026-11-20T08:00:00.000+0000' }]);
    expect(r.sod.canCurrentUserApprove).toBe(true);
  });
  it('tells the submitter they cannot approve their own issue, and why', async () => {
    const r = await panel('acc-dev-1');
    expect(r.sod).toMatchObject({ canCurrentUserApprove: false, reason: expect.stringContaining('INV-SOD-01') });
    expect(r.sod.reason).toContain('2026-11-20 08:00 UTC');
    expect(r.sod.reason).not.toMatch(/T08:00|\+0000/);
  });
  it('says no approval is pending outside an approval status', async () => {
    expect((await panel('acc-apr-1', { status: '10000' })).sod).toMatchObject({ canCurrentUserApprove: null, reason: expect.stringMatching(/no approval/i) });
  });
  it('claims nothing without an enforced model', async () => {
    const r = await panel('acc-apr-1', { model: false });
    expect(r).toMatchObject({ ok: true, certificate: { status: 'NO_LIVE_MODEL', digest: null }, sod: { canCurrentUserApprove: null } });
  });
  it('degrades to unverified when Confluence is unreadable', async () => {
    const r = await panel('acc-apr-1', { site: { overrides: { 'GET /wiki/api/v2/pages/111': { status: 403 } } } });
    expect(r.confluence.pages).toEqual([{ pageId: '111', title: 'Ledger', state: 'UNVERIFIED', exposedGroups: [], reason: 'The app could not read this page or who can open it.' }]);
    expect(r.confluence.warnings.length).toBeGreaterThan(0);
  });
  it('lists a link it could not check as unverified, instead of saying no page is linked', async () => {
    const link = { id: 10000, application: {}, object: { title: 'Old ledger', url: 'https://x/wiki/display/FIN/Ledger' } };
    const r = await panel('acc-apr-1', { site: { overrides: { 'GET /rest/api/3/issue/FIN-9/remotelink': { body: [link] } } } });
    expect(r.confluence.pages).toEqual([
      { pageId: 'link:10000', title: 'Old ledger', state: 'UNVERIFIED', exposedGroups: [], reason: 'The app could not tell which page this link opens, so it did not check who can read it.' },
    ]);
  });
  it('lists checked and unchecked links together', async () => {
    const links = [
      { id: 10000, application: {}, object: { title: 'Other', url: 'https://other.atlassian.net/wiki/spaces/FIN/pages/222/Spec' } },
      { id: 10001, application: {}, object: { title: 'Ledger', url: 'https://x/wiki/spaces/FIN/pages/111/Ledger' } },
    ];
    const r = await panel('acc-apr-1', { site: { overrides: { 'GET /rest/api/3/issue/FIN-9/remotelink': { body: links } } } });
    expect(r.confluence.pages.map((p: any) => [p.pageId, p.state])).toEqual([['111', 'EXPOSED'], ['link:10000', 'UNVERIFIED']]);
  });
  it('reports a proof certificate for a compliant live configuration', async () => {
    const workflow = liveWorkflow();
    workflow.transitions[2].conditions = { operation: 'ALL', conditions: [{ ruleKey: 'system:restrict-issue-transition', parameters: { groupIds: 'gid-approvers' } }], conditionGroups: [] };
    workflow.transitions[5].actions = [{ ruleKey: 'system:update-field', parameters: { field: 'resolution', value: '', mode: 'replace' } }];
    const r = await panel('acc-apr-1', { site: { workflow, scheme: permissionScheme() } });
    expect(r.certificate).toMatchObject({ status: 'PROVEN', soundness: 'exact', digest: expect.stringMatching(/^[0-9a-f]{64}$/), violationCount: 0 });
    // This site has nothing confidential, so the panel must not count that check as tested.
    expect(r.certificate.emptyChecks).toContain('INV-PHI-04');
  });
  it('tells the panel that a team-managed resolution result is assumed', async () => {
    const workflow = { ...liveWorkflow(), scope: { type: 'PROJECT', project: { id: '101' } } };
    const r = await panel('acc-apr-1', { site: { workflow, scheme: permissionScheme() } });
    expect(r.certificate.assumedChecks).toEqual(['INV-INT-05']);
  });
  /** The same item, but created and submitted by somebody no group or role holds. */
  const submittedByOutsider = {
    'GET /rest/api/3/issue/FIN-9': {
      body: {
        fields: { project: { key: 'FIN' }, status: { id: '10001', name: 'In Review', statusCategory: { key: 'indeterminate' } }, creator: { accountId: 'acc-outsider' } },
        changelog: { total: 1, histories: [{ id: '1', created: '2026-11-20T08:00:00.000+0000', author: { accountId: 'acc-outsider', displayName: 'Outsider' }, items: [{ fieldId: 'status', from: '10000', to: '10001' }] }] },
      },
    },
  };
  it('tells a viewer the scan missed that the history stops them approving', async () => {
    const r = await panel('acc-outsider', { site: { overrides: submittedByOutsider } });
    expect(r.sod.canCurrentUserApprove).toBe(false);
    expect(r.sod.reason).toContain('INV-SOD-01 (runtime changelog)');
  });
  it('still does not assess a missed viewer the history does not stop, and never calls them eligible', async () => {
    const r = await panel('acc-somebody-else', { site: { overrides: submittedByOutsider } });
    expect(r.sod.canCurrentUserApprove).toBeNull();
    expect(r.sod.reason).toContain('was not in the last scan');
  });
  it('lists the administrator who runs the scan', async () => {
    const setup = app({ overrides: { 'GET /rest/api/3/user': { body: { accountId: 'acc-outsider', accountType: 'atlassian', displayName: 'Scanning Admin', active: true } } } });
    const r = await setup.call('selectModelSource', { source: 'live', projectKeys: ['FIN'] }, 'acc-outsider');
    expect(r.model.users.map((u: any) => u.accountId)).toContain('acc-outsider');
  });
  const pageReadBy = (principals: Array<{ type: string; id: string }>) => ({
    'GET /wiki/api/v2/spaces/900/permissions': { body: { results: principals.map((principal) => ({ principal, operation: { key: 'read', targetType: 'space' } })) } },
  });
  it.each([
    ['somebody has access individually', pageReadBy([{ type: 'user', id: 'acc-solo' }]), 'People have access individually, and this panel does not check individual people.'],
    ['a reader cannot be identified', pageReadBy([{ type: 'role', id: 'r1' }]), 'Some who can read it could not be identified.'],
    ['the page cannot be read', { 'GET /wiki/api/v2/pages/111': { status: 403 } }, 'The app could not read this page or who can open it.'],
  ])('says why a linked page is unverified when %s', async (_case, overrides, why) => {
    const r = await panel('acc-apr-1', { site: { overrides } });
    expect(r.confluence.pages[0].state).toBe('UNVERIFIED');
    expect(r.confluence.pages[0].reason).toContain(why);
  });
  it('says why when the members of a group that can read it cannot be checked', async () => {
    const r = await panel('acc-apr-1', { model: false, site: { overrides: { 'GET /rest/api/3/group/member': { status: 403 } } } });
    expect(r.confluence.pages[0]).toMatchObject({ state: 'UNVERIFIED', reason: 'The members of 1 group could not all be checked.' });
  });
  it('gives no reason where nothing is unverified', async () => {
    const r = await panel('acc-apr-1');
    expect(r.confluence.pages[0].state).not.toBe('UNVERIFIED');
    expect(r.confluence.pages[0].reason).toBeUndefined();
  });
  it('takes the issue key from the panel context and rejects a malformed one', async () => {
    const setup = app({ overrides: issue('10001') });
    expect(await setup.call('getIssueCompliancePanel', {}, 'acc-apr-1', { extension: { issue: { key: 'FIN-9' } } })).toMatchObject({ ok: true });
    expect(await setup.call('getIssueCompliancePanel', { issueKey: '../FIN-9' })).toMatchObject({ ok: false });
  });
  it('reports an unreadable issue as an error', async () => {
    expect(await app().call('getIssueCompliancePanel', { issueKey: 'FIN-404' })).toMatchObject({ ok: false, error: expect.stringContaining('404') });
  });
});
