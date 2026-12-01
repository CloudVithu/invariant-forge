import { describe, expect, it, vi } from 'vitest';
import { loadBlueprint } from '../src/blueprints';
import { scanConfluencePagesExposure, scanIssueConfluenceLinks } from '../src/adapters/confluenceAdapter';
import { classifyTransition } from '../src/adapters/jiraCompiler';
import {
  buildJiraPatchPreviewAndApply,
  loadIssueHistory,
  scanLiveJiraGovernance,
  seedDemoWorkflowToJira,
  verifyCallerPermissions,
} from '../src/adapters/jiraGovernanceAdapter';
import { synthesizeRepair } from '../src/engine/cegarRepair';
import { verifyGovernanceModel } from '../src/engine/modelChecker';
import type { ConditionNode, GovernanceModel } from '../src/types/governance';
import { MEMBERS, PROJECTS, liveWorkflow, mockSite, permissionScheme } from './jiraFixtures';
import { mockApi, page } from './mockApi';

const scan = (site = mockSite(), projectKeys = ['FIN', 'FIN2']) => scanLiveJiraGovernance({ projectKeys }, site);
const tx = (m: GovernanceModel, name: string) => m.transitions.find((t) => t.name === name)!;
const st = (m: GovernanceModel, name: string) => m.statuses.find((s) => s.name === name)!;
const rules = (node: ConditionNode | undefined): string[] =>
  !node ? [] : node.kind === 'rule' ? [`${node.ruleKey} ${Object.values(node.parameters).join(',')}`.trim()] : node.children.flatMap(rules);
const gapCodes = (m: GovernanceModel, blocking?: boolean) =>
  (m.inputGaps ?? []).filter((g) => blocking === undefined || g.blocksProof === blocking).map((g) => g.code);

describe('verifyCallerPermissions', () => {
  it('reads permissions and identity as the user', async () => {
    const site = mockSite();
    expect(await verifyCallerPermissions(site)).toEqual({ isJiraAdmin: true, canBrowse: true, accountId: 'acc-admin', displayName: 'Site Admin' });
    expect(site.calls.map((c) => c.path)).toContain('/rest/api/3/mypermissions?permissions=ADMINISTER,ADMINISTER_PROJECTS,BROWSE_PROJECTS');
  });
  it('reports a non-admin', async () => {
    expect((await verifyCallerPermissions(mockSite({ admin: false }))).isJiraAdmin).toBe(false);
  });
  it('throws rather than assuming rights when Jira refuses', async () => {
    await expect(verifyCallerPermissions(mockApi({}))).rejects.toThrow(/404/);
  });
});

describe('classifyTransition', () => {
  it.each([
    ['Create', 'initial', 'initiate'],
    ['Submit for review', 'directed', 'submit'],
    ['Request approval', 'directed', 'submit'],
    ['Send for sign-off', 'directed', 'submit'],
    ['Approve', 'directed', 'approve'],
    ['Sign and Approve', 'directed', 'approve'],
    ['Authorize Disclosure', 'directed', 'approve'],
    ['Reject approval', 'directed', 'standard'],
    ['Disapprove', 'directed', 'standard'],
    ['Deploy to Production', 'directed', 'deploy'],
    ['Make Effective', 'directed', 'deploy'],
    ['Release', 'directed', 'deploy'],
    ['Reopen', 'directed', 'reopen'],
    ['Lift Hold', 'directed', 'unhold'],
    ['Place on Hold', 'directed', 'hold'],
    ['Start progress', 'directed', 'triage'],
    ['Done', 'directed', 'standard'],
  ] as const)('%s -> %s', (name, type, expected) => {
    expect(classifyTransition(name, type, ['INDETERMINATE'], 'INDETERMINATE')).toBe(expected);
  });
  it('treats leaving a DONE status as a reopen when the name says nothing', () => {
    expect(classifyTransition('Back', 'directed', ['DONE'], 'TODO')).toBe('reopen');
  });
});

