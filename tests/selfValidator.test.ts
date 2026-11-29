import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { APP_ID, compileWorkflow, VALIDATOR_MODULE_KEY, type RawRule, type RawWorkflow } from '../src/adapters/jiraCompiler';
import { emitWorkflow, emptyResolved } from '../src/adapters/jiraEmitter';
import { buildJiraPatchPreviewAndApply } from '../src/adapters/jiraPatch';
import { scanLiveJiraGovernance } from '../src/adapters/jiraScan';
import { loadBlueprint } from '../src/blueprints';
import { synthesizeRepair } from '../src/engine/cegarRepair';
import { describeRule, evalTransition, factsFor, initialIssueState, isUndecidableRule, Tri } from '../src/engine/guardEval';
import { enumerateKnobs } from '../src/engine/knobs';
import { verifyGovernanceModel, type VerificationResult } from '../src/engine/modelChecker';
import { isStuck, violationPersists } from '../src/engine/witness';
import { decideTransition, evaluateTransition, storeKeys, type ModelStore } from '../src/services/actions';
import type { ConditionNode, ConditionRule, GovernanceModel } from '../src/types/governance';
import { whyMissed } from '../ui/lib/explain';
import { masterVerdict, progressUnproven } from '../ui/lib/verdict';
import { any, byId, cleanModel, inGroup, isAssignee, opaque, status, transition, variant } from './fixtures';
import { liveWorkflow, mockSite } from './jiraFixtures';

const APP = 'cb47c25c-5876-42a2-a8a4-a34347f3e9c2';
const OTHER = '9df6d15f-1bbe-443e-be08-150309e8dbb0';
const ENV = 'f6a3bed3-737f-4e7a-8942-130df302b749';
const MODULE = 'invariant-transition-validator';
const extension = (app: string, module: string, env = ENV) => `ari:cloud:ecosystem::extension/${app}/${env}/static/${module}`;
/** The shape Atlassian's Workflows v2 capabilities document gives for a Forge validator. */
const forgeRule = (key: string, extra: Record<string, string> = {}): RawRule => ({
  id: 'rule-gate',
  ruleKey: 'forge:expression-validator',
  parameters: { key, config: '{}', id: 'a865ddf6-bb3f-4a7b-9540-c2f8b3f9f6c2', disabled: 'false', tag: '', ...extra },
});
const OWN = forgeRule(extension(APP, MODULE));

const GATE: ConditionRule = { kind: 'rule', ruleKey: 'invariant:self-validator', parameters: {} };
const gate = (m: GovernanceModel, ...ids: string[]) => {
  for (const id of ids) (byId(m.transitions, id).validators ??= []).push(structuredClone(GATE));
  return m;
};

function compiledValidator(rule: RawRule): ConditionRule {
  const workflow = {
    id: 'w',
    name: 'W',
    scope: { type: 'GLOBAL' },
    statuses: [{ statusReference: 'a' }, { statusReference: 'b' }],
    transitions: [{ id: '1', type: 'DIRECTED', name: 'Go', toStatusReference: 'b', links: [{ fromStatusReference: 'a' }], validators: [rule] }],
  } as unknown as RawWorkflow;
  const details = ['a', 'b'].map((r) => ({ statusReference: r, id: r, name: r, statusCategory: 'TODO' }));
  const node = compileWorkflow(workflow, details, { groupNameById: new Map(), roleNameById: new Map() }).transitions[0].validators![0];
  return node as ConditionRule;
}

/** The live workflow with the validator attached to the named transitions, by Jira transition id. */
function attached(workflow = liveWorkflow(), ids = ['21'], rule: RawRule = OWN) {
  for (const id of ids) workflow.transitions.find((t: any) => t.id === id)!.validators.push(structuredClone(rule));
  return workflow;
}
const scan = (site = mockSite()) => scanLiveJiraGovernance({ projectKeys: ['FIN', 'FIN2'] }, site);
const codes = (r: VerificationResult) => r.warnings.map((w) => w.code);
const messages = (r: VerificationResult, code: string) => r.warnings.filter((w) => w.code === code).map((w) => w.message).join('\n');

