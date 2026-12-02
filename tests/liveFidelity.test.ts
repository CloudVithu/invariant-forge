/** How faithfully a live scan reads Create issues, unread workflow steps and the gate. */
import { describe, expect, it } from 'vitest';
import { scanLiveJiraGovernance } from '../src/adapters/jiraScan';
import { evalCondition, evalTransition, factsFor, initialIssueState, Tri } from '../src/engine/guardEval';
import { verifyGovernanceModel, type VerificationResult } from '../src/engine/modelChecker';
import type { ConditionNode, ConditionRule, GovernanceModel } from '../src/types/governance';
import { byId, inGroup, opaque, status, transition, variant } from './fixtures';
import { liveWorkflow, mockSite, permissionScheme, type SiteOptions } from './jiraFixtures';

const scan = (o: SiteOptions = {}) => scanLiveJiraGovernance({ projectKeys: ['FIN', 'FIN2'] }, mockSite(o));
const tx = (m: GovernanceModel, name: string) => m.transitions.find((t) => t.name === name)!;
const raw = (w: ReturnType<typeof liveWorkflow>, name: string) => w.transitions.find((t: any) => t.name === name)!;
const messages = (r: VerificationResult, code: string) => r.warnings.filter((w) => w.code === code).map((w) => w.message).join('\n');

const createCheck = { ruleKey: 'system:check-permission-validator', parameters: { permissionKey: 'CREATE_ISSUES' } };
const checkNode = (permissionKey: string): ConditionNode => ({ kind: 'rule', ruleKey: 'system:check-permission-validator', parameters: { permissionKey } });

/** Deploy reaches Done without setting a resolution, so INV-INT-05 is broken there. */
function noResolution(edit: (w: ReturnType<typeof liveWorkflow>) => void = () => {}) {
  const w = liveWorkflow();
  raw(w, 'Deploy').actions = [];
  edit(w);
  return w;
}
const guardedCreate = () => noResolution((w) => raw(w, 'Create').validators.push({ ...createCheck }));

type Holder = { type: string; parameter?: string; value?: string };
function schemeWith(...holders: Holder[]) {
  const scheme = permissionScheme();
  holders.forEach((holder, i) => scheme.permissions.push({ id: 30000 + i, permission: 'CREATE_ISSUES', holder }));
  return scheme;
}
const groupHolder = (name: string): Holder => ({ type: 'group', parameter: name, value: `gid-${name}` });

const integrity = (r: VerificationResult, transitionId = '41') => r.violations.find((v) => v.invariant === 'INV-INT-05' && v.subject.transitionId === transitionId)!;

