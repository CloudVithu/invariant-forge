import { describe, expect, it } from 'vitest';
import { evaluateTransition, loadBlueprintAction, repairAction, traceAction, verifyAction, type ModelStore } from '../src/services/actions';
import type { GovernanceModel } from '../src/types/governance';
import { any, byId, cleanModel, inGroup, isApproverField, variant } from './fixtures';

/** Same contract as Forge KVS: values round-trip through JSON. */
function memoryStore(seed: Record<string, GovernanceModel> = {}): ModelStore & { data: Map<string, string> } {
  const data = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    data,
    get: async (key) => (data.has(key) ? JSON.parse(data.get(key)!) : undefined),
    set: async (key, value) => void data.set(key, JSON.stringify(value)),
    delete: async (key) => void data.delete(key),
  };
}

describe('proof actions', () => {
  it('loads a blueprint as the caller\'s own working model, then verifies it by default', async () => {
    const store = memoryStore();
    expect(await loadBlueprintAction(store, 'u1', { framework: 'HIPAA' })).toMatchObject({ ok: true, modelId: 'blueprint-hipaa' });
    expect(await verifyAction(store, 'u1', {})).toMatchObject({ ok: true, modelId: 'blueprint-hipaa', certified: false });
    expect(await verifyAction(store, 'u2', {})).toMatchObject({ ok: false, error: expect.stringContaining('No working model') });
  });
  it('verifies a named blueprint without any stored model or account', async () => {
    const r = await verifyAction(memoryStore(), null, { model: 'sox' });
    expect(r).toMatchObject({ ok: true, certified: false, certificate: null });
    if (r.ok) expect(r.violations.length).toBeGreaterThan(4);
  });
  it('returns the certificate for a clean model', async () => {
    const r = await verifyAction(memoryStore({ 'working-model:u1': cleanModel() }), 'u1', { model: 'working' });
    // This fixture has nothing confidential, so that check had nothing to test.
    expect(r).toMatchObject({ ok: true, certified: true, emptyChecks: [{ invariant: 'INV-PHI-04' }], certificate: { verdict: 'UNSAT', soundness: 'exact' } });
  });
  it('rejects unknown model and framework names instead of guessing', async () => {
    expect(await verifyAction(memoryStore(), 'u1', { model: 'gdpr' })).toMatchObject({ ok: false });
    expect(await loadBlueprintAction(memoryStore(), 'u1', { framework: 'gdpr' })).toMatchObject({ ok: false });
    expect(await loadBlueprintAction(memoryStore(), null, { framework: 'sox' })).toMatchObject({ ok: false });
  });
  it('traces one invariant, or all of them', async () => {
    const one = await traceAction(memoryStore(), null, { model: 'sox', invariant: 'inv-sod-01' });
    expect(one.ok && one.traces.every((t) => t.invariant === 'INV-SOD-01' && t.steps.length > 0)).toBe(true);
    const all = await traceAction(memoryStore(), null, { model: 'sox' });
    expect(all.ok && new Set(all.traces.map((t) => t.invariant)).size).toBe(5);
    expect(await traceAction(memoryStore(), null, { model: 'sox', invariant: 'SOD' })).toMatchObject({ ok: false });
  });
  it('synthesizes a patch, with or without the comparison', async () => {
    const full = await repairAction(memoryStore(), null, { model: 'fda' });
    expect(full).toMatchObject({ ok: true, status: 'REPAIRED', remainingViolations: 0 });
    expect(full.ok && full.comparison).toBeTruthy();
    const bare = await repairAction(memoryStore(), null, { model: 'fda', includeNaiveComparison: 'false' });
    expect(bare.ok && bare.comparison).toBeUndefined();
  });
  it('reports a malformed stored model as an error', async () => {
    const broken = { ...cleanModel(), users: [] };
    expect(await verifyAction(memoryStore({ 'working-model:u1': broken }), 'u1', {})).toMatchObject({ ok: false, error: expect.stringContaining('no users') });
  });
});

describe('workflow validator gate', () => {
  const flawed = () => variant((x) => (byId(x.transitions, 'approve').conditions = any(inGroup('approvers'), isApproverField)));
  const event = (from: string, to: string, accountId = 'dev-1', key: string | null = 'CHG-7') => ({
    issue: key === null ? undefined : { key },
    transition: { from: { id: from }, to: { id: to } },
    user: { accountId },
  });
  const gate = (m: GovernanceModel | null, e: ReturnType<typeof event>) =>
    evaluateTransition(memoryStore(m ? { 'live-model:CHG': m } : {}), e);

  it('allows a transition no violation involves', async () => {
    expect(await gate(flawed(), event('todo', 'review'))).toEqual({ result: true });
    expect(await gate(cleanModel(), event('review', 'approved', 'app-1'))).toEqual({ result: true });
  });
  it('blocks a violating transition for the class that can exploit it, naming the invariant', async () => {
    const r = await gate(flawed(), event('review', 'approved', 'dev-2'));
    expect(r.result).toBe(false);
    expect(r.errorMessage).toContain('INV-SOD-01');
  });
  it('does not block somebody outside the exploiting class', async () => {
    expect(await gate(flawed(), event('review', 'approved', 'app-1'))).toEqual({ result: true });
  });
  it('blocks integrity defects for everyone', async () => {
    const m = variant((x) => (byId(x.transitions, 'deploy').postFunctions = []));
    const r = await gate(m, event('approved', 'done', 'rel-1'));
    expect(r).toMatchObject({ result: false, errorMessage: expect.stringContaining('INV-INT-05') });
  });
  it.each([
    ['no model for the project', null, event('todo', 'review')],
    ['a transition the model does not know', cleanModel(), event('todo', 'done')],
    ['a user the model does not know', cleanModel(), event('todo', 'review', 'stranger')],
    ['no issue key', cleanModel(), event('todo', 'review', 'dev-1', null)],
    ['a malformed model', { ...cleanModel(), users: [] }, event('todo', 'review')],
  ])('fails closed on %s', async (_name, m, e) => {
    const r = await gate(m, e);
    expect(r.result).toBe(false);
    expect(r.errorMessage!.length).toBeGreaterThan(20);
  });
  it('fails closed when storage fails', async () => {
    const store: ModelStore = { get: async () => Promise.reject(new Error('KVS down')), set: async () => {}, delete: async () => {} };
    expect(await evaluateTransition(store, event('todo', 'review'))).toMatchObject({ result: false });
  });
});
