import { privacy } from '@forge/api';
import { LIMIT as SDK_LIMIT } from '@forge/api/out/privacy';
import { describe, expect, it, vi } from 'vitest';
import { SYNTHETIC_USER_ID } from '../src/adapters/jiraScan';
import { loadBlueprint } from '../src/blueprints';
import { verifyGovernanceModel } from '../src/engine/modelChecker';
import { createUiHandlers } from '../src/resolvers/uiResolver';
import { evaluateTransition, loadBlueprintAction, saveWorkingModel, storeKeys, type ModelStore } from '../src/services/actions';
import { createKvStore } from '../src/services/kvStore';
import { REPORT_LIMIT, runPrivacyReportingCycle, type ReportFunction } from '../src/services/privacyLifecycle';
import { readRegistry, REDACTED_ACCOUNT } from '../src/services/privacyRegistry';
import type { GovernanceModel } from '../src/types/governance';
import { purgeConsequence } from '../ui/lib/privacy';
import { any, cleanModel, inGroup, user } from './fixtures';
import { mockSite, type SiteOptions } from './jiraFixtures';

type Store = ModelStore & { data: Map<string, string>; read<T = any>(key: string): T | undefined; failDeletes: Set<string> };
function memoryStore(): Store {
  const data = new Map<string, string>();
  const failDeletes = new Set<string>();
  const read = (key: string) => (data.has(key) ? JSON.parse(data.get(key)!) : undefined);
  return {
    data,
    read,
    failDeletes,
    get: async (key) => read(key),
    set: async (key, value) => void data.set(key, JSON.stringify(value)),
    delete: async (key) => {
      if (failDeletes.has(key)) throw new Error('KVS unavailable');
      data.delete(key);
    },
    listKeys: async (prefix) => [...data.keys()].filter((k) => k.startsWith(prefix)),
  };
}
const everything = (store: Store) => [...store.data].map(([k, v]) => `${k}=${v}`).join('\n');

const T0 = new Date('2026-11-01T10:00:00.000Z');
const days = (n: number) => new Date(T0.getTime() + n * 86_400_000);
const PEOPLE_KEYS = (id: string) => [storeKeys.working(id), storeKeys.workingMeta(id), storeKeys.repairBase(id), storeKeys.liveSource(id), storeKeys.scanReport(id)];

/** A live model in which `ids` are people, wired into every place the engine can name one. */
function liveModel(ids: string[], projectKeys = ['FIN']): GovernanceModel {
  const m = cleanModel();
  m.framework = 'CUSTOM_LIVE';
  m.modelId = `live-${projectKeys.join('-')}`;
  m.users = ids.map((id) => user(id, ['devs'], { displayName: `Person ${id}`, projectRoles: { [projectKeys[0]]: ['lead'] } }));
  m.projects = projectKeys.map((projectKey) => ({ ...m.projects[0], projectKey }));
  return m;
}
async function enforce(store: Store, model: GovernanceModel, scannedAt = T0) {
  for (const { projectKey } of model.projects) {
    await store.set(storeKeys.live(projectKey), model);
    await store.set(storeKeys.liveMeta(projectKey), { scannedAt: scannedAt.toISOString(), digest: 'abc' });
  }
  await store.set(storeKeys.privacyIndex, { callerAccountIds: {}, enforcedProjectKeys: model.projects.map((p) => p.projectKey) });
}
const reporter = (answers: Record<string, 'closed' | 'updated'> = {}) =>
  vi.fn<ReportFunction>(async (accounts) => accounts.flatMap((a) => (answers[a.accountId] ? [{ accountId: a.accountId, status: answers[a.accountId] }] : [])));
const sent = (fn: ReturnType<typeof reporter>) => fn.mock.calls.flatMap(([accounts]) => accounts);
const ids = (fn: ReturnType<typeof reporter>) => sent(fn).map((a) => a.accountId).sort();
const run = (store: Store, fn: ReportFunction, at = T0) => runPrivacyReportingCycle(store, fn, { now: () => at });