describe('scanLiveJiraGovernance', () => {
  it('compiles a Workflows v2 payload into a verifiable model', async () => {
    const { model, excludedProjects, source } = await scan();
    expect(model.framework).toBe('CUSTOM_LIVE');
    expect(model.projects.map((p) => p.projectKey)).toEqual(['FIN', 'FIN2']);
    expect(excludedProjects).toEqual([]);
    expect(source).toMatchObject({ workflowId: 'wf-uuid-1', permissionSchemeId: '10100' });
    expect(model.statuses.map((s) => [s.id, s.category])).toEqual([['10000', 'TODO'], ['10001', 'INDETERMINATE'], ['10002', 'INDETERMINATE'], ['10003', 'DONE']]);
    expect(tx(model, 'Submit for review')).toMatchObject({ fromStatusIds: ['10000'], toStatusId: '10001', type: 'directed', transitionClass: 'submit' });
    expect(tx(model, 'Create')).toMatchObject({ type: 'initial', transitionClass: 'initiate' });
    expect(() => verifyGovernanceModel(model)).not.toThrow();
  });

  it('reads jira.issue.editable and the transition group override', async () => {
    const { model } = await scan();
    expect(st(model, 'To Do').editable).toBe(true);
    expect(st(model, 'Approved')).toMatchObject({ editable: false, transitionAllowedGroupsOverride: ['release'] });
    expect(st(model, 'In Review').transitionAllowedGroupsOverride).toBeUndefined();
  });

  it('expands restrict-issue-transition into an ANY over its criteria and keeps nesting', async () => {
    const workflow = liveWorkflow();
    workflow.transitions[2].conditions = {
      operation: 'ALL',
      conditions: [{ ruleKey: 'system:restrict-issue-transition', parameters: { accountIds: 'allow-assignee,allow-reporter,acc-apr-1', roleIds: '10002', permissionKeys: 'ADMINISTER_PROJECTS' } }],
      conditionGroups: [{ operation: 'ANY', conditions: [{ ruleKey: 'system:restrict-issue-transition', parameters: { groupIds: 'gid-approvers,gid-release' } }], conditionGroups: [] }],
    };
    const approve = tx((await scan(mockSite({ workflow }))).model, 'Approve').conditions!;
    expect(approve).toMatchObject({ kind: 'group', operation: 'ALL' });
    if (approve.kind !== 'group') throw new Error('unreachable');
    expect(approve.children[0]).toMatchObject({ kind: 'group', operation: 'ANY' });
    expect(rules(approve.children[0])).toEqual([
      'system:user-is-assignee', 'system:user-is-reporter', 'system:user-is-account acc-apr-1', 'system:user-in-project-role Developers', 'system:check-permission-validator ADMINISTER_PROJECTS',
    ]);
    expect(approve.children[1]).toMatchObject({ kind: 'group', operation: 'ANY' });
    expect(rules(approve.children[1])).toEqual(['system:user-in-group approvers', 'system:user-in-group release']);
  });

  it.each([
    ['system:separation-of-duties', { fromStatusId: '10000', toStatusId: '10001' }],
    ['forge:expression-condition', { key: 'ari:cloud:ecosystem::extension/x/y/static/z' }],
    ['system:previous-status-condition', { previousStatusIds: '10001' }],
    ['com.vendor:scripted', {}],
  ])('maps %s to opaque:custom so the proof is qualified, never silently exact', async (ruleKey, parameters) => {
    const workflow = liveWorkflow();
    workflow.transitions[2].conditions = { operation: 'ALL', conditions: [{ ruleKey: 'system:restrict-issue-transition', parameters: { groupIds: 'gid-approvers' } }, { ruleKey, parameters }], conditionGroups: [] };
    const { model } = await scan(mockSite({ workflow }));
    expect(rules(tx(model, 'Approve').conditions)).toContain(`opaque:custom ${ruleKey}`);
    const r = verifyGovernanceModel(model);
    expect(r.warnings.map((w) => w.code)).toContain('UNDECIDABLE_RULE');
    if (r.certificate) expect(r.certificate.soundness).toBe('modulo-opaque-rules');
  });

  it('never turns an unresolvable group id or a deny list into a precise rule', async () => {
    const workflow = liveWorkflow();
    workflow.transitions[1].conditions = { operation: 'ALL', conditions: [{ ruleKey: 'system:restrict-issue-transition', parameters: { groupIds: 'gid-unknown', denyUserCustomFields: 'customfield_1' } }], conditionGroups: [] };
    const { model } = await scan(mockSite({ workflow }));
    expect(rules(tx(model, 'Submit for review').conditions).filter((r) => r.startsWith('opaque:custom'))).toHaveLength(2);
  });

  it('compiles validators and post functions', async () => {
    const workflow = liveWorkflow();
    workflow.transitions[2].validators = [
      { ruleKey: 'system:check-permission-validator', parameters: { permissionKey: 'EDIT_ISSUES' } },
      { ruleKey: 'system:validate-field-value', parameters: { ruleType: 'fieldRequired', fieldsRequired: 'assignee' } },
      { ruleKey: 'system:validate-field-value', parameters: { ruleType: 'fieldMatchesRegularExpression', fieldKey: 'summary', regexp: 'x' } },
    ];
    workflow.transitions[1].actions = [{ ruleKey: 'system:change-assignee', parameters: { type: 'to-current-user' } }];
    workflow.transitions[3].actions = [
      { ruleKey: 'system:change-assignee', parameters: { type: 'to-unassigned' } },
      { ruleKey: 'system:update-field', parameters: { field: 'resolution', value: '', mode: 'replace' } },
      { ruleKey: 'system:trigger-webhook', parameters: { webhookId: '1' } },
    ];
    const { model } = await scan(mockSite({ workflow }));
    expect(tx(model, 'Approve').validators!.flatMap(rules)).toEqual([
      'system:check-permission-validator EDIT_ISSUES', 'system:value-field-condition assignee,EMPTY,!=', 'opaque:custom system:validate-field-value:fieldMatchesRegularExpression',
    ]);
    expect(tx(model, 'Submit for review').postFunctions).toEqual(['system:assign-to-current-user']);
    expect(tx(model, 'Reject').postFunctions).toEqual(['system:clear-assignee', 'system:clear-resolution']);
    expect(tx(model, 'Deploy').postFunctions).toEqual(['system:set-resolution']);
  });

  it('finds the real defects in the live configuration', async () => {
    const r = verifyGovernanceModel((await scan()).model);
    const found = new Set(r.violations.map((v) => v.invariant));
    // Approver-field bypass (the contractor is in devs) and a Reopen that keeps the resolution.
    expect([...found].sort()).toEqual(['INV-ESC-02', 'INV-INT-05', 'INV-SOD-01']);
  });

  it('builds the population from group members and role actors, excluding apps', async () => {
    const { model } = await scan();
    const ids = model.users.map((u) => u.accountId);
    expect(ids).toContain('acc-rel-1');
    expect(ids).not.toContain('acc-bot');
    const dev = model.users.find((u) => u.accountId === 'acc-dev-1')!;
    expect(dev.groups).toEqual(['devs']);
    expect(dev.projectRoles).toEqual({ FIN: ['Developers'], FIN2: ['Developers'] });
    expect(model.users.find((u) => u.accountId === 'acc-con-1')).toMatchObject({ groups: expect.arrayContaining(['contractors', 'devs']) });
  });

  it('flags contractors from group names and says the classification is heuristic', async () => {
    const workflow = liveWorkflow();
    workflow.transitions[4].conditions = { operation: 'ANY', conditions: [{ ruleKey: 'system:restrict-issue-transition', parameters: { groupIds: 'gid-release,gid-contractors' } }], conditionGroups: [] };
    const { model, warnings } = await scan(mockSite({ workflow }));
    expect(model.users.find((u) => u.accountId === 'acc-con-1')).toMatchObject({ isExternalContractor: true, clearedForPhiAndFinancials: false });
    expect(model.users.find((u) => u.accountId === 'acc-apr-1')).toMatchObject({ isExternalContractor: false, clearedForPhiAndFinancials: true });
    expect(warnings.join(' ')).toMatch(/group name/i);
  });

  it('models applicationRole as anyone and represents unlisted licensed users', async () => {
    const { model } = await scan();
    expect(model.permissionGrants.BROWSE_PROJECTS).toEqual([{ type: 'anyone' }]);
    expect(model.users.some((u) => u.accountId === 'invariant:any-other-licensed-user')).toBe(true);
  });

  it('derives required paths from what works today, excluding privileged contractor access', async () => {
    const { model } = await scan();
    const paths = model.projects[0].requiredAuthorizedPaths.map((p) => `${p.archetypeGroup} ${p.fromStatusId}>${p.toStatusId}`);
    expect(paths).toEqual(expect.arrayContaining(['devs 10000>10001', 'approvers 10001>10002', 'release 10002>10003']));
    expect(paths.some((p) => p.startsWith('contractors 10001>10002'))).toBe(false);
  });

  it('keeps projects with a different configuration out of the model and says why', async () => {
    const r = await scan(mockSite(), ['FIN', 'FIN2', 'OTH']);
    expect(r.model.projects.map((p) => p.projectKey)).toEqual(['FIN', 'FIN2']);
    expect(r.excludedProjects).toEqual([{ projectKey: 'OTH', reason: expect.stringMatching(/different/i) }]);
    expect(r.warnings.join(' ')).toContain('OTH');
  });

  it('blocks the proof when a group has more members than the scan reads', async () => {
    const many = Array.from({ length: 700 }, (_, i) => ({ accountId: `acc-many-${i}`, displayName: `M${i}`, accountType: 'atlassian', active: true }));
    const { model } = await scan(mockSite({ members: { ...MEMBERS, devs: many } }));
    expect(gapCodes(model, true)).toContain('GROUP_MEMBERS_TRUNCATED');
    expect(verifyGovernanceModel(model).certificate).toBeNull();
  });

  it('blocks the proof when group members cannot be read', async () => {
    const site = mockSite({ overrides: { 'GET /rest/api/3/group/member': { status: 403 } } });
    expect(gapCodes((await scan(site)).model, true)).toContain('GROUP_MEMBERS_UNREADABLE');
  });

  it('blocks the proof on a permission holder it cannot express', async () => {
    const scheme = permissionScheme();
    scheme.permissions.push({ id: 1, permission: 'TRANSITION_ISSUES', holder: { type: 'groupCustomField', parameter: 'customfield_9' } });
    expect(gapCodes((await scan(mockSite({ scheme }))).model, true)).toContain('UNSUPPORTED_HOLDER');
  });

  it('maps projectLead per project through a derived role', async () => {
    const scheme = permissionScheme();
    scheme.permissions.push({ id: 1, permission: 'EDIT_ISSUES', holder: { type: 'projectLead' } });
    const site = mockSite({
      scheme,
      overrides: { 'GET /rest/api/3/project/search': (_c, url) => page(PROJECTS.slice(0, 2).map((p, i) => ({ ...p, lead: { accountId: `acc-apr-${i + 1}` } })), url) },
    });
    const { model } = await scan(site);
    expect(model.permissionGrants.EDIT_ISSUES).toContainEqual({ type: 'projectRole', parameter: 'Project Lead (derived)' });
    expect(model.users.find((u) => u.accountId === 'acc-apr-2')!.projectRoles.FIN2).toContain('Project Lead (derived)');
    expect(model.users.find((u) => u.accountId === 'acc-apr-2')!.projectRoles.FIN ?? []).not.toContain('Project Lead (derived)');
  });

  it('compiles an issue security level when permitted', async () => {
    const site = mockSite({
      securityLevels: [{ id: '1', name: 'Public' }, { id: '2', name: 'Confidential', isDefault: true }],
      securityMembers: [{ type: 'group', parameter: 'approvers' }, { type: 'assignee' }],
    });
    const { model } = await scan(site);
    expect(model.confidentialSecurityHolders).toEqual([{ type: 'group', parameter: 'approvers' }, { type: 'assignee' }]);
    expect(site.calls.some((c) => c.path.startsWith('/rest/api/3/issuesecurityschemes/level/member?levelId=2'))).toBe(true);
    expect(gapCodes(model)).toContain('ONLY_ONE_SECURITY_LEVEL');
    expect(gapCodes(model)).toContain('CONFLUENCE_NOT_SCANNED');
  });

  it.each([403, 404])('degrades gracefully when issue security answers %i (Free tier)', async (status) => {
    const { model, warnings } = await scan(mockSite({ securityStatus: status }));
    expect(model.confidentialSecurityHolders).toEqual([]);
    expect(warnings.join(' ')).toMatch(/issue security/i);
    // Nothing is claimed about confidentiality that could not be read.
    expect(gapCodes(model, false)).toContain('SECURITY_LEVELS_UNREADABLE');
    const proof = verifyGovernanceModel(model);
    expect(proof.certificate?.soundness ?? 'modulo-opaque-rules').toBe('modulo-opaque-rules');
  });

  it('blocks the proof when levels exist but their members cannot be read', async () => {
    const site = mockSite({ securityLevels: [{ id: '1', name: 'Confidential' }], overrides: { 'GET /rest/api/3/issuesecurityschemes/level/member': { status: 403 } } });
    expect(gapCodes((await scan(site)).model, true)).toContain('SECURITY_MEMBERS_UNREADABLE');
  });

  it('assumes automatic resolution only for team-managed workflows, and says so', async () => {
    const workflow = { ...liveWorkflow(), scope: { type: 'PROJECT', project: { id: '101' } } };
    const { model } = await scan(mockSite({ workflow }), ['FIN']);
    expect(tx(model, 'Reopen').postFunctions).toEqual(['system:clear-resolution']);
    expect(gapCodes(model, false)).toContain('TEAM_MANAGED_RESOLUTION');
  });

  it('records no resolution assumption when every team-managed step has its own resolution rule', async () => {
    const workflow = { ...liveWorkflow(), scope: { type: 'PROJECT', project: { id: '101' } } };
    for (const t of workflow.transitions) t.actions = [{ ruleKey: 'system:update-field', parameters: { field: 'resolution', value: '', mode: 'replace' } }];
    const { model } = await scan(mockSite({ workflow }), ['FIN']);
    expect(tx(model, 'Reopen').postFunctions).toEqual(['system:clear-resolution']);
    expect(gapCodes(model, false)).not.toContain('TEAM_MANAGED_RESOLUTION');
  });

  it('fails with a clear error when nothing can be scanned', async () => {
    await expect(scan(mockSite({ overrides: { 'GET /rest/api/3/project/search': { status: 403 } } }))).rejects.toThrow(/project/i);
    await expect(scan(mockSite({ overrides: { 'GET /rest/api/3/workflows/search': { status: 401 } } }))).rejects.toThrow(/workflow/i);
    await expect(scan(mockSite(), ['NOPE'])).rejects.toThrow(/NOPE|no project/i);
  });

  it('retries once on rate limiting', async () => {
    let hits = 0;
    const site = mockSite({ overrides: { 'GET /rest/api/3/role': () => (++hits === 1 ? { status: 429 } : { body: [{ id: 10002, name: 'Developers' }] }) } });
    await scan(site);
    expect(hits).toBe(2);
  });
});