describe('the Create issues permission', () => {
  it('is read from the scheme, so a Create validator no longer makes findings conditional', async () => {
    const { model } = await scan({ workflow: guardedCreate(), scheme: schemeWith(groupHolder('devs')) });
    expect(model.permissionGrants.CREATE_ISSUES).toEqual([{ type: 'group', parameter: 'devs' }]);
    const r = verifyGovernanceModel(model);
    expect(messages(r, 'UNDECIDABLE_RULE')).toBe('');
    expect(messages(r, 'PROGRESS_UNDECIDABLE')).toBe('');
    expect(integrity(r).conditional).toBe(false);
    expect(integrity(r).witness[0].enablingClause).toContain('holds CREATE_ISSUES');
  });

  it('lets only the people who hold it create', async () => {
    const { model } = await scan({ workflow: guardedCreate(), scheme: schemeWith(groupHolder('release')) });
    const create = tx(model, 'Create');
    const may = (accountId: string) => evalTransition(model, create, factsFor(model.users.find((u) => u.accountId === accountId)!, 'FIN', initialIssueState(model)));
    expect(may('acc-rel-1')).toBe(Tri.TRUE);
    expect(may('acc-dev-1')).toBe(Tri.FALSE);
    expect(integrity(verifyGovernanceModel(model)).witness[0].actorDisplay).toBe('Release One');
  });

  it('includes someone whose only grant is Create issues', async () => {
    const { model } = await scan({ workflow: guardedCreate(), scheme: schemeWith({ type: 'user', parameter: 'acc-intake' }) });
    expect(model.users.map((u) => u.accountId)).toContain('acc-intake');
    const r = verifyGovernanceModel(model);
    expect(integrity(r).replay!.moves[0].actor).toBe('acc-intake');
  });

  it('reports that nobody can create when the scheme grants it to nobody', async () => {
    const r = verifyGovernanceModel((await scan({ workflow: guardedCreate() })).model);
    expect(r.violations.map((v) => v.key)).toContain('INV-DLK-03|creation');
    expect(r.certificate).toBeNull();
  });

  it('blocks the proof when a holder of it cannot be read', async () => {
    const { model } = await scan({ workflow: guardedCreate(), scheme: schemeWith(groupHolder('devs'), { type: 'somethingNew', parameter: 'x' }) });
    expect(model.inputGaps).toContainEqual(expect.objectContaining({ code: 'UNSUPPORTED_HOLDER', blocksProof: true, message: expect.stringContaining('CREATE_ISSUES') }));
  });

  it('is left out when no rule asks for it, so nothing else changes', async () => {
    const plain = (await scan()).model;
    const { model } = await scan({ scheme: schemeWith({ type: 'somethingNew', parameter: 'x' }, { type: 'user', parameter: 'acc-intake' }) });
    expect(model).toEqual(plain);
    expect(Object.keys(model.permissionGrants)).not.toContain('CREATE_ISSUES');
  });

  it('is also read when a condition asks for it', async () => {
    const workflow = noResolution((w) => {
      raw(w, 'Submit for review').conditions = { operation: 'ALL', conditions: [{ ruleKey: 'system:restrict-issue-transition', parameters: { permissionKeys: 'CREATE_ISSUES' } }], conditionGroups: [] };
    });
    const { model } = await scan({ workflow, scheme: schemeWith(groupHolder('devs')) });
    expect(model.permissionGrants.CREATE_ISSUES).toEqual([{ type: 'group', parameter: 'devs' }]);
  });

  const secured: SiteOptions = { securityLevels: [{ id: '1', name: 'Confidential', isDefault: true }], securityMembers: [{ type: 'group', parameter: 'approvers' }] };

  it('does not apply an issue security level before the issue exists, but still needs Browse', async () => {
    const { model } = await scan({ workflow: guardedCreate(), scheme: schemeWith(groupHolder('release')), ...secured });
    const releaser = model.users.find((u) => u.accountId === 'acc-rel-1')!;
    const before = factsFor(releaser, 'FIN', initialIssueState(model));
    expect(before.securityActive).toBe(true);
    expect(evalCondition(model, checkNode('CREATE_ISSUES'), before)).toBe(Tri.TRUE);
    const unseen: GovernanceModel = { ...model, permissionGrants: { ...model.permissionGrants, BROWSE_PROJECTS: [{ type: 'group', parameter: 'devs' }] } };
    expect(evalCondition(unseen, checkNode('CREATE_ISSUES'), before)).toBe(Tri.FALSE);
  });

  it('counts the creator as the reporter when Browse is granted only to reporters', async () => {
    const { model } = await scan({ workflow: guardedCreate(), scheme: schemeWith(groupHolder('release')) });
    const reportersOnly: GovernanceModel = { ...model, permissionGrants: { ...model.permissionGrants, BROWSE_PROJECTS: [{ type: 'reporter' }] } };
    const releaser = model.users.find((u) => u.accountId === 'acc-rel-1')!;
    expect(evalCondition(reportersOnly, checkNode('CREATE_ISSUES'), factsFor(releaser, 'FIN', initialIssueState(model)))).toBe(Tri.TRUE);
  });

  it('applies the issue security level once the issue exists', async () => {
    const { model } = await scan({ workflow: guardedCreate(), scheme: schemeWith(groupHolder('release')), ...secured });
    const releaser = model.users.find((u) => u.accountId === 'acc-rel-1')!;
    const after = factsFor(releaser, 'FIN', { ...initialIssueState(model), statusId: '10000' });
    expect(evalCondition(model, checkNode('CREATE_ISSUES'), after)).toBe(Tri.FALSE);
  });

  it('leaves other unread permissions undecided', async () => {
    const workflow = noResolution((w) => raw(w, 'Create').validators.push({ ruleKey: 'system:check-permission-validator', parameters: { permissionKey: 'ADMINISTER_PROJECTS' } }));
    const r = verifyGovernanceModel((await scan({ workflow })).model);
    expect(messages(r, 'UNDECIDABLE_RULE')).toContain('ADMINISTER_PROJECTS');
    expect(integrity(r).conditional).toBe(true);
  });
});

