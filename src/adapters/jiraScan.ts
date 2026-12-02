import { holderKey, forEachRule, parameterList, relevantFields } from '../engine/ast';
import { isPathAuthorized } from '../engine/knobs';
import type {
  ConditionRule,
  GovernanceModel,
  InputGap,
  PermissionHolderSpec,
  PermissionKey,
  PrincipalUser,
  ProjectContextSpec,
  RequiredAuthorizedPath,
} from '../types/governance';
import { STAND_IN_ACCOUNT_ID } from '../types/governance';
import { scanConfluencePagesExposure } from './confluenceAdapter';
import {
  NOBODY_GROUP,
  PROJECT_LEAD_ROLE,
  compileWorkflow,
  mapHolder,
  markUnread,
  type CompiledWorkflow,
  type NameLookup,
  type RawHolder,
  type RawStatusDetail,
  type RawWorkflow,
} from './jiraCompiler';
import { fetchGroupsById, fetchGroupMembers, listGroups, type GroupMember } from './jiraDirectory';
import { DEFAULT_CONTRACTOR_PATTERN, isAdminGroup, isExternalPerson, matchesOnlyGuest } from './people';
import { asUserApi, jira, mapLimit, required, route, type ProductApi } from './productApi';

export interface ScanOptions {
  projectKeys?: string[];
  /** Confluence pages attached to the confidential flow, whose viewers should be verified. */
  confluencePageIds?: string[];
  /** Group names that mark their members as external; matched case-insensitively. */
  contractorGroupPattern?: RegExp;
  /** The account running the scan. It is listed even when nothing the scan reads would bring it in. */
  scannedBy?: string;
}

export interface LiveGrant {
  scheme: PermissionKey;
  holderKey: string;
  permissionId: string;
}

/** What a later patch needs to address the live configuration. Plain JSON. */
export interface LiveSource {
  projectKeys: string[];
  workflowId: string;
  workflowName: string;
  permissionSchemeId: string;
  /** Projects on the same workflow that this model does not cover. */
  sharedWorkflowProjectKeys: string[];
  /** False when some project's workflow could not be determined. */
  projectListComplete: boolean;
  confluencePageIds: string[];
  /** Kept so that a later rescan lists the same person, and an unchanged site compares equal. */
  scannedBy?: string;
  grants: LiveGrant[];
  groupIds: Record<string, string>;
  roleIds: Record<string, string>;
  raw: { workflow: RawWorkflow; statuses: RawStatusDetail[] };
}

export interface LiveScanResult {
  model: GovernanceModel;
  warnings: string[];
  excludedProjects: Array<{ projectKey: string; reason: string }>;
  classifications: Array<{ transitionId: string; name: string; transitionClass: string }>;
  source: LiveSource;
}

const MAX_PROJECTS = 25;
const MAX_GROUPS = 60;
const MAX_USERS = 2000;
const MAX_ADMIN_GROUPS = 10;
const MAX_ACCOUNT_LOOKUPS = 100;
export const SYNTHETIC_USER_ID = STAND_IN_ACCOUNT_ID;
const MODELED: PermissionKey[] = ['BROWSE_PROJECTS', 'EDIT_ISSUES', 'TRANSITION_ISSUES', 'ASSIGN_ISSUES'];

const asksToCreate = (r: ConditionRule) => r.ruleKey === 'system:check-permission-validator' && r.parameters.permissionKey === 'CREATE_ISSUES';

interface ProjectRow {
  id: string;
  key: string;
  name: string;
  style?: string;
  simplified?: boolean;
  lead?: { accountId?: string };
}

interface ProjectConfig {
  project: ProjectRow;
  workflowId: string;
  workflowName: string;
  otherWorkflows: string[];
  permissionSchemeId: string;
  /** Null when issue security could not be read. */
  levels: Array<{ id: string; name: string; isDefault?: boolean }> | null;
  levelStatus: number;
}

async function listProjects(api: ProductApi, requested: string[]): Promise<{ rows: ProjectRow[]; complete: boolean }> {
  const first = required(await jira(api, route`/rest/api/3/project/search?maxResults=25&expand=lead`), 'the project list');
  const rows: ProjectRow[] = first.values ?? [];
  const missing = requested.filter((key) => !rows.some((p) => p.key === key));
  if (missing.length) {
    const query = new URLSearchParams([...missing.map((k) => ['keys', k]), ['maxResults', String(MAX_PROJECTS)], ['expand', 'lead']]);
    const more = required(await jira(api, route`/rest/api/3/project/search?${query}`), 'the requested projects');
    for (const p of more.values ?? []) if (!rows.some((x) => x.key === p.key)) rows.push(p);
  }
  return { rows, complete: first.isLast !== false };
}