describe('seedDemoWorkflowToJira', () => {
  const NAMES = ['sox-developers', 'vendor-engineers', 'finance-approvers', 'release-managers', 'break-glass'];
  const ready = (extra: Parameters<typeof mockApi>[0] = {}) =>
    mockSite({
      overrides: {
        'GET /rest/api/3/group/bulk': (_c, url) => page(NAMES.filter((n) => url.searchParams.getAll('groupName').includes(n)).map((name) => ({ name, groupId: `gid-${name}` })), url),
        'GET /rest/api/3/field': { body: [{ id: 'customfield_10072', name: 'Approver', custom: true, schema: { type: 'user', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:userpicker' } }] },
        'GET /rest/api/3/resolution/search': (_c, url) => page([{ id: '10000', name: 'Done' }], url),
        'POST /rest/api/3/workflows/create': { body: { workflows: [{ id: 'wf-new', name: 'x' }], statuses: [] } },
        ...extra,
      },
    });

  it('creates a live workflow when every prerequisite exists', async () => {
    const site = ready();
    const r = await seedDemoWorkflowToJira('sox', site);
    expect(r).toMatchObject({ ok: true, mode: 'LIVE_JIRA_WORKFLOW', appliedLive: true, workflowId: 'wf-new' });
    const sent = site.calls.find((c) => c.path === '/rest/api/3/workflows/create')!.body;
    expect(sent).toEqual(r.requestPayload);
    expect(sent.scope).toEqual({ type: 'GLOBAL' });
    expect(sent.statuses.map((s: any) => s.statusCategory).sort()).toEqual(['DONE', 'IN_PROGRESS', 'IN_PROGRESS', 'IN_PROGRESS', 'IN_PROGRESS', 'TODO']);
    const w = sent.workflows[0];
    expect(w.transitions.filter((t: any) => t.type === 'INITIAL')).toHaveLength(1);
    const hold = sent.statuses.find((s: any) => s.name.endsWith('Emergency Hold'));
    expect(w.statuses.find((s: any) => s.statusReference === hold.statusReference).properties).toMatchObject({ 'jira.permission.transition.group': 'break-glass', 'jira.issue.editable': 'false' });
    const approve = w.transitions.find((t: any) => t.name === 'Approve Change');
    expect(approve.conditions.operation).toBe('ANY');
    expect(approve.conditions.conditions.map((c: any) => c.parameters)).toEqual([{ groupIds: 'gid-finance-approvers' }, { allowUserCustomFields: 'customfield_10072' }]);
    expect(JSON.stringify(sent)).not.toContain('<');
  });

  it.each([403, 422, 400, 409])('falls back to the digital twin when Jira answers %i', async (status) => {
    const r = await seedDemoWorkflowToJira('sox', ready({ 'POST /rest/api/3/workflows/create': { status, body: { errorMessages: ['A status with that name already exists'] } } }));
    expect(r).toMatchObject({ ok: true, mode: 'DIGITAL_TWIN_SANDBOX', appliedLive: false });
    expect(r.reason).toContain(String(status));
    expect(r.requestPayload.workflows).toHaveLength(1);
  });

  it('does not call create for a non-admin', async () => {
    const site = ready({ 'GET /rest/api/3/mypermissions': { body: { permissions: { ADMINISTER: { havePermission: false }, BROWSE_PROJECTS: { havePermission: true } } } } });
    const r = await seedDemoWorkflowToJira('sox', site);
    expect(r).toMatchObject({ mode: 'DIGITAL_TWIN_SANDBOX', appliedLive: false, reason: expect.stringMatching(/administer jira/i) });
    expect(site.calls.some((c) => c.path.includes('workflows/create'))).toBe(false);
  });

  it('refuses to create a weaker workflow when referenced groups are missing', async () => {
    const site = mockSite();
    const r = await seedDemoWorkflowToJira('sox', site);
    expect(r.mode).toBe('DIGITAL_TWIN_SANDBOX');
    expect(r.missingPrerequisites).toEqual(expect.arrayContaining(['group sox-developers', 'group finance-approvers']));
    expect(site.calls.some((c) => c.path.includes('workflows/create'))).toBe(false);
    expect(JSON.stringify(r.requestPayload)).toContain('<group-id:finance-approvers>');
  });

  it('never throws, even when Jira is unreachable', async () => {
    const r = await seedDemoWorkflowToJira('clean', mockApi({}));
    expect(r).toMatchObject({ ok: true, mode: 'DIGITAL_TWIN_SANDBOX', appliedLive: false });
  });

  it('round-trips: compiling the emitted workflow reproduces the blueprint guards', async () => {
    const r = await seedDemoWorkflowToJira('sox', ready());
    const sent = r.requestPayload;
    const emitted = { ...sent.workflows[0], id: 'wf-uuid-1', name: 'Change Control', scope: { type: 'GLOBAL' }, version: { id: 'v', versionNumber: 1 } };
    const site = mockSite({
      workflow: emitted as any,
      members: Object.fromEntries(NAMES.map((n) => [n, []])) as any,
      overrides: {
        'POST /rest/api/3/workflows': { body: { workflows: [emitted], statuses: sent.statuses.map((s: any, i: number) => ({ ...s, id: String(20000 + i) })) } },
        'GET /rest/api/3/group/bulk': (_c, url) => page(NAMES.filter((n) => url.searchParams.getAll('groupId').includes(`gid-${n}`)).map((name) => ({ name, groupId: `gid-${name}` })), url),
      },
    });
    const { model } = await scan(site, ['FIN']);
    const blueprint = loadBlueprint('sox');
    for (const t of blueprint.transitions) {
      const live = tx(model, t.name);
      expect(rules(live.conditions), t.name).toEqual(rules(t.conditions));
      expect(live.postFunctions, t.name).toEqual(t.postFunctions);
      expect(live.transitionClass === 'standard' ? t.transitionClass : live.transitionClass, t.name).toBe(t.transitionClass);
    }
    for (const s of blueprint.statuses) {
      const live = model.statuses.find((x) => x.name.endsWith(s.name))!;
      expect([live.category, live.editable, live.transitionAllowedGroupsOverride], s.name).toEqual([s.category, s.editable, s.transitionAllowedGroupsOverride]);
    }
  });
});

describe('buildJiraPatchPreviewAndApply', () => {
  const liveRepair = async (site = mockSite()) => {
    const scanned = await scan(site);
    const repair = synthesizeRepair(scanned.model, { maxRuntimeMs: 60_000 });
    expect(repair.status).toBe('REPAIRED');
    return { site, scanned, repair };
  };

  it('previews blueprint mutations as inspectable REST calls without calling Jira', async () => {
    const model = loadBlueprint('sox');
    const repair = synthesizeRepair(model, { maxRuntimeMs: 60_000 });
    const api = mockApi({});
    const r = await buildJiraPatchPreviewAndApply(model, repair.selectedKnobs, false, { api });
    expect(api.calls).toEqual([]);
    expect(r.appliedLive).toBe(false);
    expect(r.operations.map((o) => o.knobId).sort()).toEqual(repair.selectedKnobs.map((k) => k.id).sort());
    const workflowOps = r.operations.filter((o) => o.channel === 'workflow');
    expect(workflowOps.every((o) => o.method === 'POST' && o.path === '/rest/api/3/workflows/update')).toBe(true);
    const page = r.operations.find((o) => o.channel === 'confluence')!;
    expect(page).toMatchObject({ method: 'PUT', path: '/wiki/rest/api/content/sox-workpapers/restriction', automatable: false });
    const approve = r.workflowDiff.transitions.find((d) => d.name === 'Approve Change')!;
    expect(JSON.stringify(approve.before)).toContain('allowUserCustomFields');
    expect(JSON.stringify(approve.after)).not.toContain('allowUserCustomFields');
    expect(r.workflowDiff.statuses.map((s) => s.name)).toContain('Emergency Hold');
    expect(r.updateRequestBody!.workflows[0].transitions.length).toBe(model.transitions.length);
  });

  it('previews scheme grant removal with the real grant id', async () => {
    const { scanned } = await liveRepair();
    const knob = {
      id: 'k', label: 'Revoke TRANSITION_ISSUES from group devs', effect: 'restrict' as const, naive: true, baseEditWeight: 1, brokenPaths: [], cost: 1,
      mutation: { kind: 'removeSchemeHolder' as const, scheme: 'TRANSITION_ISSUES' as const, holder: { type: 'group' as const, parameter: 'devs' } },
    };
    const r = await buildJiraPatchPreviewAndApply(scanned.model, [knob], false, { api: mockApi({}), source: scanned.source });
    expect(r.operations[0]).toMatchObject({ method: 'DELETE', path: '/rest/api/3/permissionscheme/10100/permission/20002', channel: 'permission-scheme', automatable: false });
  });

  it('edits the real workflow JSON surgically, preserving everything it did not need to touch', async () => {
    const { scanned, repair } = await liveRepair();
    const r = await buildJiraPatchPreviewAndApply(scanned.model, repair.selectedKnobs, false, { api: mockApi({}), source: scanned.source });
    const sent = r.updateRequestBody!.workflows[0];
    expect(sent).toMatchObject({ id: 'wf-uuid-1', version: { id: 'ver-1', versionNumber: 3 } });
    expect(sent.statuses[2].layout).toEqual({ x: 200, y: 0 });
    expect(sent.transitions.find((t: any) => t.id === '41')).toEqual(liveWorkflow().transitions[4]);
    const approve = sent.transitions.find((t) => t.id === '21')!;
    expect(JSON.stringify(approve)).not.toContain('customfield_10072');
    expect(approve.conditions!.conditions![0]).toMatchObject({ id: 'rule-approve', parameters: { groupIds: 'gid-approvers' } });
  });

  const updatable = () => {
    const site = mockSite({
      overrides: {
        'POST /rest/api/3/workflows/update': (call) => {
          const next = call.body.workflows[0];
          site.state.workflow = { ...site.state.workflow, statuses: next.statuses, transitions: next.transitions, version: { id: 'ver-2', versionNumber: 4 } };
          return { body: { workflows: [site.state.workflow], statuses: [] } };
        },
      },
    });
    return site;
  };

  it('applies the workflow patch live, then re-scans and proves what Jira now holds', async () => {
    const { site, scanned, repair } = await liveRepair(updatable());
    const r = await buildJiraPatchPreviewAndApply(scanned.model, repair.selectedKnobs, true, { api: site, source: scanned.source });
    expect(r.reason).toBeNull();
    expect(r.appliedLive).toBe(true);
    expect(r.operations.every((o) => o.status === 'applied')).toBe(true);
    expect(site.calls.filter((c) => c.path === '/rest/api/3/workflows/update')).toHaveLength(1);
    expect(verifyGovernanceModel(r.rescanned!.model).violations).toEqual([]);
  });

  it('refuses to apply when its safety check cannot finish in time', async () => {
    const { site, scanned, repair } = await liveRepair(updatable());
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 60_000));
    try {
      const r = await buildJiraPatchPreviewAndApply(scanned.model, repair.selectedKnobs, true, { api: site, source: scanned.source });
      expect(r).toMatchObject({ appliedLive: false, reason: expect.stringMatching(/too large to check/i) });
    } finally {
      clock.mockRestore();
    }
    expect(site.calls.some((c) => c.path === '/rest/api/3/workflows/update')).toBe(false);
  });

  it('refuses to apply when the live configuration drifted after the scan', async () => {
    const { site, scanned, repair } = await liveRepair(updatable());
    site.state.workflow.transitions[1].name = 'Submit (edited by someone else)';
    const r = await buildJiraPatchPreviewAndApply(scanned.model, repair.selectedKnobs, true, { api: site, source: scanned.source });
    expect(r).toMatchObject({ appliedLive: false, reason: expect.stringMatching(/changed/i) });
    expect(site.calls.some((c) => c.path === '/rest/api/3/workflows/update')).toBe(false);
  });

  it('refuses when another project using the same workflow was not part of the proof', async () => {
    const { site, scanned, repair } = await liveRepair(updatable());
    const r = await buildJiraPatchPreviewAndApply(scanned.model, repair.selectedKnobs, true, { api: site, source: { ...scanned.source, projectKeys: ['FIN'] } });
    expect(r.appliedLive).toBe(false);
  });

  it('refuses a non-admin and a blueprint model', async () => {
    const { scanned, repair } = await liveRepair();
    const nonAdmin = mockSite({ admin: false });
    expect(await buildJiraPatchPreviewAndApply(scanned.model, repair.selectedKnobs, true, { api: nonAdmin, source: scanned.source })).toMatchObject({ appliedLive: false, reason: expect.stringMatching(/admin/i) });
    const blueprint = loadBlueprint('sox');
    const api = mockApi({});
    expect(await buildJiraPatchPreviewAndApply(blueprint, synthesizeRepair(blueprint, { maxRuntimeMs: 60_000 }).selectedKnobs, true, { api })).toMatchObject({ appliedLive: false, reason: expect.stringMatching(/live/i) });
    expect(api.calls).toEqual([]);
  });

  it('refuses a partial apply that would create a new violation', async () => {
    const { site, scanned } = await liveRepair(updatable());
    // Approved only lets "release" out, so also requiring "approvers" to deploy leaves nobody able to.
    const lockout = {
      id: 'k', label: 'x', effect: 'restrict' as const, naive: false, baseEditWeight: 1, brokenPaths: [], cost: 1,
      mutation: { kind: 'addGroupGuard' as const, transitionId: '41', group: 'approvers' },
    };
    const r = await buildJiraPatchPreviewAndApply(scanned.model, [lockout], true, { api: site, source: scanned.source });
    expect(r).toMatchObject({ appliedLive: false, reason: expect.stringMatching(/new violation|strand/i) });
    expect(r.reason).toContain('INV-DLK-03|10002');
    expect(site.calls.some((c) => c.path === '/rest/api/3/workflows/update')).toBe(false);
  });

  it('reports a rejected update without claiming success', async () => {
    const site = mockSite({ overrides: { 'POST /rest/api/3/workflows/update': { status: 409, body: { errorMessages: ['Version conflict'] } } } });
    const { scanned, repair } = await liveRepair(site);
    const r = await buildJiraPatchPreviewAndApply(scanned.model, repair.selectedKnobs, true, { api: site, source: scanned.source });
    expect(r).toMatchObject({ appliedLive: false, reason: expect.stringContaining('Version conflict') });
    expect(r.operations.filter((o) => o.channel === 'workflow').every((o) => o.status === 'failed')).toBe(true);
  });
});

describe('loadIssueHistory', () => {
  const history = (id: number, author: string, from: string, to: string) => ({
    id: String(id), created: `2026-11-${String(10 + id).padStart(2, '0')}T10:00:00.000+0000`, author: { accountId: author, displayName: author },
    items: [{ field: 'status', fieldId: 'status', from, to }, { field: 'summary', fromString: 'a', toString: 'b' }],
  });
  it('returns status changes oldest first with the creator', async () => {
    const api = mockApi({
      'GET /rest/api/3/issue/CHG-1': { body: { fields: { creator: { accountId: 'u0' }, status: { id: '3' } }, changelog: { total: 2, histories: [history(2, 'b', '2', '3'), history(1, 'a', '1', '2')] } } },
    });
    const h = await loadIssueHistory('CHG-1', api);
    expect(h).toMatchObject({ creatorAccountId: 'u0', complete: true });
    expect(h.statusChanges.map((c) => [c.authorAccountId, c.fromStatusId, c.toStatusId])).toEqual([['a', '1', '2'], ['b', '2', '3']]);
    expect(api.calls[0].path).toContain('expand=changelog');
  });
  it('pages the changelog endpoint when the expansion is truncated', async () => {
    const all = Array.from({ length: 230 }, (_, i) => history(i + 1, 'a', '1', '2'));
    const api = mockApi({
      'GET /rest/api/3/issue/CHG-1': { body: { fields: {}, changelog: { total: 230, histories: all.slice(-100) } } },
      'GET /rest/api/3/issue/CHG-1/changelog': (_c, url) => page(all, url),
    });
    const h = await loadIssueHistory('CHG-1', api);
    expect(h.complete).toBe(true);
    expect(h.statusChanges).toHaveLength(230);
  });
  it('says when the history is too long to read completely', async () => {
    const api = mockApi({
      'GET /rest/api/3/issue/CHG-1': { body: { fields: {}, changelog: { total: 100_000, histories: [] } } },
      'GET /rest/api/3/issue/CHG-1/changelog': () => ({ body: { values: [history(1, 'a', '1', '2')], isLast: false, total: 100_000 } }),
    });
    expect((await loadIssueHistory('CHG-1', api)).complete).toBe(false);
  });
  it('throws on an unreadable issue', async () => {
    await expect(loadIssueHistory('CHG-1', mockApi({}))).rejects.toThrow(/404/);
  });
});

const SITE_ADDRESS = 'https://x.atlassian.net';

describe('Confluence adapter', () => {
  const confluence = (over: Parameters<typeof mockApi>[0] = {}) =>
    mockApi({
      'GET /rest/api/3/serverInfo': { body: { baseUrl: 'https://x.atlassian.net' } },
      'GET /rest/api/3/issue/FIN-1/remotelink': {
        body: [
          { id: 1, application: { type: 'com.atlassian.confluence' }, globalId: 'appId=abc&pageId=111', object: { title: 'Ledger', url: 'https://x.atlassian.net/wiki/pages/viewpage.action?pageId=111' } },
          { id: 2, object: { title: 'Spec', url: 'https://x.atlassian.net/wiki/spaces/FIN/pages/222/Spec' } },
          { id: 3, object: { title: 'Unrelated', url: 'https://example.com/pages/333' } },
          { id: 4, application: { type: 'com.atlassian.confluence' }, globalId: 'appId=abc&pageId=111', object: { title: 'Ledger again', url: 'https://x.atlassian.net/wiki/pages/viewpage.action?pageId=111' } },
        ],
      },
      'GET /wiki/api/v2/pages/111': { body: { id: '111', title: 'Ledger', spaceId: '900', status: 'current' } },
      'GET /wiki/api/v2/pages/111/restriction-state': { body: { state: 'OPEN' } },
      'GET /wiki/api/v2/spaces/900/permissions': (_c, url) =>
        url.searchParams.get('cursor')
          ? { body: { results: [{ id: '3', principal: { type: 'group', id: 'gid-contractors' }, operation: { key: 'read', targetType: 'space' } }], _links: {} } }
          : {
              body: {
                results: [
                  { id: '1', principal: { type: 'group', id: 'gid-approvers' }, operation: { key: 'read', targetType: 'space' } },
                  { id: '2', principal: { type: 'group', id: 'gid-devs' }, operation: { key: 'create', targetType: 'page' } },
                  { id: '4', principal: { type: 'user', id: 'acc-rel-1' }, operation: { key: 'read', targetType: 'space' } },
                ],
                _links: { next: '/wiki/api/v2/spaces/900/permissions?cursor=abc&limit=250' },
              },
            },
      'GET /rest/api/3/group/bulk': (_c, url) =>
        page(url.searchParams.getAll('groupId').map((groupId) => ({ groupId, name: groupId.replace('gid-', '') })), url),
      ...over,
    });

  it('finds linked Confluence pages once each', async () => {
    const r = await scanIssueConfluenceLinks('FIN-1', confluence());
    expect(r.pageIds).toEqual(['111', '222']);
    expect(r.warnings).toEqual([]);
  });

  /** One work item whose web links have the given addresses, shaped as Jira stores a link added by hand. */
  const webLinks = (urls: string[], site: { status?: number; body?: unknown } = { body: { baseUrl: 'https://x.atlassian.net' } }) =>
    mockApi({
      'GET /rest/api/3/serverInfo': site,
      'GET /rest/api/3/issue/FIN-1/remotelink': { body: urls.map((url, i) => ({ id: 10000 + i, application: {}, object: { url, title: `Link ${i + 1}` } })) },
    });
  const SITE = SITE_ADDRESS;
  const OTHER_SITE = 'This link is for another site, so the app did not check it.';
  const NO_PAGE = 'The app could not tell which page this link opens, so it did not check who can read it.';
  const SITE_UNKNOWN = 'The app could not confirm that this link is for your site, so it did not check it.';

  // Expected page numbers come from a separate encoder of Atlassian's published short-link method,
  // except the first, which is a link and its full address as seen on a real Cloud site.
  it.each([
    ['AwAJ', '589827'],
    ['-R4zlQ', '2503155453'],
    ['_ikCFg', '369240570'],
    ['e-IFKgE', '5000000123'],
    ['AwAJ/', '589827'],
    ['AwAJ?atlOrigin=abc', '589827'],
  ])('reads the short link /wiki/x/%s as page %s', async (code, pageId) => {
    const r = await scanIssueConfluenceLinks('FIN-1', webLinks([`${SITE}/wiki/x/${code}`]));
    expect(r).toMatchObject({ pageIds: [pageId], links: [{ pageId, title: 'Link 1' }], unchecked: [] });
  });

  it('counts a page once when it is linked by both its short and its full address', async () => {
    const r = await scanIssueConfluenceLinks('FIN-1', webLinks([`${SITE}/wiki/x/AwAJ`, `${SITE}/wiki/spaces/~abc/pages/589827/Gate+test+page`]));
    expect(r).toMatchObject({ pageIds: ['589827'], unchecked: [] });
  });

  it.each([
    'https://other.atlassian.net/wiki/spaces/FIN/pages/222/Spec',
    'https://other.atlassian.net/wiki/x/AwAJ',
    'https://other.atlassian.net/wiki/home',
    'https://wiki.example.com/wiki/pages/viewpage.action?pageId=222',
    'https://x.atlassian.net.example.com/wiki/spaces/FIN/pages/222/Spec',
  ])('never reads another site\'s link as a page here: %s', async (url) => {
    const r = await scanIssueConfluenceLinks('FIN-1', webLinks([url]));
    expect(r.pageIds).toEqual([]);
    expect(r.unchecked).toEqual([{ key: 'link:10000', title: 'Link 1', reason: OTHER_SITE }]);
  });

  it.each(['/wiki/display/FIN/Ledger', '/wiki/spaces/FIN/overview', '/wiki/x/A.B', '/wiki/x/AAAAAAAAAAAAAAAA', '/wiki/x/AAAA', '/wiki/spaces/FIN/pages/edit-v2/222'])(
    'reports a Confluence link it cannot turn into a page, instead of dropping it: %s',
    async (path) => {
      const r = await scanIssueConfluenceLinks('FIN-1', webLinks([`${SITE}${path}`]));
      expect(r.pageIds).toEqual([]);
      expect(r.unchecked).toEqual([{ key: 'link:10000', title: 'Link 1', reason: NO_PAGE }]);
    },
  );

  it('does not ask for the site address when no link could be a Confluence link', async () => {
    const api = webLinks(['https://example.com/pages/333', 'https://x.atlassian.net/browse/FIN-2', 'not a url']);
    expect(await scanIssueConfluenceLinks('FIN-1', api)).toEqual({ pageIds: [], links: [], unchecked: [], warnings: [] });
    expect(api.calls.map((c) => c.path)).toEqual(['/rest/api/3/issue/FIN-1/remotelink']);
  });

  it.each([{ body: { baseUrl: SITE_ADDRESS } }, { status: 403 }])('ignores another website that only happens to use /wiki/ in its addresses', async (site) => {
    const api = webLinks(['https://en.wikipedia.org/wiki/Separation_of_duties', 'https://docs.example.org/wiki/x'], site);
    expect(await scanIssueConfluenceLinks('FIN-1', api)).toMatchObject({ pageIds: [], unchecked: [] });
  });

  it('reports an unreadable link on a custom site address too', async () => {
    const api = webLinks(['https://docs.example.com/wiki/display/FIN/Ledger'], { body: { baseUrl: SITE_ADDRESS, displayUrlConfluence: 'https://docs.example.com' } });
    expect((await scanIssueConfluenceLinks('FIN-1', api)).unchecked).toEqual([{ key: 'link:10000', title: 'Link 1', reason: NO_PAGE }]);
  });

  it.each(['displayUrl', 'displayUrlConfluence'])('accepts the site\'s custom address given as %s', async (field) => {
    const api = webLinks(['https://docs.example.com/wiki/spaces/FIN/pages/222/Spec'], { body: { baseUrl: 'https://x.atlassian.net', [field]: 'https://docs.example.com' } });
    expect(await scanIssueConfluenceLinks('FIN-1', api)).toMatchObject({ pageIds: ['222'], unchecked: [] });
  });

  it.each([{ status: 403 }, { body: {} }, { body: { baseUrl: 'not a url' } }])('reads no page when the site address is unavailable', async (site) => {
    const r = await scanIssueConfluenceLinks('FIN-1', webLinks([`${SITE}/wiki/x/AwAJ`], site));
    expect(r.pageIds).toEqual([]);
    expect(r.unchecked).toEqual([{ key: 'link:10000', title: 'Link 1', reason: SITE_UNKNOWN }]);
  });

  it('maps space readers, following pagination and ignoring non-read grants', async () => {
    const r = await scanConfluencePagesExposure(['111'], confluence());
    expect(r.links).toEqual([{ pageId: '111', title: 'Ledger', attachedToConfidentialFlow: false, allowedGroups: ['approvers', 'contractors'], anonymousAccess: false }]);
    expect(r.userReaders).toEqual({ '111': ['acc-rel-1'] });
    expect(r.unreadPageIds).toEqual([]);
  });

  it('marks a view-restricted page as an upper bound', async () => {
    const r = await scanConfluencePagesExposure(['111'], confluence({ 'GET /wiki/api/v2/pages/111/restriction-state': { body: { state: 'VIEW_RESTRICTED' } } }));
    expect(r.links[0].viewersUpperBound).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/has viewing restrictions.*counts everyone who can read the space/i);
  });

  it('reports an anonymous principal and always says v2 may not expose anonymous access', async () => {
    const anon = confluence({ 'GET /wiki/api/v2/spaces/900/permissions': { body: { results: [{ principal: { type: 'anonymous', id: 'anonymous' }, operation: { key: 'read', targetType: 'space' } }] } } });
    const r = await scanConfluencePagesExposure(['111'], anon);
    expect(r.links[0].anonymousAccess).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/anonymous/i);
  });

  it('marks space-role readers as unresolved rather than safe', async () => {
    const role = confluence({ 'GET /wiki/api/v2/spaces/900/permissions': { body: { results: [{ principal: { type: 'role', id: 'r1' }, operation: { key: 'read', targetType: 'space' } }] } } });
    const r = await scanConfluencePagesExposure(['111'], role);
    expect(r.unresolvedPageIds).toEqual(['111']);
  });

  it.each([403, 404, 500])('never throws on %i', async (status) => {
    const r = await scanConfluencePagesExposure(['111', '999'], confluence({ 'GET /wiki/api/v2/pages/111': { status } }));
    expect(r.links).toEqual([]);
    expect(r.unreadPageIds).toEqual(['111', '999']);
    expect(r.warnings.length).toBeGreaterThanOrEqual(2);
    const links = await scanIssueConfluenceLinks('FIN-1', mockApi({ 'GET /rest/api/3/issue/FIN-1/remotelink': { status } }));
    expect(links).toMatchObject({ pageIds: [], warnings: [expect.any(String)] });
  });

  it('never throws when Confluence is not installed at all', async () => {
    const api = confluence();
    api.requestConfluence = async () => { throw new Error('app is not installed on Confluence'); };
    const r = await scanConfluencePagesExposure(['111'], api);
    expect(r.unreadPageIds).toEqual(['111']);
    expect(r.warnings.join(' ')).toContain('not installed');
  });

  it('treats a page it cannot read in a live scan as a gap in the proof', async () => {
    const site = mockSite({ securityLevels: [{ id: '1', name: 'Confidential', isDefault: true }], securityMembers: [{ type: 'group', parameter: 'approvers' }] });
    const r = await scanLiveJiraGovernance({ projectKeys: ['FIN'], confluencePageIds: ['999'] }, site);
    expect(r.model.inputGaps!.map((g) => g.code)).toContain('CONFLUENCE_PAGE_UNREAD');
  });

  it('reads members of page-reader groups so an uncleared reader cannot slip through', async () => {
    const site = mockSite({
      securityLevels: [{ id: '1', name: 'Confidential', isDefault: true }],
      securityMembers: [{ type: 'group', parameter: 'approvers' }],
      overrides: {
        'GET /wiki/api/v2/pages/111': { body: { id: '111', title: 'Ledger', spaceId: '900' } },
        'GET /wiki/api/v2/pages/111/restriction-state': { body: { state: 'OPEN' } },
        'GET /wiki/api/v2/spaces/900/permissions': { body: { results: [{ principal: { type: 'group', id: 'gid-contractors' }, operation: { key: 'read', targetType: 'space' } }] } },
      },
    });
    const r = await scanLiveJiraGovernance({ projectKeys: ['FIN'], confluencePageIds: ['111'] }, site);
    expect(r.model.confluenceLinks[0]).toMatchObject({ attachedToConfidentialFlow: true, allowedGroups: ['contractors'] });
    expect(verifyGovernanceModel(r.model).violations.map((v) => v.key)).toContain('INV-PHI-04|confluence|111');
  });
});
