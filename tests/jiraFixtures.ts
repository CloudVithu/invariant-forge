/** Payloads shaped after Atlassian's published OpenAPI schemas for Jira Cloud REST v3. */
import { mockApi, page } from './mockApi';

export const GROUP_IDS: Record<string, string> = { devs: 'gid-devs', approvers: 'gid-approvers', contractors: 'gid-contractors', release: 'gid-release' };

const person = (accountId: string, displayName: string, accountType = 'atlassian', active = true) => ({ accountId, displayName, accountType, active });

export const MEMBERS: Record<string, ReturnType<typeof person>[]> = {
  devs: [person('acc-dev-1', 'Dev One'), person('acc-dev-2', 'Dev Two'), person('acc-con-1', 'Contractor One'), person('acc-bot', 'Build Bot', 'app')],
  approvers: [person('acc-apr-1', 'Approver One'), person('acc-apr-2', 'Approver Two')],
  contractors: [person('acc-con-1', 'Contractor One')],
  release: [person('acc-rel-1', 'Release One')],
};

export const STATUSES = [
  { statusReference: 'ref-todo', id: '10000', name: 'To Do', statusCategory: 'TODO' },
  { statusReference: 'ref-review', id: '10001', name: 'In Review', statusCategory: 'IN_PROGRESS' },
  { statusReference: 'ref-approved', id: '10002', name: 'Approved', statusCategory: 'IN_PROGRESS' },
  { statusReference: 'ref-done', id: '10003', name: 'Done', statusCategory: 'DONE' },
];

const restrict = (parameters: Record<string, string>, id?: string) => ({ id, ruleKey: 'system:restrict-issue-transition', parameters });
const groups = (...names: string[]) => restrict({ groupIds: names.map((n) => GROUP_IDS[n]).join(',') });
const link = (fromStatusReference: string) => ({ fromStatusReference, fromPort: 0, toPort: 0 });

export function liveWorkflow() {
  return {
    id: 'wf-uuid-1',
    name: 'Change Control',
    description: 'Regulated change control',
    scope: { type: 'GLOBAL' },
    version: { id: 'ver-1', versionNumber: 3 },
    startPointLayout: { x: 0, y: 0 },
    statuses: [
      { statusReference: 'ref-todo', properties: {}, layout: { x: 0, y: 0 } },
      { statusReference: 'ref-review', properties: { 'jira.issue.editable': 'true' }, layout: { x: 100, y: 0 } },
      { statusReference: 'ref-approved', properties: { 'jira.issue.editable': 'false', 'jira.permission.transition.group': 'release' }, layout: { x: 200, y: 0 } },
      { statusReference: 'ref-done', properties: { 'jira.issue.editable': 'false' }, layout: { x: 300, y: 0 } },
    ],
    transitions: [
      { id: '1', type: 'INITIAL', name: 'Create', toStatusReference: 'ref-todo', links: [], validators: [], actions: [] },
      {
        id: '11', type: 'DIRECTED', name: 'Submit for review', toStatusReference: 'ref-review', links: [link('ref-todo')],
        conditions: { operation: 'ALL', conditions: [groups('devs')], conditionGroups: [] }, validators: [], actions: [],
      },
      {
        id: '21', type: 'DIRECTED', name: 'Approve', toStatusReference: 'ref-approved', links: [link('ref-review')],
        conditions: { operation: 'ANY', conditions: [restrict({ groupIds: GROUP_IDS.approvers, allowUserCustomFields: 'customfield_10072' }, 'rule-approve')], conditionGroups: [] },
        validators: [], actions: [],
      },
      {
        id: '31', type: 'DIRECTED', name: 'Reject', toStatusReference: 'ref-todo', links: [link('ref-review')],
        conditions: { operation: 'ALL', conditions: [groups('approvers')], conditionGroups: [] }, validators: [], actions: [],
      },
      {
        id: '41', type: 'DIRECTED', name: 'Deploy', toStatusReference: 'ref-done', links: [link('ref-approved')],
        conditions: { operation: 'ALL', conditions: [groups('release')], conditionGroups: [] }, validators: [],
        actions: [{ ruleKey: 'system:update-field', parameters: { field: 'resolution', value: '10000', mode: 'replace' } }],
      },
      {
        id: '51', type: 'DIRECTED', name: 'Reopen', toStatusReference: 'ref-todo', links: [link('ref-done')],
        conditions: { operation: 'ALL', conditions: [groups('release')], conditionGroups: [] }, validators: [], actions: [],
      },
    ] as any[],
  };
}

export function permissionScheme() {
  let id = 20000;
  const grant = (permission: string, type: string, extra: { parameter?: string; value?: string } = {}) => ({ id: id++, permission, holder: { type, ...extra } as { type: string; parameter?: string; value?: string } });
  const group = (permission: string, name: string) => grant(permission, 'group', { parameter: name, value: GROUP_IDS[name] });
  return {
    id: 10100,
    name: 'Regulated scheme',
    permissions: [
      grant('BROWSE_PROJECTS', 'applicationRole'),
      group('EDIT_ISSUES', 'devs'),
      group('TRANSITION_ISSUES', 'devs'),
      group('TRANSITION_ISSUES', 'approvers'),
      group('TRANSITION_ISSUES', 'release'),
      grant('ASSIGN_ISSUES', 'projectRole', { parameter: '10002', value: '10002' }),
      grant('ADD_COMMENTS', 'anyone'),
    ],
  };
}