describe('privacy registry', () => {
  it('records the real caller, and none of a blueprint’s invented people', async () => {
    const store = memoryStore();
    await saveWorkingModel(store, 'real-1', loadBlueprint('sox'), { source: 'sox', simulated: false, appliedLive: false }, T0);
    expect(await readRegistry(store)).toMatchObject({ callerAccountIds: { 'real-1': T0.toISOString() }, enforcedProjectKeys: [] });
    const fn = reporter();
    await run(store, fn);
    expect(ids(fn)).toEqual(['real-1']);
  });
  it('records callers who load through Rovo or MCP', async () => {
    const store = memoryStore();
    await loadBlueprintAction(store, 'mcp-1', { framework: 'fda' });
    expect(Object.keys((await readRegistry(store)).callerAccountIds)).toEqual(['mcp-1']);
  });
  it('keeps the age of the retrieved data when only a simulation is saved', async () => {
    const store = memoryStore();
    await saveWorkingModel(store, 'a', liveModel(['p1']), { source: 'live', simulated: false, appliedLive: false }, T0);
    await saveWorkingModel(store, 'a', liveModel(['p1']), { source: 'live', simulated: true, appliedLive: false }, days(3));
    expect((await readRegistry(store)).callerAccountIds.a).toBe(T0.toISOString());
    await saveWorkingModel(store, 'a', liveModel(['p1']), { source: 'live', simulated: false, appliedLive: false }, days(5));
    expect((await readRegistry(store)).callerAccountIds.a).toBe(days(5).toISOString());
  });
  it('drops live data that a newly loaded model has made useless', async () => {
    const store = memoryStore();
    for (const key of [storeKeys.repairBase('a'), storeKeys.liveSource('a'), storeKeys.scanReport('a')]) await store.set(key, { old: true });
    await saveWorkingModel(store, 'a', loadBlueprint('clean'), { source: 'clean', simulated: false, appliedLive: false }, T0);
    expect([...store.data.keys()].sort()).toEqual([storeKeys.privacyIndex, storeKeys.workingMeta('a'), storeKeys.working('a')].sort());
  });
  it('registers the caller before writing, so no stored data can go unlisted', async () => {
    const store = memoryStore();
    const set = store.set;
    store.set = async (key, value) => {
      if (key.startsWith('working-model:')) throw new Error('KVS unavailable');
      await set(key, value);
    };
    await expect(saveWorkingModel(store, 'a', loadBlueprint('sox'), { source: 'sox', simulated: false, appliedLive: false }, T0)).rejects.toThrow();
    expect(Object.keys((await readRegistry(store)).callerAccountIds)).toEqual(['a']);
  });
});