describe('recognising our own validator', () => {
  it('looks for the app id and validator module that the manifest declares', () => {
    const manifest = readFileSync('manifest.yml', 'utf8');
    expect(manifest).toContain(`id: ari:cloud:ecosystem::app/${APP_ID}`);
    expect(manifest.match(/jira:workflowValidator:\n {4}- key: (\S+)/)![1]).toBe(VALIDATOR_MODULE_KEY);
    expect([APP_ID, VALIDATOR_MODULE_KEY]).toEqual([APP, MODULE]);
  });
  it.each<[string, RawRule]>([
    ['the documented Forge shape', OWN],
    ['another environment of this app', forgeRule(extension(APP, MODULE, '11111111-2222-3333-4444-555555555555'))],
    ['an upper-case app id', forgeRule(extension(APP.toUpperCase(), MODULE))],
    ['an identifier used as the rule key', { ruleKey: extension(APP, MODULE), parameters: {} }],
    ['only the app id, under another parameter', { ruleKey: 'forge:workflow-validator', parameters: { extensionKey: `${APP}__DEVELOPMENT` } }],
    ['only our module key', { ruleKey: 'forge:workflow-validator', parameters: { moduleKey: MODULE } }],
    ['a shape without identity parameters', { ruleKey: 'forge:workflow-validator', parameters: { moduleId: extension(APP, MODULE) } }],
  ])('recognises %s', (_name, rule) => {
    expect(compiledValidator(rule)).toEqual(GATE);
  });

  it.each<[string, RawRule]>([
    ['another app', forgeRule(extension(OTHER, 'their-validator'))],
    ['another app with the same module key', forgeRule(extension(OTHER, MODULE))],
    ['another app whose config names us', forgeRule(extension(OTHER, 'their-validator'), { config: `{"watch":"${APP} ${MODULE}"}`, tag: APP })],
    ['another identifier whose config names us', forgeRule('their-app__their-validator', { config: `{"watch":"${extension(APP, MODULE)}"}` })],
    ['no identifier, with our name only in the config', { ruleKey: 'forge:expression-validator', parameters: { config: MODULE, tag: APP } }],
    ['another app key beside our module key', { ruleKey: 'forge:workflow-validator', parameters: { appKey: 'com.example.app', moduleKey: MODULE } }],
    ['a Connect validator naming us', { ruleKey: 'connect:expression-validator', parameters: { appKey: APP, config: MODULE } }],
    ['a longer module key', forgeRule('their__invariant-transition-validator-pro')],
    ['a module key that only ends like ours', { ruleKey: 'forge:workflow-validator', parameters: { moduleKey: `not-${MODULE}` } }],
    ['an app id that only starts like ours', forgeRule(extension(`${APP}0`, 'x'))],
    ['another app’s identifier under an unfamiliar parameter', { ruleKey: 'forge:workflow-validator', parameters: { moduleId: extension(OTHER, MODULE) } }],
    ['another identifier with our name in an unrelated parameter', forgeRule('their-app__their-validator', { description: `${APP} ${MODULE}` })],
    ['a longer app id outside an identifier path', { ruleKey: 'forge:workflow-validator', parameters: { extensionKey: `${APP}0__their-validator` } }],
    ['a rule that names two apps', forgeRule(extension(APP, MODULE), { extensionKey: extension(OTHER, 'x') })],
  ])('does not mistake %s for ours', (_name, rule) => {
    expect(compiledValidator(rule)).toMatchObject({ ruleKey: 'opaque:custom' });
  });

  it('leaves Jira’s own validators as they were, whatever their text says', () => {
    expect(compiledValidator({ ruleKey: 'system:validate-field-value', parameters: { ruleType: 'fieldRequired', fieldsRequired: 'assignee', errorMessage: `see ${MODULE}` } })).toMatchObject({ ruleKey: 'system:value-field-condition' });
    expect(compiledValidator({ ruleKey: 'system:check-permission-validator', parameters: { permissionKey: 'EDIT_ISSUES', key: extension(APP, MODULE) } })).toMatchObject({ ruleKey: 'system:check-permission-validator' });
  });

  it('records that Jira reports the gate as disabled', () => {
    const node = compiledValidator(forgeRule(extension(APP, MODULE), { disabled: 'true' }));
    expect(node).toEqual({ ...GATE, parameters: { disabled: 'true' } });
    expect(describeRule(node)).toMatch(/disabled/);
    expect(describeRule(node)).not.toMatch(/enforced/);
    expect(describeRule(GATE)).toBe('carries Invariant Formal Compliance Gate (enforced at runtime)');
  });

  it('shows the live identifier of any other app rule, and nothing from its configuration', () => {
    const node = compiledValidator(forgeRule(extension(OTHER, 'their-validator'), { config: '{"token":"s3cret","who":"712020:someone"}' }));
    expect(node.parameters.name).toBe(`forge:expression-validator [key=${extension(OTHER, 'their-validator')}]`);
    expect(JSON.stringify(node)).not.toMatch(/s3cret|712020/);
    expect(compiledValidator({ ruleKey: 'connect:expression-validator', parameters: { appKey: 'com.example.app' } }).parameters.name).toBe('connect:expression-validator [appKey=com.example.app]');
  });
  it('keeps that identifier short and free of markup', () => {
    const name = compiledValidator({ ruleKey: 'forge:expression-validator', parameters: { key: `<img src=x>\n"${'k'.repeat(900)}`, moduleKey: 'm' } }).parameters.name;
    expect(name).not.toMatch(/[<>"'\n]| src/);
    expect(name.length).toBeLessThanOrEqual(300);
    expect(name).toContain('moduleKey=m');
  });
});

describe('safety treats the gate as passable', () => {
  const model = () => gate(cleanModel(), 'approve');
  it('is decidable and true', () => {
    const m = model();
    const t = byId(m.transitions, 'approve');
    const f = factsFor(m.users.find((u) => u.accountId === 'app-1')!, 'CHG', { ...initialIssueState(m), statusId: 'review' });
    expect(evalTransition(m, t, f)).toBe(Tri.TRUE);
    expect(isUndecidableRule(m, GATE)).toBe(false);
  });
  it('keeps every violation definite, with no undecidable-rule warning', async () => {
    const plain = verifyGovernanceModel((await scan()).model);
    const { model: scanned } = await scan(mockSite({ workflow: attached() }));
    expect(JSON.stringify(scanned.transitions.find((t) => t.name === 'Approve')!.validators)).toContain('invariant:self-validator');
    const r = verifyGovernanceModel(scanned);
    expect(plain.violations).toHaveLength(4);
    expect(r.violations.map((v) => [v.key, v.conditional])).toEqual(plain.violations.map((v) => [v.key, false]));
    expect(codes(r)).not.toContain('UNDECIDABLE_RULE');
    expect(codes(r)).not.toContain('PROGRESS_UNDECIDABLE');
    for (const v of r.violations) expect(violationPersists(scanned, v), v.key).toBe(true);
  });
  it('says which transitions carry the gate, without calling that a fault', async () => {
    const r = verifyGovernanceModel((await scan(mockSite({ workflow: attached() }))).model);
    expect(messages(r, 'RUNTIME_GATE')).toMatch(/"Approve"/);
    expect(codes(verifyGovernanceModel(cleanModel()))).not.toContain('RUNTIME_GATE');
  });
  it('explains an attack through a gated approval in a readable sentence', async () => {
    const { model: scanned } = await scan(mockSite({ workflow: attached() }));
    const r = verifyGovernanceModel(scanned);
    const writes = r.violations.filter((v) => v.replay?.moves.some((m) => m.kind === 'setApprover'));
    expect(writes.length).toBeGreaterThan(0);
    for (const v of writes) {
      expect(v.witness.at(-1)!.enablingClause).toContain('Invariant Formal Compliance Gate');
      expect(whyMissed(v, scanned).body).toMatch(/because they are named in the approver field\./);
    }
  });
});

describe('the gate decision is not circular', () => {
  const store = (model: GovernanceModel, extra: Record<string, unknown> = {}): ModelStore => {
    const data = new Map<string, unknown>(Object.entries({ [storeKeys.live('FIN')]: model, ...extra }));
    return { get: async (k) => structuredClone(data.get(k)) as any, set: async () => {}, delete: async () => {} };
  };
  const request = (actorAccountId: string) => ({ issueKey: 'FIN-1', projectKey: 'FIN', fromStatusId: '10001', toStatusId: '10002', actorAccountId });
  it('still blocks the broken transition in enforce-closed', async () => {
    const { model } = await scan(mockSite({ workflow: attached() }));
    const blocked = await decideTransition(store(model), request('acc-con-1'));
    expect(blocked).toMatchObject({ result: false, errorMessage: expect.stringMatching(/INV-(ESC-02|SOD-01)/) });
    expect(await decideTransition(store(model), request('acc-apr-1'))).toEqual({ result: true });
  });
  it('and only logs it in audit-open', async () => {
    const { model } = await scan(mockSite({ workflow: attached() }));
    const log: string[] = [];
    const event = { issue: { key: 'FIN-1' }, transition: { from: { id: '10001' }, to: { id: '10002' } } };
    expect(await evaluateTransition(store(model, { [storeKeys.validatorMode('FIN')]: 'audit-open' }), event, { actorAccountId: 'acc-con-1', log: (m) => log.push(m) })).toEqual({ result: true });
    expect(log.join()).toMatch(/would be blocked.*INV-/);
  });
});

describe('progress never relies on the gate', () => {
  it('is exact when each gated status has another way out', () => {
    const r = verifyGovernanceModel(gate(loadBlueprint('clean'), 'approve'));
    expect(r.violations).toEqual([]);
    expect(codes(r)).not.toContain('PROGRESS_UNDECIDABLE');
    expect(r.certificate).toMatchObject({ soundness: 'exact' });
  });

  async function compliantLive() {
    const site = mockSite({
      overrides: {
        'POST /rest/api/3/workflows/update': (call) => {
          const next = call.body.workflows[0];
          site.state.workflow = { ...site.state.workflow, statuses: next.statuses, transitions: next.transitions, version: { id: 'v2', versionNumber: 4 } };
          return { body: {} };
        },
      },
    });
    const before = await scan(site);
    const repair = synthesizeRepair(before.model, { maxRuntimeMs: 60_000 });
    await buildJiraPatchPreviewAndApply(before.model, repair.selectedKnobs, true, { api: site, source: before.source });
    return site;
  }
  it('on a live site too: gating Approve beside an ungated Reject stays exact', async () => {
    const site = await compliantLive();
    expect(verifyGovernanceModel((await scan(site)).model).certificate).toMatchObject({ soundness: 'exact' });
    attached(site.state.workflow, ['21']);
    const r = verifyGovernanceModel((await scan(site)).model);
    expect(r.violations).toEqual([]);
    expect(r.certificate).toMatchObject({ soundness: 'exact' });
  });
  it.each([
    ['Deploy, the only way out of Approved', '41', '10002'],
    ['Submit, the only way out of To Do', '11', '10000'],
  ])('on a live site, gating %s is not certified as exact', async (_name, id, statusId) => {
    const site = await compliantLive();
    attached(site.state.workflow, [id]);
    const r = verifyGovernanceModel((await scan(site)).model);
    expect(r.violations).toEqual([]);
    expect(messages(r, 'PROGRESS_UNDECIDABLE')).toContain(statusId);
    expect(r.certificate).toMatchObject({ soundness: 'modulo-opaque-rules' });
  });
  it('ignores a gate on the way out of a Done status', async () => {
    const site = await compliantLive();
    attached(site.state.workflow, ['51']);
    expect(verifyGovernanceModel((await scan(site)).model).certificate).toMatchObject({ soundness: 'exact' });
  });

  /** Leaving "claimed" needs an assignee, and only a transition that stays inside the status sets one. */
  const innerChain = (guard: ConditionNode | undefined, gated: boolean) =>
    variant((m) => {
      m.statuses = [status('todo', 'TODO'), status('claimed', 'INDETERMINATE'), status('done', 'DONE')];
      m.permissionGrants.ASSIGN_ISSUES = [];
      m.permissionGrants.EDIT_ISSUES = [];
      m.transitions = [
        transition('create', 'INITIAL', 'todo', 'initiate', inGroup('devs')),
        transition('go', 'todo', 'claimed', 'standard', inGroup('devs')),
        transition('claim', 'claimed', 'claimed', 'standard', guard, ['system:assign-to-current-user']),
        transition('finish', 'claimed', 'done', 'standard', isAssignee, ['system:set-resolution']),
      ];
      m.projects[0].requiredAuthorizedPaths = [];
      if (gated) gate(m, 'claim');
    });
  it('is proven through an ordinary inner step', () => {
    const r = verifyGovernanceModel(innerChain(inGroup('devs'), false));
    expect(r.certificate).toMatchObject({ soundness: 'exact' });
    expect(codes(r)).not.toContain('PROGRESS_UNDECIDABLE');
  });
  it.each([
    ['a gated inner step', innerChain(inGroup('devs'), true)],
    ['an undecidable inner step', innerChain(opaque, false)],
  ])('is not proven through %s', (_name, model) => {
    const r = verifyGovernanceModel(model);
    expect(r.violations).toEqual([]);
    expect(messages(r, 'PROGRESS_UNDECIDABLE')).toContain('claimed');
    expect(r.certificate).toMatchObject({ soundness: 'modulo-opaque-rules' });
  });
  it('is proven when an ungated inner step reaches the same state as a gated one', () => {
    const m = innerChain(inGroup('devs'), true);
    m.transitions.push(transition('claim-too', 'claimed', 'claimed', 'standard', inGroup('devs'), ['system:assign-to-current-user']));
    expect(verifyGovernanceModel(m).certificate).toMatchObject({ soundness: 'exact' });
  });

  it('does not call creation proven when the only create step is gated, and warns that the gate blocks it', () => {
    const r = verifyGovernanceModel(gate(loadBlueprint('clean'), 'create'));
    expect(r.violations).toEqual([]);
    expect(messages(r, 'PROGRESS_UNDECIDABLE')).toMatch(/creat/i);
    expect(r.certificate).toMatchObject({ soundness: 'modulo-opaque-rules' });
    expect(messages(r, 'RUNTIME_GATE')).toMatch(/enforce-closed.*blocks.*creat/i);
  });
  it('calls creation proven when another create step is open', () => {
    const m = gate(loadBlueprint('clean'), 'create');
    m.transitions.push({ ...byId(loadBlueprint('clean').transitions, 'create'), id: 'create-2' });
    expect(verifyGovernanceModel(m).certificate).toMatchObject({ soundness: 'exact' });
  });
  it('blocks creation at run time, which is what that warning is about', async () => {
    const store: ModelStore = { get: async (k) => (k === storeKeys.live('CLN1') ? (gate(loadBlueprint('clean'), 'create') as any) : undefined), set: async () => {}, delete: async () => {} };
    for (const from of [undefined, { id: '-1' }, { id: '1' }])
      expect((await evaluateTransition(store, { issue: { key: 'CLN1-1' }, transition: { from, to: { id: 'backlog' } } }, { actorAccountId: 'cln-aut-1' })).result).toBe(false);
  });

  it('still reports a real deadlock behind a gate, and agrees with the replay check', () => {
    const m = gate(loadBlueprint('sox'), 'lift-hold');
    const r = verifyGovernanceModel(m);
    const deadlock = r.violations.find((v) => v.invariant === 'INV-DLK-03')!;
    expect(deadlock.conditional).toBe(false);
    expect(violationPersists(m, deadlock)).toBe(true);
  });
  it('does not call a status with only a gated exit stuck', () => {
    const m = gate(cleanModel(), 'deploy');
    expect(isStuck(m, 'CHG', { ...initialIssueState(m), statusId: 'approved' })).toBe(false);
    expect(verifyGovernanceModel(m).violations.filter((v) => v.invariant === 'INV-DLK-03')).toEqual([]);
  });
  it('counts a gate written as a condition too', () => {
    const m = cleanModel();
    byId(m.transitions, 'deploy').conditions = { kind: 'group', operation: 'ALL', children: [any(inGroup('release')), GATE] };
    expect(verifyGovernanceModel(m).certificate).toMatchObject({ soundness: 'modulo-opaque-rules' });
  });
});

describe('another app’s validator stays unknown', () => {
  it.each([
    ['another app', forgeRule(extension(OTHER, 'their-validator'))],
    ['another app with our module key', forgeRule(extension(OTHER, MODULE))],
  ])('%s makes the findings behind it conditional, and says why', async (_name, rule) => {
    const { model } = await scan(mockSite({ workflow: attached(liveWorkflow(), ['21'], rule) }));
    const r = verifyGovernanceModel(model);
    expect(r.violations.length).toBeGreaterThan(0);
    expect(r.violations.filter((v) => v.witness.some((s) => s.actionLabel === 'Approve')).every((v) => v.conditional)).toBe(true);
    expect(messages(r, 'UNDECIDABLE_RULE')).toContain(OTHER);
    expect(codes(r)).not.toContain('RUNTIME_GATE');
  });
});

describe('repair and live writes keep the gate', () => {
  it('writes the attached validator back to Jira byte for byte', async () => {
    const workflow = attached(liveWorkflow(), ['21', '41'], forgeRule(extension(APP, MODULE), { config: '{"keep":"me"}' }));
    const site = mockSite({
      workflow,
      overrides: {
        'POST /rest/api/3/workflows/update': (call) => {
          site.state.workflow = { ...site.state.workflow, ...call.body.workflows[0], version: { id: 'v2', versionNumber: 4 } };
          return { body: {} };
        },
      },
    });
    const original = structuredClone(workflow.transitions);
    const before = await scan(site);
    const repair = synthesizeRepair(before.model, { maxRuntimeMs: 60_000 });
    expect(repair.status).toBe('REPAIRED');
    expect(JSON.stringify(repair.patchedModel!.transitions.find((t) => t.id === '21')!.validators)).toContain('invariant:self-validator');
    const applied = await buildJiraPatchPreviewAndApply(before.model, repair.selectedKnobs, true, { api: site, source: before.source });
    expect(applied.appliedLive).toBe(true);
    const sent = site.calls.find((c) => c.path === '/rest/api/3/workflows/update')!.body.workflows[0].transitions;
    for (const id of ['21', '41']) {
      expect(sent.find((t: any) => t.id === id).validators).toEqual(original.find((t: any) => t.id === id)!.validators);
    }
    expect(verifyGovernanceModel(applied.rescanned!.model).violations).toEqual([]);
  });
  it('offers no change that could remove the gate', () => {
    const m = gate(loadBlueprint('sox'), 'approve', 'submit', 'deploy');
    for (const knob of enumerateKnobs(m)) expect(JSON.stringify(knob.mutation), knob.label).not.toMatch(/"root":\d/);
  });
  it('never drops the gate silently from a payload built from the model', () => {
    const { payload, missing } = emitWorkflow(gate(loadBlueprint('clean'), 'approve'), emptyResolved());
    const rules = payload.workflows[0].transitions.find((t) => t.name === 'Approve Change')!.validators!;
    expect(rules).toEqual([{ ruleKey: 'forge:expression-validator', parameters: { key: `ari:cloud:ecosystem::extension/${APP}/<environment-id>/static/${MODULE}` } }]);
    expect(missing.join()).toMatch(/Invariant.*environment id/);
  });
});

describe('what the interface claims when progress is unproven', () => {
  const shown = (model: GovernanceModel) => ({ result: verifyGovernanceModel(model), verdict: masterVerdict(model, verifyGovernanceModel(model)) });
  it('does not say all five invariants hold', () => {
    const { result, verdict } = shown(gate(cleanModel(), 'deploy'));
    expect(result.violations).toEqual([]);
    expect(progressUnproven(result)).toBe(true);
    expect(verdict).toMatchObject({ tone: 'withheld', headline: 'No problems found, but we could not show work can always move on', digest: result.certificate!.digest, soundness: 'modulo-opaque-rules' });
    expect(verdict.detail).not.toMatch(/five invariants/);
  });
  it('is unchanged when the gate leaves another way out', () => {
    const { result, verdict } = shown(gate(loadBlueprint('clean'), 'approve'));
    expect(progressUnproven(result)).toBe(false);
    expect(verdict).toMatchObject({ tone: 'proven', headline: 'No problems found in 5 checks', soundness: 'exact' });
  });
});