const APPROVER_FIELD = 'customfield_10072';
const unread = ['UNMODELED_TRANSITION_ACTION', 'UNMODELED_TRANSITION_SCREEN'];
type Edit = (t: any) => void;
const action =
  (ruleKey: string, parameters: Record<string, string> = {}): Edit =>
  (t) => t.actions.push({ ruleKey, parameters });
const screen =
  (value: unknown): Edit =>
  (t) => (t.transitionScreen = value);

const onDeploy = async (edit: Edit) => {
  const workflow = noResolution((w) => edit(raw(w, 'Deploy')));
  const { model } = await scan({ workflow });
  return { model, result: verifyGovernanceModel(model), gaps: (model.inputGaps ?? []).filter((g) => unread.includes(g.code) || ['APP_POST_FUNCTION', 'UNMODELED_FIELD_COPY'].includes(g.code)) };
};

describe('workflow steps the app cannot read', () => {
  it.each<[string, Edit]>([
    ['an unrecognised post function', action('system:brand-new-action')],
    ['a Jira agent', action('system:trigger-agent', { agentId: 'a' })],
    ['an app post function', action('forge:workflow-post-function')],
    ['a copy into the resolution', action('system:copy-value-from-other-field', { sourceFieldKey: 'description', targetFieldKey: 'resolution' })],
    ['an update of a user field that guards read', action('system:update-field', { field: APPROVER_FIELD, value: 'x', mode: 'replace' })],
    ['a copy into a user field that guards read', action('system:copy-value-from-other-field', { sourceFieldKey: 'reporter', targetFieldKey: APPROVER_FIELD })],
    ['a transition screen', screen({ ruleKey: 'system:transition-screen', parameters: { screenId: '3' } })],
    ['a screen in the documented params spelling', screen({ ruleKey: 'system:transition-screen', params: { screenId: '3' } })],
    ['a reminder to fill in the resolution', screen({ ruleKey: 'system:remind-people-to-update-fields', params: { remindingFieldIds: 'description,resolution' } })],
    ['a reminder naming a guarded user field', screen({ ruleKey: 'system:remind-people-to-update-fields', parameters: { remindingFieldIds: APPROVER_FIELD } })],
    ['a reminder that names no fields', screen({ ruleKey: 'system:remind-people-to-update-fields' })],
  ])('warns about %s and does not call the finding proven', async (_name, edit) => {
    const { result, gaps } = await onDeploy(edit);
    expect(gaps.length).toBeGreaterThan(0);
    expect(gaps.map((g) => g.message).join('\n')).toContain('"Deploy"');
    expect(messages(result, 'INPUT_GAP')).toContain('"Deploy"');
    expect(integrity(result).conditional).toBe(true);
  });

  it.each<[string, Edit]>([
    ['nothing extra', () => {}],
    ['a webhook, which only sends data out', action('system:trigger-webhook', { webhookId: '1' })],
    ['an update of an unrelated field', action('system:update-field', { field: 'priority', value: '1', mode: 'replace' })],
    ['a copy into an unrelated field', action('system:copy-value-from-other-field', { sourceFieldKey: 'description', targetFieldKey: 'components' })],
    ['an assignment to the current user', action('system:change-assignee', { type: 'to-current-user' })],
    ['an empty screen entry', screen({})],
    ['a reminder about an unrelated field', screen({ ruleKey: 'system:remind-people-to-update-fields', params: { remindingFieldIds: 'description' } })],
  ])('stays quiet about %s', async (_name, edit) => {
    const { model, result, gaps } = await onDeploy(edit);
    expect(gaps).toEqual([]);
    expect(model.transitions.every((t) => !('unmodeledEffects' in t))).toBe(true);
    expect(integrity(result).conditional).toBe(false);
  });

  it('names the rule it could not read', async () => {
    const { model, gaps } = await onDeploy(action('system:brand-new-action'));
    expect(gaps[0].message).toContain('system:brand-new-action');
    expect(gaps[0].blocksProof).toBe(false);
    expect(tx(model, 'Deploy').unmodeledEffects).toEqual(['system:brand-new-action']);
  });

  const selfApproval = async (on: string) => {
    const workflow = liveWorkflow();
    raw(workflow, on).transitionScreen = { ruleKey: 'system:transition-screen', parameters: { screenId: '3' } };
    const found = verifyGovernanceModel((await scan({ workflow })).model).violations.find((v) => v.invariant === 'INV-SOD-01')!;
    expect(found.witness.at(-1)!.transitionId).toBe('21');
    return found;
  };

  it('keeps a self-approval proven when the unread step only follows the approval itself', async () => {
    expect((await selfApproval('Approve')).conditional).toBe(false);
  });

  it('makes a self-approval conditional when an earlier step is unread', async () => {
    expect((await selfApproval('Submit for review')).conditional).toBe(true);
  });
});