describe('reporting', () => {
  it('uses the limit the Forge SDK uses', () => {
    expect([REPORT_LIMIT, SDK_LIMIT]).toEqual([90, 90]);
  });
  it('sends more than 90 accounts in batches, one at a time, each account once', async () => {
    const store = memoryStore();
    const people = Array.from({ length: 205 }, (_, i) => `acc-${i}`);
    await enforce(store, liveModel(people, ['FIN', 'FIN2']));
    let inFlight = 0;
    let most = 0;
    const fn = vi.fn<ReportFunction>(async () => {
      most = Math.max(most, ++inFlight);
      await Promise.resolve();
      inFlight--;
      return [];
    });
    expect(await run(store, fn)).toMatchObject({ status: 'completed', accountsReported: 205, failedBatches: 0 });
    expect(fn.mock.calls.map(([a]) => a.length)).toEqual([90, 90, 25]);
    expect(most).toBe(1);
    expect(ids(fn)).toEqual([...people].sort());
  });
  it('never reports invented, anonymous or redacted accounts', async () => {
    const store = memoryStore();
    await enforce(store, liveModel(['real-a', SYNTHETIC_USER_ID, 'unknown', REDACTED_ACCOUNT]));
    await store.set(storeKeys.live('BLU'), loadBlueprint('sox'));
    await saveWorkingModel(store, 'caller', loadBlueprint('hipaa'), { source: 'hipaa', simulated: false, appliedLive: false }, T0);
    const fn = reporter();
    await run(store, fn);
    expect(ids(fn)).toEqual(['caller', 'real-a']);
  });
  it('finds people named only by a rule, a grant or the raw workflow', async () => {
    const store = memoryStore();
    const m = liveModel(['listed']);
    m.permissionGrants.EDIT_ISSUES.push({ type: 'user', parameter: 'only-in-grant' });
    m.transitions[0].conditions = any(inGroup('devs'), { kind: 'rule', ruleKey: 'system:user-is-account', parameters: { accountId: 'only-in-rule,listed' } });
    await saveWorkingModel(store, 'caller', m, { source: 'live', simulated: false, appliedLive: false }, T0);
    await store.set(storeKeys.liveSource('caller'), { grants: [{ holderKey: 'user:only-in-scheme' }], raw: { workflow: { transitions: [{ actions: [{ parameters: { accountId: 'only-in-raw' } }] }] } } });
    const fn = reporter();
    await run(store, fn);
    expect(ids(fn)).toEqual(['caller', 'listed', 'only-in-grant', 'only-in-raw', 'only-in-rule', 'only-in-scheme']);
  });
  it('sends the age of the oldest copy still stored', async () => {
    const store = memoryStore();
    await enforce(store, liveModel(['p1']), days(-20));
    await saveWorkingModel(store, 'p1', liveModel(['p1']), { source: 'live', simulated: false, appliedLive: false }, days(-2));
    const fn = reporter();
    await run(store, fn);
    expect(sent(fn)).toEqual([{ accountId: 'p1', updatedAt: days(-20).toISOString() }]);
  });
  it('asks Forge by default', async () => {
    const store = memoryStore();
    await enforce(store, liveModel(['p1']));
    const spy = vi.spyOn(privacy, 'reportPersonalData').mockResolvedValue([]);
    try {
      await runPrivacyReportingCycle(store);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
  it('reports nothing when nothing is stored', async () => {
    const fn = reporter();
    expect(await run(memoryStore(), fn)).toMatchObject({ status: 'completed', accountsReported: 0 });
    expect(fn).not.toHaveBeenCalled();
  });
  it('forgets callers and projects that no longer hold any data', async () => {
    const store = memoryStore();
    await store.set(storeKeys.privacyIndex, { callerAccountIds: { gone: T0.toISOString() }, enforcedProjectKeys: ['OLD'] });
    const fn = reporter();
    await run(store, fn);
    expect(fn).not.toHaveBeenCalled();
    expect(await readRegistry(store)).toMatchObject({ callerAccountIds: {}, enforcedProjectKeys: [] });
  });
  it('recovers entries that a lost registry write missed', async () => {
    const store = memoryStore();
    await saveWorkingModel(store, 'caller-x', loadBlueprint('sox'), { source: 'sox', simulated: false, appliedLive: false }, T0);
    await enforce(store, liveModel(['p1']));
    await store.set(storeKeys.privacyIndex, { callerAccountIds: {}, enforcedProjectKeys: [] });
    const fn = reporter();
    await run(store, fn);
    expect(ids(fn)).toEqual(['caller-x', 'p1']);
    expect(Object.keys((await readRegistry(store)).callerAccountIds)).toEqual(['caller-x']);
    expect((await readRegistry(store)).enforcedProjectKeys).toEqual(['FIN']);
    // Their age is unknown, so the oldest possible one is sent.
    expect(sent(fn).find((a) => a.accountId === 'caller-x')!.updatedAt).toBe('1970-01-01T00:00:00.000Z');
  });
  it('does not overwrite an entry added while it was running', async () => {
    const store = memoryStore();
    await enforce(store, liveModel(['gone']));
    await run(store, async (accounts) => {
      await saveWorkingModel(store, 'late', loadBlueprint('sox'), { source: 'sox', simulated: false, appliedLive: false }, T0);
      return accounts.map((a) => ({ accountId: a.accountId, status: 'closed' }));
    });
    expect(Object.keys((await readRegistry(store)).callerAccountIds)).toEqual(['late']);
  });
  it('ignores a second invocation within the week', async () => {
    const store = memoryStore();
    await enforce(store, liveModel(['p1']));
    const fn = reporter();
    await run(store, fn);
    expect(await run(store, fn, days(0.01))).toMatchObject({ status: 'skipped' });
    expect(await run(store, fn, days(7))).toMatchObject({ status: 'completed' });
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe('closed accounts', () => {
  /** A closed person who used the app, was scanned by another user, and is enforced in two projects. */
  async function scattered() {
    const store = memoryStore();
    const closed = '712020:0a1b-closed';
    const lookalike = `${closed}-not`;
    const model = liveModel([closed, lookalike, 'staying'], ['FIN', 'FIN2']);
    model.users[0].groups = ['devs', `confluence-reader:${closed}`];
    model.permissionGrants.EDIT_ISSUES.push({ type: 'user', parameter: closed });
    model.transitions[0].conditions = any(inGroup('devs'), { kind: 'rule', ruleKey: 'system:user-is-account', parameters: { accountId: `staying,${closed},${lookalike}` } });
    model.confluenceLinks = [{ pageId: '1', title: 'P', attachedToConfidentialFlow: false, allowedGroups: [`confluence-reader:${closed}`], anonymousAccess: false }];
    await enforce(store, model);
    await saveWorkingModel(store, closed, model, { source: 'live', simulated: false, appliedLive: false }, T0);
    for (const key of [storeKeys.repairBase(closed), storeKeys.liveSource(closed), storeKeys.scanReport(closed)]) await store.set(key, model);
    await saveWorkingModel(store, 'staying', model, { source: 'live', simulated: true, appliedLive: false }, T0);
    await store.set(storeKeys.repairBase('staying'), model);
    await store.set(storeKeys.liveSource('staying'), { grants: [{ holderKey: `user:${closed}` }], raw: { workflow: {} } });
    return { store, closed, lookalike };
  }
  const withoutLookalike = (text: string, closed: string, lookalike: string) => text.split(lookalike).join('<lookalike>').includes(closed);

  it('reports and erases someone named only by the Create issues grant', async () => {
    const store = memoryStore();
    const only = '712020:create-only';
    const model = liveModel(['staying']);
    model.permissionGrants.CREATE_ISSUES = [{ type: 'user', parameter: only }];
    await enforce(store, model);
    const report = reporter({ [only]: 'closed' });
    expect(await run(store, report)).toMatchObject({ status: 'completed', closed: 1, erasureFailures: 0 });
    expect(ids(report)).toContain(only);
    expect(everything(store)).not.toContain(only);
  });
  it('leaves no trace of the account in any key or value', async () => {
    const { store, closed, lookalike } = await scattered();
    expect(await run(store, reporter({ [closed]: 'closed' }))).toMatchObject({ status: 'completed', closed: 1, erasureFailures: 0 });
    expect(withoutLookalike(everything(store), closed, lookalike)).toBe(false);
    expect(everything(store)).not.toContain(`Person ${closed}"`);
    for (const key of PEOPLE_KEYS(closed)) expect(store.data.has(key), key).toBe(false);
  });
  it('keeps everybody else, including an account whose id merely starts the same way', async () => {
    const { store, closed, lookalike } = await scattered();
    await run(store, reporter({ [closed]: 'closed' }));
    for (const key of [storeKeys.live('FIN'), storeKeys.live('FIN2'), storeKeys.working('staying'), storeKeys.repairBase('staying')]) {
      const m = store.read<GovernanceModel>(key)!;
      expect(m.users.map((u) => u.accountId).sort(), key).toEqual([lookalike, 'staying'].sort());
      expect(m.users.find((u) => u.accountId === lookalike)!.displayName).toBe(`Person ${lookalike}`);
      expect(JSON.stringify(m.transitions[0].conditions)).toContain(`staying,${REDACTED_ACCOUNT},${lookalike}`);
      expect(() => verifyGovernanceModel(m)).not.toThrow();
    }
    expect(store.data.has(storeKeys.liveSource('staying'))).toBe(false);
    expect(store.read(storeKeys.liveMeta('FIN'))).toEqual({ scannedAt: T0.toISOString(), digest: null });
    expect(Object.keys((await readRegistry(store)).callerAccountIds)).toEqual(['staying']);
  });
  it('removes a model that nobody is left in', async () => {
    const store = memoryStore();
    await enforce(store, liveModel(['only']));
    await run(store, reporter({ only: 'closed' }));
    expect([...store.data.keys()]).toEqual([storeKeys.privacyIndex]);
    expect((await readRegistry(store)).enforcedProjectKeys).toEqual([]);
  });
  it('keeps the account listed when erasure fails, and finishes next week', async () => {
    const { store, closed, lookalike } = await scattered();
    store.failDeletes.add(storeKeys.working(closed));
    expect(await run(store, reporter({ [closed]: 'closed' }))).toMatchObject({ status: 'incomplete', erasureFailures: 1 });
    expect((await readRegistry(store)).callerAccountIds[closed]).toBeDefined();
    store.failDeletes.clear();
    const fn = reporter({ [closed]: 'closed' });
    expect(await run(store, fn, days(7))).toMatchObject({ status: 'completed', erasureFailures: 0 });
    expect(withoutLookalike(everything(store), closed, lookalike)).toBe(false);
  });
  it('acts only on accounts it asked about', async () => {
    const store = memoryStore();
    // The stand-in user is stored but never reported, so no answer about it may be believed.
    await enforce(store, liveModel(['p1', SYNTHETIC_USER_ID]));
    await run(store, async () => [{ accountId: SYNTHETIC_USER_ID, status: 'closed' }]);
    expect(store.read<GovernanceModel>(storeKeys.live('FIN'))!.users.map((u) => u.accountId)).toEqual(['p1', SYNTHETIC_USER_ID]);
  });
});

describe('updated accounts', () => {
  it('erases the stale name, keeps the account, and does not keep reporting the old age', async () => {
    const store = memoryStore();
    await enforce(store, liveModel(['p1', 'p2']), days(-30));
    expect(await run(store, reporter({ p1: 'updated' }))).toMatchObject({ updated: 1, closed: 0 });
    expect(store.read<GovernanceModel>(storeKeys.live('FIN'))!.users.map((u) => u.displayName)).toEqual(['p1', 'Person p2']);
    const next = reporter();
    await run(store, next, days(7));
    expect(Object.fromEntries(sent(next).map((a) => [a.accountId, a.updatedAt]))).toEqual({ p1: T0.toISOString(), p2: days(-30).toISOString() });
  });
});

describe('failed reports', () => {
  const people = Array.from({ length: 200 }, (_, i) => `acc-${String(i).padStart(3, '0')}`);
  const rejectOn = (call: number, status: number) => {
    let n = 0;
    return vi.fn<ReportFunction>(async (accounts) => {
      if (++n === call) throw { status };
      return [{ accountId: accounts[0].accountId, status: 'closed' as const }];
    });
  };
  const seeded = async () => {
    const store = memoryStore();
    await enforce(store, liveModel(people));
    return store;
  };
  it('stops at a rate limit, after acting on what was already answered', async () => {
    const store = await seeded();
    const fn = rejectOn(2, 429);
    expect(await run(store, fn)).toMatchObject({ status: 'incomplete', accountsReported: 90, failedBatches: 1, closed: 1 });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(store.read<GovernanceModel>(storeKeys.live('FIN'))!.users).toHaveLength(199);
  });
  it('carries on past any other failed batch, so one bad batch cannot block the rest', async () => {
    const fn = rejectOn(1, 400);
    expect(await run(await seeded(), fn)).toMatchObject({ status: 'incomplete', accountsReported: 110, failedBatches: 1, closed: 2 });
    expect(fn).toHaveBeenCalledTimes(3);
  });
  it('may be retried at once when nothing got through', async () => {
    const store = await seeded();
    await run(store, async () => Promise.reject({ status: 503 }));
    expect((await readRegistry(store)).lastCycleAt).toBeUndefined();
    expect(await run(store, reporter(), days(0.01))).toMatchObject({ status: 'completed' });
  });
});

describe('createKvStore', () => {
  it('passes delete and key listing through', async () => {
    const data = new Map<string, unknown>([['a:1', 1], ['b:1', 2]]);
    const store = createKvStore({
      get: async (k) => data.get(k),
      set: async (k, v) => void data.set(k, v),
      delete: async (k) => void data.delete(k),
      listKeys: async (p) => [...data.keys()].filter((k) => k.startsWith(p)),
    });
    expect(await store.listKeys!('a:')).toEqual(['a:1']);
    await store.delete('a:1');
    expect(await store.get('a:1')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------
// Deletion controls
// ---------------------------------------------------------------------------------------------------

function app(site: SiteOptions = {}) {
  const store = memoryStore();
  const api = mockSite(site);
  const handlers = createUiHandlers({ store, api: () => api, now: () => T0 });
  const call = (name: keyof typeof handlers, payload: Record<string, unknown> = {}, accountId: string | null = 'acc-admin') =>
    handlers[name]({ payload, accountId, context: {} }) as Promise<any>;
  return { store, api, call };
}
const scan = (call: ReturnType<typeof app>['call'], accountId = 'acc-admin') => call('selectModelSource', { source: 'live', projectKeys: ['FIN', 'FIN2'] }, accountId);

describe('deleteMyStoredData', () => {
  it('deletes everything kept for the caller and answers with SOX without storing it', async () => {
    const { store, call } = app();
    await scan(call);
    await call('applyMilpRepair', { applyLive: false });
    for (const key of PEOPLE_KEYS('acc-admin')) expect(store.data.has(key), key).toBe(true);
    const r = await call('deleteMyStoredData');
    expect(r).toMatchObject({ ok: true, model: { modelId: 'blueprint-sox' }, origin: { source: 'sox', simulated: false, appliedLive: false }, scan: null });
    expect(r.verification.violations.length).toBeGreaterThan(0);
    for (const key of PEOPLE_KEYS('acc-admin')) expect(store.data.has(key), key).toBe(false);
    expect((await readRegistry(store)).callerAccountIds).toEqual({});
  });
  it('touches nobody else and no enforced model, and needs neither Jira nor admin rights', async () => {
    const { store, api, call } = app({ admin: false });
    await call('selectModelSource', { source: 'clean' }, 'other');
    await enforce(store, liveModel(['p1']));
    await call('selectModelSource', { source: 'fda' }, 'me');
    const before = [...store.data].filter(([k]) => !k.endsWith(':me') && k !== storeKeys.privacyIndex);
    const requests = api.calls.length;
    expect(await call('deleteMyStoredData', {}, 'me')).toMatchObject({ ok: true });
    expect([...store.data].filter(([k]) => k !== storeKeys.privacyIndex)).toEqual(before);
    expect(api.calls.length).toBe(requests);
  });
  it('ignores any account named in the request', async () => {
    const { store, call } = app();
    await call('selectModelSource', { source: 'clean' }, 'victim');
    await call('deleteMyStoredData', { accountId: 'victim' }, 'attacker');
    expect(store.data.has(storeKeys.working('victim'))).toBe(true);
  });
  it('needs a signed-in user and reports a failed deletion', async () => {
    const { store, call } = app();
    expect(await call('deleteMyStoredData', {}, null)).toMatchObject({ ok: false });
    await call('selectModelSource', { source: 'clean' });
    store.failDeletes.add(storeKeys.working('acc-admin'));
    expect(await call('deleteMyStoredData')).toMatchObject({ ok: false, error: expect.stringContaining('KVS unavailable') });
    expect((await readRegistry(store)).callerAccountIds['acc-admin']).toBeDefined();
  });
});

describe('purgeProjectEnforcedModel', () => {
  const event = { issue: { key: 'FIN-1' }, transition: { from: { id: '10001' }, to: { id: '10002' } } };
  it('is refused to anyone but a Jira administrator', async () => {
    const { store, call } = app({ admin: false });
    await enforce(store, liveModel(['p1']));
    const before = everything(store);
    expect(await call('purgeProjectEnforcedModel', { projectKey: 'FIN' })).toMatchObject({ ok: false, error: expect.stringMatching(/Administer Jira/) });
    expect(everything(store)).toBe(before);
  });
  it('deletes the model and its metadata for that project only, keeping the mode', async () => {
    const { store, call } = app();
    await scan(call);
    await call('setValidatorMode', { projectKey: 'FIN', mode: 'audit-open' });
    expect(await call('purgeProjectEnforcedModel', { projectKey: 'fin' })).toEqual({ ok: true, projectKey: 'FIN', mode: 'audit-open', hasEnforcedModel: false });
    expect([storeKeys.live('FIN'), storeKeys.liveMeta('FIN'), storeKeys.validatorMode('FIN'), storeKeys.live('FIN2')].map((k) => store.data.has(k))).toEqual([false, false, true, true]);
    expect((await readRegistry(store)).enforcedProjectKeys).toEqual(['FIN2']);
    const logged: string[] = [];
    expect(await evaluateTransition(store, event, { actorAccountId: 'acc-apr-1', log: (m) => logged.push(m) })).toEqual({ result: true });
    expect(logged[0]).toMatch(/there is no saved check for project/);
  });
  it('resets the mode only when asked with a real true, after which the validator blocks', async () => {
    const { store, call } = app();
    await scan(call);
    await call('setValidatorMode', { projectKey: 'FIN', mode: 'audit-open' });
    await call('purgeProjectEnforcedModel', { projectKey: 'FIN', includeValidatorMode: 'false' });
    expect(store.data.has(storeKeys.validatorMode('FIN'))).toBe(true);
    expect(await call('purgeProjectEnforcedModel', { projectKey: 'FIN', includeValidatorMode: true })).toMatchObject({ mode: 'enforce-closed' });
    expect(store.data.has(storeKeys.validatorMode('FIN'))).toBe(false);
    expect(await evaluateTransition(store, event, { actorAccountId: 'acc-apr-1' })).toMatchObject({ result: false, errorMessage: expect.stringMatching(/there is no saved check for project/) });
  });
  it.each([[{}], [{ projectKey: '../x' }], [{ projectKey: 'A B' }]])('rejects bad input %j', async (payload) => {
    const { call, api } = app();
    expect(await call('purgeProjectEnforcedModel', payload)).toMatchObject({ ok: false });
    expect(api.calls).toEqual([]);
  });
});

describe('what the purge button warns about', () => {
  it('says transitions will be blocked unless audit-open stays in place', () => {
    expect(purgeConsequence('FIN', 'enforce-closed', false)).toMatch(/blocked/);
    expect(purgeConsequence('FIN', 'audit-open', true)).toMatch(/blocked/);
    expect(purgeConsequence('FIN', 'audit-open', false)).toMatch(/will pass unchecked/);
    expect(purgeConsequence('FIN', 'audit-open', false)).not.toMatch(/blocked/);
  });
});