export interface SiteOptions {
  workflow?: ReturnType<typeof liveWorkflow>;
  scheme?: ReturnType<typeof permissionScheme>;
  admin?: boolean;
  /** Status returned by every issue-security endpoint (403/404 simulate Free tier or no access). */
  securityStatus?: number;
  securityLevels?: Array<{ id: string; name: string; isDefault?: boolean }>;
  securityMembers?: Array<{ type: string; parameter?: string; value?: string }>;
  members?: typeof MEMBERS;
  overrides?: Parameters<typeof mockApi>[0];
}

export const PROJECTS = [
  { id: '101', key: 'FIN', name: 'Finance', style: 'classic' },
  { id: '102', key: 'FIN2', name: 'Finance Two', style: 'classic' },
  { id: '103', key: 'OTH', name: 'Other', style: 'classic' },
];

export function mockSite(o: SiteOptions = {}) {
  const state = { workflow: o.workflow ?? liveWorkflow() };
  const scheme = o.scheme ?? permissionScheme();
  const members = o.members ?? MEMBERS;
  const routes: Parameters<typeof mockApi>[0] = {
    'GET /rest/api/3/mypermissions': {
      body: { permissions: Object.fromEntries(['ADMINISTER', 'ADMINISTER_PROJECTS', 'BROWSE_PROJECTS'].map((k) => [k, { key: k, havePermission: k === 'ADMINISTER' ? (o.admin ?? true) : true }])) },
    },
    'GET /rest/api/3/myself': { body: { accountId: 'acc-admin', displayName: 'Site Admin' } },
    'GET /rest/api/3/user': (_c, url) => {
      const accountId = url.searchParams.get('accountId')!;
      return { body: { accountId, accountType: 'atlassian', displayName: accountId, active: true } };
    },
    'GET /rest/api/3/project/search': (_c, url) => {
      const keys = url.searchParams.getAll('keys');
      return page(keys.length ? PROJECTS.filter((p) => keys.includes(p.key)) : PROJECTS, url);
    },
    'GET /rest/api/3/workflowscheme/project': (_c, url) => {
      const id = url.searchParams.get('projectId')!;
      return { body: { values: [{ projectIds: [id], workflowScheme: { id: 1, defaultWorkflow: id === '103' ? 'Other workflow' : 'Change Control' } }] } };
    },
    'GET /rest/api/3/workflows/search': (_c, url) => page([{ id: 'wf-uuid-1', name: 'Change Control' }, { id: 'wf-uuid-2', name: 'Other workflow' }], url),
    'POST /rest/api/3/workflows': (call) => ({
      body: { statuses: STATUSES, workflows: call.body.workflowIds.includes('wf-uuid-1') ? [state.workflow] : [{ ...liveWorkflow(), id: 'wf-uuid-2', name: 'Other workflow' }] },
    }),
    'GET /rest/api/3/permissionscheme/10100': { body: scheme },
    'GET /rest/api/3/role': { body: [{ id: 10002, name: 'Developers' }] },
    'GET /rest/api/3/group/bulk': (_c, url) => {
      const ids = url.searchParams.getAll('groupId');
      const names = url.searchParams.getAll('groupName');
      const all = !ids.length && !names.length;
      return page(Object.entries(GROUP_IDS).filter(([n, id]) => all || ids.includes(id) || names.includes(n)).map(([name, groupId]) => ({ name, groupId })), url);
    },
    'GET /rest/api/3/group/member': (_c, url) => {
      const name = url.searchParams.get('groupname')!;
      return members[name] ? page(members[name], url) : { status: 404 };
    },
  };
  for (const p of PROJECTS) {
    routes[`GET /rest/api/3/project/${p.key}/permissionscheme`] = { body: { id: scheme.id, name: scheme.name } };
    routes[`GET /rest/api/3/project/${p.key}/securitylevel`] = o.securityStatus ? { status: o.securityStatus } : { body: { levels: o.securityLevels ?? [] } };
    routes[`GET /rest/api/3/project/${p.key}/role`] = { body: { Developers: `https://site.invalid/rest/api/3/project/${p.id}/role/10002` } };
    routes[`GET /rest/api/3/project/${p.key}/role/10002`] = {
      body: { id: 10002, name: 'Developers', actors: [{ type: 'atlassian-group-role-actor', actorGroup: { name: 'devs', groupId: GROUP_IDS.devs } }] },
    };
  }
  routes['GET /rest/api/3/issuesecurityschemes/level/member'] = (_c, url) =>
    o.securityStatus
      ? { status: o.securityStatus }
      : page((o.securityMembers ?? []).map((holder, i) => ({ id: String(i), issueSecurityLevelId: url.searchParams.get('levelId'), issueSecuritySchemeId: '1', holder })), url);
  Object.assign(routes, o.overrides);
  return Object.assign(mockApi(routes), { state });
}