async function workflowIds(api: ProductApi): Promise<Map<string, string>> {
  const byName = new Map<string, string>();
  for (let startAt = 0, pages = 0; pages < 10; pages++) {
    const data = required(await jira(api, route`/rest/api/3/workflows/search?startAt=${String(startAt)}&maxResults=50`), 'the workflow list');
    const values: Array<{ id: string; name: string }> = data.values ?? [];
    for (const w of values) byName.set(w.name, w.id);
    startAt += values.length;
    if (data.isLast !== false || values.length === 0) break;
  }
  return byName;
}

async function projectWorkflow(api: ProductApi, project: ProjectRow, byName: Map<string, string>) {
  if (project.style === 'next-gen' || project.simplified === true) {
    // Team-managed projects have no workflow scheme API; ask by project and issue type instead.
    const detail = required(await jira(api, route`/rest/api/3/project/${project.key}`), `project ${project.key}`);
    const issueType = (detail.issueTypes ?? []).find((t: any) => !t.subtask);
    if (!issueType) throw new Error('it has no issue types');
    const read = required(
      await jira(api, route`/rest/api/3/workflows`, {
        method: 'POST',
        body: JSON.stringify({ projectAndIssueTypes: [{ projectId: project.id, issueTypeId: issueType.id }] }),
      }),
      `the workflow of ${project.key}`,
    );
    const workflow = read.workflows?.[0];
    if (!workflow) throw new Error('no workflow was returned');
    const others = (detail.issueTypes ?? []).filter((t: any) => !t.subtask).length > 1 ? ['workflows of other issue types'] : [];
    return { workflowId: workflow.id as string, workflowName: workflow.name as string, otherWorkflows: others };
  }
  const data = required(await jira(api, route`/rest/api/3/workflowscheme/project?projectId=${project.id}`), `the workflow scheme of ${project.key}`);
  const scheme = data.values?.[0]?.workflowScheme;
  const workflowName: string = scheme?.defaultWorkflow ?? 'jira';
  const workflowId = byName.get(workflowName);
  if (!workflowId) throw new Error(`workflow "${workflowName}" was not found in the workflow search`);
  const otherWorkflows = [...new Set(Object.values((scheme?.issueTypeMappings ?? {}) as Record<string, string>))].filter((n) => n !== workflowName);
  return { workflowId, workflowName, otherWorkflows };
}

async function projectConfig(api: ProductApi, project: ProjectRow, byName: Map<string, string>): Promise<ProjectConfig> {
  const workflow = await projectWorkflow(api, project, byName);
  const scheme = required(await jira(api, route`/rest/api/3/project/${project.key}/permissionscheme`), `the permission scheme of ${project.key}`);
  const security = await jira(api, route`/rest/api/3/project/${project.key}/securitylevel`);
  return {
    project,
    ...workflow,
    permissionSchemeId: String(scheme.id),
    levels: security.ok ? (security.data.levels ?? []) : null,
    levelStatus: security.status,
  };
}

const configSignature = (c: ProjectConfig) =>
  [c.workflowId, c.permissionSchemeId, c.levels === null ? 'unreadable' : c.levels.map((l) => l.id).sort().join(',')].join('|');

const referencedRules = (compiled: CompiledWorkflow): ConditionRule[] => {
  const rules: ConditionRule[] = [];
  for (const t of compiled.transitions) for (const node of [t.conditions, ...(t.validators ?? [])]) forEachRule(node, (r) => rules.push(r));
  return rules;
};

function rawGroupIds(workflow: RawWorkflow): string[] {
  const ids = new Set<string>();
  const walk = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    for (const [key, v] of Object.entries(value)) {
      if (key === 'groupIds' && typeof v === 'string') v.split(',').forEach((id) => id.trim() && ids.add(id.trim()));
      else if (key.startsWith('jira.permission.transition.groupid') && typeof v === 'string') ids.add(v);
      else walk(v);
    }
  };
  walk(workflow);
  return [...ids];
}