describe('what an unproven-progress warning blames', () => {
  const gateRule: ConditionRule = { kind: 'rule', ruleKey: 'invariant:self-validator', parameters: {} };
  /** "mid" has one way out, so the warning is about that transition alone. */
  const soleExit = (guard: ConditionNode, gated: boolean, create: ConditionNode = inGroup('devs')) =>
    variant((m) => {
      m.statuses = [status('todo', 'TODO'), status('mid', 'INDETERMINATE'), status('done', 'DONE')];
      m.transitions = [
        transition('create', 'INITIAL', 'todo', 'initiate', create),
        transition('go', 'todo', 'mid', 'standard', inGroup('devs')),
        transition('finish', 'mid', 'done', 'standard', guard, ['system:set-resolution']),
      ];
      m.projects[0].requiredAuthorizedPaths = [];
      if (gated) byId(m.transitions, 'finish').validators = [structuredClone(gateRule)];
    });
  const warning = (m: GovernanceModel) => messages(verifyGovernanceModel(m), 'PROGRESS_UNDECIDABLE');

  it('does not mention the gate when there is none', () => {
    expect(warning(soleExit(opaque, false))).toContain('may depend on a rule that cannot be decided, so');
    expect(warning(soleExit(opaque, false))).not.toContain('Invariant gate');
    expect(warning(soleExit(inGroup('devs'), false, opaque))).not.toContain('Invariant gate');
  });

  it('blames only the gate when every rule can be decided', () => {
    expect(warning(soleExit(inGroup('devs'), true))).toContain('may depend on the Invariant approval gate letting it through, so');
    expect(warning(soleExit(inGroup('devs'), true))).not.toContain('cannot be decided');
  });

  it('names both when both are present', () => {
    expect(warning(soleExit(opaque, true))).toContain('a rule that cannot be decided, or on the Invariant approval gate letting it through');
  });

  it('judges creation by the create transitions, not by a gate elsewhere', () => {
    const text = warning(soleExit(inGroup('devs'), true, opaque));
    const creation = text.split('\n').find((line) => line.startsWith('Creating a work item'))!;
    expect(creation).toContain('a rule that cannot be decided');
    expect(creation).not.toContain('Invariant gate');
  });
});