/** Required paths are what each team can do today; contractor approval and deployment are never required. */
/** The default pattern is a plain list of words, so it can be read out as one. Any other is shown as written. */
function namesMatching(pattern: RegExp): string {
  if (pattern !== DEFAULT_CONTRACTOR_PATTERN) return `matching /${pattern.source}/`;
  const words = pattern.source.split('|').map((w) => `"${w}"`);
  return `containing ${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;
}

function deriveRequiredPaths(model: GovernanceModel, projectKey: string, contractor: RegExp): RequiredAuthorizedPath[] {
  const found = new Map<string, RequiredAuthorizedPath>();
  const consider = (archetypeGroup: string, fromStatusId: string, toStatusId: string, weight: number) => {
    const key = `${archetypeGroup}|${fromStatusId}|${toStatusId}`;
    const path = { archetypeGroup, fromStatusId, toStatusId, weight };
    if (!found.has(key) && isPathAuthorized(model, projectKey, path)) found.set(key, path);
  };
  for (const t of model.transitions) {
    if (t.type !== 'directed') continue;
    const groups = new Set<string>();
    for (const node of [t.conditions, ...(t.validators ?? [])]) {
      forEachRule(node, (r) => {
        if (r.ruleKey === 'system:user-in-group') parameterList(r, 'groupName').forEach((g) => groups.add(g));
      });
    }
    const privileged = t.transitionClass === 'approve' || t.transitionClass === 'deploy';
    for (const g of groups) {
      if (g === NOBODY_GROUP || (privileged && contractor.test(g))) continue;
      for (const from of t.fromStatusIds) consider(g, from, t.toStatusId, privileged ? 9 : t.transitionClass === 'submit' ? 8 : 4);
    }
  }
  for (const holder of model.permissionGrants.EDIT_ISSUES) {
    if (holder.type !== 'group' || contractor.test(holder.parameter!)) continue;
    for (const s of model.statuses) if (s.editable) consider(holder.parameter!, s.id, s.id, 6);
  }
  return [...found.values()];
}

/** The account's type and name, or null when Jira does not clearly say what it is. */
async function readAccount(api: ProductApi, accountId: string): Promise<{ accountType: 'atlassian' | 'app' | 'customer'; displayName: string | null } | null> {
  try {
    const reply = await jira(api, route`/rest/api/3/user?accountId=${accountId}`);
    const data = reply.ok ? reply.data : null;
    if (data?.accountId !== accountId || !['atlassian', 'app', 'customer'].includes(data.accountType)) return null;
    return { accountType: data.accountType, displayName: typeof data.displayName === 'string' && data.displayName ? data.displayName : null };
  } catch {
    return null;
  }
}

export async function scanLiveJiraGovernance(options: ScanOptions = {}, api: ProductApi = asUserApi()): Promise<LiveScanResult> {
  const requested = [...new Set(options.projectKeys ?? [])];
  const contractorPattern = options.contractorGroupPattern ?? DEFAULT_CONTRACTOR_PATTERN;
  const warnings: string[] = [];
  const gaps: InputGap[] = [];
  const gap = (code: string, message: string, blocksProof: boolean) => {
    if (!gaps.some((g) => g.code === code && g.message === message)) gaps.push({ code, message, blocksProof });
  };

  // 1. Which projects share one governance configuration.
  const { rows, complete } = await listProjects(api, requested);
  if (rows.length === 0) throw new Error('No project is visible to you.');
  const byName = await workflowIds(api);
  const unreadable = new Map<string, string>();
  const configs = (
    await mapLimit(rows, 4, async (project) => {
      try {
        return await projectConfig(api, project, byName);
      } catch (error) {
        unreadable.set(project.key, error instanceof Error ? error.message : String(error));
        return null;
      }
    })
  ).filter((c): c is ProjectConfig => c !== null);
  const order = requested.length ? requested : rows.map((p) => p.key);
  const primary = order.map((key) => configs.find((c) => c.project.key === key)).find((c) => c !== undefined);
  if (!primary) {
    const why = order.map((key) => `${key}: ${unreadable.get(key) ?? 'no project with this key is visible'}`).slice(0, 5);
    throw new Error(`No project could be scanned. ${why.join('; ')}`);
  }
  const selected = configs.filter((c) => configSignature(c) === configSignature(primary) && order.includes(c.project.key));
  selected.sort((a, b) => order.indexOf(a.project.key) - order.indexOf(b.project.key));
  const keys = selected.map((c) => c.project.key);
  const excludedProjects = order
    .filter((key) => !keys.includes(key))
    .map((projectKey) => ({
      projectKey,
      reason: unreadable.has(projectKey)
        ? `could not be read: ${unreadable.get(projectKey)}`
        : configs.some((c) => c.project.key === projectKey)
          ? `uses a different workflow, permission scheme or security configuration than ${primary.project.key}`
          : 'no project with this key is visible',
    }));
  for (const x of excludedProjects) warnings.push(`Project ${x.projectKey} is not in this model: it ${x.reason}. Scan it separately.`);
  if (!complete) warnings.push(`Only the first ${MAX_PROJECTS} projects were listed.`);
  for (const c of selected) {
    if (c.otherWorkflows.length) {
      gap('OTHER_ISSUE_TYPE_WORKFLOWS', `Project ${c.project.key}: only the default workflow was analyzed, not ${c.otherWorkflows.join(', ')}.`, false);
    }
  }

  // 2. The workflow itself.
  const read = required(
    await jira(api, route`/rest/api/3/workflows`, { method: 'POST', body: JSON.stringify({ workflowIds: [primary.workflowId] }) }),
    `workflow "${primary.workflowName}"`,
  );
  const workflow: RawWorkflow | undefined = read.workflows?.find((w: RawWorkflow) => w.id === primary.workflowId) ?? read.workflows?.[0];
  if (!workflow) throw new Error(`Jira returned no workflow for "${primary.workflowName}".`);
  const statusDetails: RawStatusDetail[] = read.statuses ?? [];

  // 3. Names behind ids.
  const roleNameById = new Map<string, string>();
  const globalRoles = await jira(api, route`/rest/api/3/role`);
  if (globalRoles.ok) for (const r of globalRoles.data) roleNameById.set(String(r.id), r.name);
  const projectRoleIds = new Map<string, Map<string, string>>();
  await mapLimit(keys, 4, async (key) => {
    const reply = await jira(api, route`/rest/api/3/project/${key}/role`);
    const ids = new Map<string, string>();
    if (reply.ok) {
      for (const [name, url] of Object.entries(reply.data as Record<string, string>)) {
        const id = url.split('/').pop()!;
        ids.set(name, id);
        if (!roleNameById.has(id)) roleNameById.set(id, name);
      }
    } else gap('ROLE_ACTORS_UNREADABLE', `Project roles of ${key} could not be read (${reply.status}).`, true);
    projectRoleIds.set(key, ids);
  });

  const catalog = await listGroups(api);
  const groupIdByName = new Map(catalog.groups.map((g) => [g.name, g.groupId]));
  const groupNameById = new Map(catalog.groups.map((g) => [g.groupId, g.name]));
  if (!catalog.complete) gap('GROUP_CATALOG_INCOMPLETE', 'The site group list could not be read completely, so external-contractor groups may be missed.', true);
  const wanted = rawGroupIds(workflow).filter((id) => !groupNameById.has(id));
  for (const g of await fetchGroupsById(api, wanted)) {
    groupNameById.set(g.groupId, g.name);
    groupIdByName.set(g.name, g.groupId);
  }
  const lookup: NameLookup = { groupNameById, roleNameById };
  const compiled = compileWorkflow(workflow, statusDetails, lookup);
  compiled.gaps.forEach((g) => gaps.push(g));

  // 4. Permission scheme.
  const scheme = required(await jira(api, route`/rest/api/3/permissionscheme/${primary.permissionSchemeId}?expand=all`), 'the permission scheme');
  const permissionGrants: GovernanceModel['permissionGrants'] = { BROWSE_PROJECTS: [], EDIT_ISSUES: [], TRANSITION_ISSUES: [], ASSIGN_ISSUES: [] };
  const rules = referencedRules(compiled);
  // Read only on demand: an unreadable holder of a permission nothing asks about must not block a proof.
  const modeled = [...MODELED];
  if (rules.some(asksToCreate)) {
    permissionGrants.CREATE_ISSUES = [];
    modeled.push('CREATE_ISSUES');
  }
  const grants: LiveGrant[] = [];
  let openToAll = false;
  let needsProjectLead = false;
  const holderFrom = (holder: RawHolder, where: string): PermissionHolderSpec | undefined => {
    const mapped = mapHolder(holder, lookup, where);
    if (mapped.gap) gaps.push(mapped.gap);
    openToAll ||= mapped.openToAll === true;
    needsProjectLead ||= mapped.needsProjectLead === true;
    return mapped.spec;
  };
  const addUnique = (list: PermissionHolderSpec[], spec: PermissionHolderSpec) => {
    if (!list.some((h) => holderKey(h) === holderKey(spec))) list.push(spec);
  };
  for (const grant of scheme.permissions ?? []) {
    if (!modeled.includes(grant.permission)) continue;
    const key = grant.permission as PermissionKey;
    const spec = holderFrom(grant.holder, `Permission ${key}`);
    if (!spec) continue;
    addUnique(permissionGrants[key]!, spec);
    grants.push({ scheme: key, holderKey: holderKey(spec), permissionId: String(grant.id) });
  }

  // 5. Issue security.
  const confidentialSecurityHolders: PermissionHolderSpec[] = [];
  if (primary.levels === null) {
    const message = `Issue security could not be read (${primary.levelStatus}). Jira Free has no issue security; otherwise this needs more permission. Dynamic confidentiality was not evaluated.`;
    warnings.push(message);
    gap('SECURITY_LEVELS_UNREADABLE', message, false);
  } else if (primary.levels.length > 0) {
    const level =
      primary.levels.find((l) => /confiden|restrict|phi|sensitive|secret/i.test(l.name)) ?? primary.levels.find((l) => l.isDefault) ?? primary.levels[0];
    if (primary.levels.length > 1) gap('ONLY_ONE_SECURITY_LEVEL', `Only issue security level "${level.name}" was analyzed.`, false);
    if (!level.isDefault) gap('SECURITY_LEVEL_NOT_DEFAULT', `Level "${level.name}" is not the project default; work items are modeled as secured from creation.`, false);
    const members: RawHolder[] = [];
    let failed = 0;
    for (let startAt = 0, pages = 0; pages < 5; pages++) {
      const reply = await jira(api, route`/rest/api/3/issuesecurityschemes/level/member?levelId=${level.id}&startAt=${String(startAt)}&maxResults=100&expand=all`);
      if (!reply.ok) {
        failed = reply.status || -1;
        break;
      }
      members.push(...(reply.data.values ?? []).map((v: any) => v.holder));
      startAt += reply.data.values?.length ?? 0;
      if (reply.data.isLast !== false || !reply.data.values?.length) break;
    }
    if (failed) {
      const message = `Members of issue security level "${level.name}" could not be read (${failed}); issue security needs Administer Jira on a paid plan.`;
      warnings.push(message);
      gap('SECURITY_MEMBERS_UNREADABLE', message, true);
    } else {
      for (const m of members) {
        const spec = holderFrom(m, `Security level "${level.name}"`);
        if (spec) addUnique(confidentialSecurityHolders, spec);
      }
      if (confidentialSecurityHolders.length === 0) gap('SECURITY_LEVEL_EMPTY', `Level "${level.name}" has no member that can be modeled.`, true);
    }
  }

  // 6. Confluence pages attached to the confidential flow (read before members so reader groups are expanded).
  const secured = confidentialSecurityHolders.length > 0;
  const pageIds = [...new Set(options.confluencePageIds ?? [])];
  const exposure = pageIds.length ? await scanConfluencePagesExposure(pageIds, api) : null;
  if (exposure) {
    warnings.push(...exposure.warnings);
    for (const id of exposure.unreadPageIds) gap('CONFLUENCE_PAGE_UNREAD', `Confluence page ${id} could not be read.`, secured);
    for (const id of exposure.unresolvedPageIds) gap('CONFLUENCE_READERS_UNRESOLVED', `Some readers of Confluence page ${id} could not be resolved.`, secured);
  } else if (secured) {
    gap('CONFLUENCE_NOT_SCANNED', 'No attached Confluence pages were supplied, so page exposure was not evaluated.', false);
  }

  // 7. People.
  const holders = [...Object.values(permissionGrants).flat(), ...confidentialSecurityHolders];
  const groupNames = new Set<string>();
  const roleNames = new Set<string>();
  const explicitAccounts = new Set<string>();
  for (const h of holders) {
    if (h.type === 'group') groupNames.add(h.parameter!);
    if (h.type === 'projectRole' && h.parameter !== PROJECT_LEAD_ROLE) roleNames.add(h.parameter!);
    if (h.type === 'user') explicitAccounts.add(h.parameter!);
  }
  for (const r of rules) {
    if (r.ruleKey === 'system:user-in-group') parameterList(r, 'groupName').forEach((g) => groupNames.add(g));
    if (r.ruleKey === 'system:user-in-project-role') parameterList(r, 'roleKey').forEach((x) => roleNames.add(x));
    if (r.ruleKey === 'system:user-is-account') parameterList(r, 'accountId').forEach((a) => explicitAccounts.add(a));
  }
  compiled.statuses.forEach((s) => s.transitionAllowedGroupsOverride?.forEach((g) => groupNames.add(g)));
  catalog.groups.filter((g) => contractorPattern.test(g.name)).forEach((g) => groupNames.add(g.name));
  groupNames.delete(NOBODY_GROUP);

  const users = new Map<string, PrincipalUser>();
  const customers = new Set<string>();
  /** Accounts something in Jira brings in. The rest are here only as readers of a linked page. */
  const jiraAccounts = new Set<string>();
  /** Accounts a group listing described. Those listings carry the account type, and apps are left out of them. */
  const typedAccounts = new Set<string>();
  const personFor = (accountId: string, displayName = accountId): PrincipalUser => {
    let u = users.get(accountId);
    if (!u) users.set(accountId, (u = { accountId, displayName, groups: [], projectRoles: {} }));
    else if (u.displayName === accountId) u.displayName = displayName;
    return u;
  };
  const addMember = (m: GroupMember) => {
    if (m.accountType === 'customer') customers.add(m.accountId);
    return personFor(m.accountId, m.displayName);
  };

  const roleActorGroups: Array<{ projectKey: string; role: string; group: string }> = [];
  await mapLimit(
    keys.flatMap((key) => [...roleNames].map((role) => ({ key, role }))),
    4,
    async ({ key, role }) => {
      const id = projectRoleIds.get(key)?.get(role);
      if (!id) return;
      const reply = await jira(api, route`/rest/api/3/project/${key}/role/${id}`);
      if (!reply.ok) {
        gap('ROLE_ACTORS_UNREADABLE', `Actors of role ${role} in ${key} could not be read (${reply.status}).`, true);
        return;
      }
      for (const actor of reply.data.actors ?? []) {
        if (actor.actorUser?.accountId) {
          const u = personFor(actor.actorUser.accountId, actor.displayName);
          jiraAccounts.add(u.accountId);
          (u.projectRoles[key] ??= []).push(role);
        } else if (actor.actorGroup) {
          const name = actor.actorGroup.name ?? groupNameById.get(actor.actorGroup.groupId);
          if (name) roleActorGroups.push({ projectKey: key, role, group: name });
          else gap('ROLE_ACTORS_UNREADABLE', `A group actor of role ${role} in ${key} has no readable name.`, true);
        }
      }
    },
  );
  roleActorGroups.forEach((a) => groupNames.add(a.group));
  // Everything gathered so far comes from Jira. A group that only a linked page names says who reads the page.
  const jiraGroupNames = new Set(groupNames);
  exposure?.links.forEach((l) => l.allowedGroups.forEach((g) => groupNames.add(g)));
  groupNames.delete(NOBODY_GROUP);

  const sortedGroups = [...groupNames].sort();
  if (sortedGroups.length > MAX_GROUPS) {
    gap('TOO_MANY_GROUPS', `${sortedGroups.length} groups are referenced; only ${MAX_GROUPS} were expanded.`, true);
  }
  const memberships = await mapLimit(sortedGroups.slice(0, MAX_GROUPS), 4, async (name) => ({ name, ...(await fetchGroupMembers(api, name)) }));
  for (const { name, members, status, truncated } of memberships) {
    if (status) gap('GROUP_MEMBERS_UNREADABLE', `Members of group ${name} could not be read (${status}).`, true);
    if (truncated) gap('GROUP_MEMBERS_TRUNCATED', `Group ${name} has more members than were read.`, true);
    for (const m of members) {
      const u = addMember(m);
      typedAccounts.add(m.accountId);
      if (jiraGroupNames.has(name)) jiraAccounts.add(m.accountId);
      if (!u.groups.includes(name)) u.groups.push(name);
      for (const a of roleActorGroups) {
        if (a.group !== name) continue;
        const held = (u.projectRoles[a.projectKey] ??= []);
        if (!held.includes(a.role)) held.push(a.role);
      }
    }
  }
  explicitAccounts.forEach((a) => {
    personFor(a);
    jiraAccounts.add(a);
  });
  if (needsProjectLead) {
    for (const c of selected) {
      const lead = c.project.lead?.accountId;
      if (!lead) {
        gap('PROJECT_LEAD_UNKNOWN', `The lead of ${c.project.key} could not be read.`, true);
        continue;
      }
      const u = personFor(lead);
      jiraAccounts.add(lead);
      (u.projectRoles[c.project.key] ??= []).push(PROJECT_LEAD_ROLE);
    }
  }

  const confluenceLinks = (exposure?.links ?? []).map((link) => {
    const readers = (exposure!.userReaders[link.pageId] ?? []).map((accountId) => {
      const name = `confluence-reader:${accountId}`;
      const known = users.has(accountId);
      const u = personFor(accountId);
      u.groups.push(name);
      if (!known) gap('UNCLASSIFIED_PAGE_READER', 'An individually granted page reader is in no analyzed group and is treated as not cleared.', false);
      return { name, known, u };
    });
    readers.filter((r) => !r.known).forEach((r) => (r.u.clearedForPhiAndFinancials = false));
    return { ...link, attachedToConfidentialFlow: secured, allowedGroups: [...link.allowedGroups, ...readers.map((r) => r.name)] };
  });

  // After the page readers, so that listing the scanner changes nothing about how a reader was judged.
  if (options.scannedBy) {
    personFor(options.scannedBy);
    jiraAccounts.add(options.scannedBy);
  }
  for (const u of users.values()) if (!jiraAccounts.has(u.accountId)) u.kind = 'page-reader';

  // Roles, grants and rules give an account id and little else. Jira says what kind of account each is.
  const unlisted = [...jiraAccounts].filter((id) => users.has(id) && !typedAccounts.has(id)).sort();
  let unconfirmed = Math.max(0, unlisted.length - MAX_ACCOUNT_LOOKUPS);
  await mapLimit(unlisted.slice(0, MAX_ACCOUNT_LOOKUPS), 4, async (accountId) => {
    const account = await readAccount(api, accountId);
    if (!account) {
      unconfirmed++;
      return;
    }
    const u = users.get(accountId)!;
    if (account.displayName) u.displayName = account.displayName;
    if (account.accountType === 'app') u.kind = 'app';
    if (account.accountType === 'customer') customers.add(accountId);
  });
  if (unconfirmed > 0) {
    warnings.push(
      unconfirmed === 1
        ? "1 account's type could not be confirmed, so it is checked as a person."
        : `${unconfirmed} accounts' type could not be confirmed, so they are checked as people.`,
    );
  }

  // Guest-named groups can hold the very people who run a site. An administrator is not called external
  // on that word alone. Only under the default pattern: a chosen pattern is taken as meant.
  const guestOnly = new Set(
    options.contractorGroupPattern
      ? []
      : [...users.values()]
          .filter((u) => matchesOnlyGuest(u.groups, contractorPattern) && !customers.has(u.accountId))
          .map((u) => u.accountId),
  );
  const guestAdmins = new Set<string>();
  const adminGroupsUsed = new Set<string>();
  if (guestOnly.size > 0) {
    // Read only to judge that word: these groups and their other members do not enter the model.
    const names = catalog.groups
      .map((g) => g.name)
      .filter((name) => isAdminGroup(name, contractorPattern))
      .sort()
      .slice(0, MAX_ADMIN_GROUPS);
    for (const { name, members, status } of await mapLimit(names, 4, async (name) => ({ name, ...(await fetchGroupMembers(api, name)) }))) {
      if (status) warnings.push(`Members of ${name} could not be read (${status}), so a guest-named group still marks its members as external.`);
      for (const m of members) {
        if (!guestOnly.has(m.accountId)) continue;
        guestAdmins.add(m.accountId);
        adminGroupsUsed.add(name);
      }
    }
  }
  if (guestAdmins.size > 0) {
    warnings.push(
      `${guestAdmins.size} account(s) in guest-named groups are also in an administrator group (${[...adminGroupsUsed].sort().join(', ')}), so they are not treated as external or uncleared. Administrator groups are recognised by name: please check this before relying on the external-person and confidentiality checks.`,
    );
  }

  for (const u of users.values()) {
    u.groups.sort();
    const external = isExternalPerson({ groups: u.groups, customer: customers.has(u.accountId), administrator: guestAdmins.has(u.accountId) }, contractorPattern);
    u.isExternalContractor = external;
    u.clearedForPhiAndFinancials ??= !external;
  }
  if (openToAll) {
    users.set(SYNTHETIC_USER_ID, {
      accountId: SYNTHETIC_USER_ID,
      displayName: 'Any other licensed user',
      groups: [],
      projectRoles: {},
      isExternalContractor: false,
      clearedForPhiAndFinancials: false,
    });
    warnings.push('Some access is open to every licensed user. "Any other licensed user" stands for people in none of the groups the app read.');
  }
  if (users.size > MAX_USERS) gap('TOO_MANY_USERS', `More than ${MAX_USERS} users are in scope.`, true);
  warnings.push(
    `Who counts as external, and so not cleared for confidential data, is guessed from group names ${namesMatching(contractorPattern)}, and from portal-only accounts. Please check this before relying on the external-person and confidentiality checks.`,
  );
  warnings.push('What each transition does (submit, approve, deploy and so on) is guessed from its name. Please review the list below.');
  warnings.push('Needed work is taken from what groups can do today: transitions limited to a group, and editing. A fix tries to keep it. Editing, approving and deploying by groups with external-looking names is not counted as needed.');

  const customFields = new Set(
    [...holders.filter((h) => h.type === 'userCustomField').map((h) => h.parameter ?? ''), ...rawUserFields(workflow)].filter(Boolean),
  );
  for (const write of compiled.userFieldWrites) {
    if (!customFields.has(write.fieldId)) continue;
    gaps.push({ code: 'UNMODELED_TRANSITION_ACTION', message: `Transition "${write.transition.name}" may change ${write.fieldId}, a user field that guards read, which is not modeled.`, blocksProof: false });
    markUnread(write.transition, write.ruleKey);
  }
  if (customFields.size > 1) {
    gap('MERGED_APPROVER_FIELDS', `User fields ${[...customFields].join(', ')} are modeled as one approver field, which over-approximates access.`, false);
  }

  // 8. Assemble.
  const draft: GovernanceModel = {
    modelId: `live-${keys.join('-')}`,
    title: `Live Jira: ${primary.workflowName} (${keys.join(', ')})`,
    framework: 'CUSTOM_LIVE',
    users: [...users.values()].slice(0, MAX_USERS).sort((a, b) => (a.accountId < b.accountId ? -1 : 1)),
    permissionGrants,
    confidentialSecurityHolders,
    statuses: compiled.statuses,
    transitions: compiled.transitions,
    projects: selected.map((c): ProjectContextSpec => ({ projectKey: c.project.key, projectName: c.project.name, workflowId: c.workflowId, requiredAuthorizedPaths: [] })),
    confluenceLinks,
  };
  const relevant = relevantFields(draft);
  for (const f of compiled.fieldGaps) if (relevant[f.field]) gaps.push(f.gap);
  if (draft.users.length === 0) throw new Error('No users could be read for the analyzed configuration.');
  // Paths are derived against the draft; the final model is a new object so cached analyses never go stale.
  const projects = draft.projects.map((p) => ({
    ...p,
    requiredAuthorizedPaths: deriveRequiredPaths(draft, p.projectKey, contractorPattern),
  }));
  const model: GovernanceModel = { ...draft, projects, ...(gaps.length ? { inputGaps: gaps } : {}) };

  const usedGroups = new Set(sortedGroups);
  return {
    model,
    warnings,
    excludedProjects,
    classifications: model.transitions.map((t) => ({ transitionId: t.id, name: t.name, transitionClass: t.transitionClass })),
    source: {
      projectKeys: keys,
      workflowId: primary.workflowId,
      workflowName: primary.workflowName,
      permissionSchemeId: primary.permissionSchemeId,
      sharedWorkflowProjectKeys: configs.filter((c) => c.workflowId === primary.workflowId && !keys.includes(c.project.key)).map((c) => c.project.key),
      projectListComplete: complete && unreadable.size === 0,
      confluencePageIds: pageIds,
      ...(options.scannedBy ? { scannedBy: options.scannedBy } : {}),
      grants,
      groupIds: Object.fromEntries([...groupIdByName].filter(([name]) => usedGroups.has(name))),
      roleIds: Object.fromEntries([...roleNameById].filter(([, name]) => roleNames.has(name)).map(([id, name]) => [name, id])),
      raw: { workflow, statuses: statusDetails.filter((d) => compiled.statusIdByReference.has(d.statusReference)) },
    },
  };
}

function rawUserFields(workflow: RawWorkflow): string[] {
  return [...JSON.stringify(workflow).matchAll(/"allowUserCustomFields":"([^"]*)"/g)].flatMap((m) => m[1].split(',').map((s) => s.trim()));
}
