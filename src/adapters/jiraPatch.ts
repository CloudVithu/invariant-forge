import { canonicalJson, holderKey } from '../engine/ast';
import { stranded as strandedProjects } from '../engine/cegarRepair';
import type { CandidateKnob } from '../engine/knobs';
import { verifyGovernanceModel } from '../engine/modelChecker';
import { applyMutations, nodeAt, type Mutation } from '../engine/mutations';
import type { GovernanceModel, PostFunctionAction } from '../types/governance';
import { verifyCallerPermissions } from './jiraCaller';
import { compileWorkflow, type RawConditionGroup, type RawOrigin, type RawRule, type RawTransition, type RawWorkflow, type RawWorkflowStatus } from './jiraCompiler';
import { emitWorkflow, emptyResolved, type WorkflowStatusUpdate } from './jiraEmitter';
import { scanLiveJiraGovernance, type LiveScanResult, type LiveSource } from './jiraScan';
import { asUserApi, jira, route, type ProductApi } from './productApi';

/**
 * Turns a verified repair into inspectable Jira and Confluence REST calls, and applies the workflow part.
 * Permission scheme, security level, group and page changes are only previewed: each reaches beyond the
 * analyzed workflow, so an administrator performs them.
 */

export type PatchChannel = 'workflow' | 'permission-scheme' | 'security-scheme' | 'confluence' | 'group';

export interface PatchOperation {
  knobId: string;
  label: string;
  channel: PatchChannel;
  method: 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
  automatable: boolean;
  status: 'preview' | 'applied' | 'failed' | 'manual';
  note: string;
}

export interface WorkflowDiff {
  transitions: Array<{ id: string; name: string; before: unknown; after: unknown }>;
  statuses: Array<{ name: string; before: unknown; after: unknown }>;
}

export interface UpdateRequestBody {
  statuses: WorkflowStatusUpdate[];
  workflows: Array<{
    id: string;
    version: unknown;
    description?: string;
    statuses: RawWorkflowStatus[];
    transitions: RawTransition[];
    startPointLayout?: unknown;
    loopedTransitionContainerLayout?: unknown;
  }>;
}

export interface PatchResult {
  operations: PatchOperation[];
  workflowDiff: WorkflowDiff;
  updateRequestBody: UpdateRequestBody | null;
  appliedLive: boolean;
  /** Why nothing was applied, or what still needs attention afterwards. Null when all is well. */
  reason: string | null;
  /** The configuration read back from Jira after a successful update. */
  rescanned?: LiveScanResult;
}

export interface PatchOptions {
  api?: ProductApi;
  source?: LiveSource;
}

export function channelOf(m: Mutation): PatchChannel {
  switch (m.kind) {
    case 'removeSchemeHolder':
    case 'grantSchemeHolder':
      return m.scheme === 'CONFIDENTIAL' ? 'security-scheme' : 'permission-scheme';
    case 'restrictConfluencePage':
      return 'confluence';
    case 'removeGroupMembership':
      return 'group';
    default:
      return 'workflow';
  }
}

// ---------------------------------------------------------------------------------------------------
// Surgical editing of the raw workflow
// ---------------------------------------------------------------------------------------------------

interface EditContext {
  groupIds: Record<string, string>;
  resolutionId: string | null;
}

const UPDATE_TRANSITION_FIELDS = [
  'id', 'type', 'name', 'description', 'toStatusReference', 'links', 'conditions', 'validators', 'actions', 'triggers', 'properties', 'transitionScreen', 'customIssueEventId',
];
const CRITERIA = ['accountIds', 'groupIds', 'roleIds', 'permissionKeys', 'allowUserCustomFields', 'groupCustomFields'];
const TRANSITION_GROUP_PROPERTY = /^jira\.permission\.transition\.(group|groupid)(\..+)?$/;

const restrictToGroup = (id: string): RawRule => ({ ruleKey: 'system:restrict-issue-transition', parameters: { groupIds: id } });
const isResolutionUpdate = (r: RawRule) => r.ruleKey === 'system:update-field' && r.parameters?.field === 'resolution';
const hasValue = (r: RawRule) => (r.parameters?.value ?? '').trim() !== '';

function matchesAction(rule: RawRule, action: PostFunctionAction): boolean {
  if (action === 'system:set-resolution') return isResolutionUpdate(rule) && hasValue(rule);
  if (action === 'system:clear-resolution') return isResolutionUpdate(rule) && !hasValue(rule);
  const security = rule.ruleKey === 'system:update-field' && ['security', 'securitylevel'].includes(rule.parameters?.field ?? '');
  if (action === 'system:clear-security-level') return security && !hasValue(rule);
  if (action === 'system:set-security-level') return security && hasValue(rule);
  const type = rule.ruleKey === 'system:change-assignee' ? rule.parameters?.type : undefined;
  return type === (action === 'system:assign-to-current-user' ? 'to-current-user' : 'to-unassigned');
}

/** Applies workflow mutations to a copy of the raw workflow, or says which ones cannot be expressed. */
export function editRawWorkflow(source: LiveSource, mutations: Mutation[], context: EditContext): { workflow: RawWorkflow; failures: string[] } {
  const workflow: RawWorkflow = JSON.parse(JSON.stringify(source.raw.workflow));
  const lookup = {
    groupNameById: new Map(Object.entries(context.groupIds).map(([name, id]) => [id, name])),
    roleNameById: new Map(Object.entries(source.roleIds).map(([name, id]) => [id, name])),
  };
  const compiled = compileWorkflow(workflow, source.raw.statuses, lookup);
  const failures: string[] = [];
  const rawTransition = (id: string) => workflow.transitions.find((t) => String(t.id) === id);
  const rawStatus = (statusId: string) => workflow.statuses.find((s) => compiled.statusIdByReference.get(s.statusReference) === statusId);

  // Every address is resolved against the untouched tree before the first edit.
  const originOf = (m: Extract<Mutation, { site: unknown }>): RawOrigin | undefined => {
    const t = compiled.transitions.find((x) => x.id === m.site.transitionId);
    try {
      return t ? compiled.origins.get(nodeAt(t, m.site)) : undefined;
    } catch {
      return undefined;
    }
  };
  const removals: RawOrigin[] = [];
  const operations: Array<{ origin: RawOrigin; operation: 'ALL' | 'ANY' }> = [];
  for (const m of mutations) {
    if (m.kind !== 'removeConditionBranch' && m.kind !== 'tightenAnyToAll' && m.kind !== 'relaxAllToAny') continue;
    const origin = originOf(m);
    if (!origin) failures.push(`${m.kind} on transition ${m.site.transitionId}: the condition cannot be located in the workflow`);
    else if (m.kind === 'removeConditionBranch') removals.push(origin);
    else operations.push({ origin, operation: m.kind === 'tightenAnyToAll' ? 'ALL' : 'ANY' });
  }

  const emptied = new Set<RawConditionGroup>();
  const drop = <T,>(list: T[] | undefined, item: T) => {
    const at = list?.indexOf(item) ?? -1;
    if (at >= 0) list!.splice(at, 1);
  };
  const noteIfEmpty = (g: RawConditionGroup) => {
    if (!g.conditions?.length && !g.conditionGroups?.length) emptied.add(g);
  };
  for (const origin of removals) {
    if (origin.kind === 'group') {
      if (!origin.parent) failures.push('the whole condition tree would be removed');
      else {
        drop(origin.parent.conditionGroups, origin.raw);
        noteIfEmpty(origin.parent);
      }
      continue;
    }
    if (origin.kind === 'criterion') {
      const left = (origin.raw.parameters![origin.parameter] ?? '').split(',').map((v) => v.trim()).filter((v) => v && v !== origin.value);
      if (left.length) origin.raw.parameters![origin.parameter] = left.join(',');
      else delete origin.raw.parameters![origin.parameter];
      if (CRITERIA.some((c) => origin.raw.parameters![c])) continue;
    }
    drop(origin.parent.conditions, origin.raw);
    noteIfEmpty(origin.parent);
  }

  for (const { origin, operation } of operations) {
    if (origin.kind === 'group') {
      origin.raw.operation = operation;
    } else if (origin.kind === 'rule' && operation === 'ALL' && !origin.raw.parameters?.denyUserCustomFields) {
      // One restrict rule means "any criterion"; requiring all of them takes one rule per criterion.
      const single = CRITERIA.flatMap((c) =>
        (origin.raw.parameters?.[c] ?? '').split(',').filter(Boolean).map((value): RawRule => ({ ruleKey: origin.raw.ruleKey, parameters: { [c]: value.trim() } })),
      );
      drop(origin.parent.conditions, origin.raw);
      (origin.parent.conditionGroups ??= []).push({ operation: 'ALL', conditions: single, conditionGroups: [] });
    } else failures.push(`a condition cannot be changed to ${operation}`);
  }

  // Remove only the wrappers these edits emptied; an empty group left in place would mean "unrestricted".
  const prune = (group: RawConditionGroup): void => {
    for (const child of [...(group.conditionGroups ?? [])]) {
      prune(child);
      if (emptied.has(child)) {
        drop(group.conditionGroups, child);
        noteIfEmpty(group);
      }
    }
  };
  for (const t of workflow.transitions) {
    if (!t.conditions) continue;
    prune(t.conditions);
    if (emptied.has(t.conditions)) failures.push(`the conditions of "${t.name}" would become empty, which lifts the guard`);
  }

  for (const m of mutations) {
    switch (m.kind) {
      case 'addGroupGuard': {
        const t = rawTransition(m.transitionId);
        const id = context.groupIds[m.group];
        if (!t || !id) {
          failures.push(`addGroupGuard: ${!t ? `transition ${m.transitionId}` : `the id of group ${m.group}`} is unknown`);
          break;
        }
        const root = t.conditions;
        if (!root || (!root.conditions?.length && !root.conditionGroups?.length)) t.conditions = { operation: 'ALL', conditions: [restrictToGroup(id)], conditionGroups: [] };
        else if (root.operation === 'ALL') (root.conditions ??= []).push(restrictToGroup(id));
        else t.conditions = { operation: 'ALL', conditions: [restrictToGroup(id)], conditionGroups: [root] };
        break;
      }
      case 'addPostFunction': {
        const t = rawTransition(m.transitionId);
        const resolutionAction = m.action === 'system:set-resolution' || m.action === 'system:clear-resolution';
        if (!t || !resolutionAction || (m.action === 'system:set-resolution' && !context.resolutionId)) {
          failures.push(`addPostFunction ${m.action} on transition ${m.transitionId} cannot be expressed`);
          break;
        }
        const value = m.action === 'system:set-resolution' ? context.resolutionId! : '';
        (t.actions ??= []).push({ ruleKey: 'system:update-field', parameters: { field: 'resolution', value, mode: 'replace' } });
        break;
      }
      case 'removePostFunction': {
        const t = rawTransition(m.transitionId);
        const kept = (t?.actions ?? []).filter((r) => !matchesAction(r, m.action));
        if (!t || kept.length === (t.actions ?? []).length) failures.push(`removePostFunction ${m.action} on transition ${m.transitionId}: no such rule exists`);
        else t.actions = kept;
        break;
      }
      case 'alignStatusOverride':
      case 'removeStatusOverride':
      case 'lockStatusEditing': {
        const s = rawStatus(m.statusId);
        if (!s) {
          failures.push(`status ${m.statusId} is not in the workflow`);
          break;
        }
        const properties = (s.properties ??= {});
        if (m.kind === 'lockStatusEditing') {
          properties['jira.issue.editable'] = 'false';
          break;
        }
        for (const key of Object.keys(properties)) {
          if (m.kind === 'removeStatusOverride' ? key.startsWith('jira.permission.transition.') : TRANSITION_GROUP_PROPERTY.test(key)) delete properties[key];
        }
        if (m.kind === 'alignStatusOverride') {
          m.groups.forEach((g, i) => (properties[m.groups.length === 1 ? 'jira.permission.transition.group' : `jira.permission.transition.group.${i + 1}`] = g));
        }
        break;
      }
    }
  }
  return { workflow, failures };
}

function updateBody(source: LiveSource, workflow: RawWorkflow): UpdateRequestBody {
  const used = new Set(workflow.statuses.map((s) => s.statusReference));
  return {
    statuses: source.raw.statuses
      .filter((s) => used.has(s.statusReference))
      .map((s) => ({
        statusReference: s.statusReference,
        ...(s.id ? { id: s.id } : {}),
        name: s.name,
        statusCategory: s.statusCategory as WorkflowStatusUpdate['statusCategory'],
        ...(s.description ? { description: s.description } : {}),
      })),
    workflows: [
      {
        id: workflow.id,
        version: workflow.version,
        description: workflow.description,
        statuses: workflow.statuses.map((s) => ({
          statusReference: s.statusReference,
          properties: s.properties ?? {},
          ...(s.layout ? { layout: s.layout } : {}),
          ...(s.approvalConfiguration ? { approvalConfiguration: s.approvalConfiguration } : {}),
        })),
        transitions: workflow.transitions.map((t) => Object.fromEntries(UPDATE_TRANSITION_FIELDS.filter((k) => t[k] !== undefined).map((k) => [k, t[k]])) as RawTransition),
        ...(workflow.startPointLayout ? { startPointLayout: workflow.startPointLayout } : {}),
        ...(workflow.loopedTransitionContainerLayout ? { loopedTransitionContainerLayout: workflow.loopedTransitionContainerLayout } : {}),
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------------------------------

function diffWorkflows(
  before: { transitions: RawTransition[]; statuses: RawWorkflowStatus[] },
  after: { transitions: RawTransition[]; statuses: RawWorkflowStatus[] },
  statusName: (reference: string) => string,
): WorkflowDiff {
  const changed = (a: unknown, b: unknown) => canonicalJson(a) !== canonicalJson(b);
  return {
    transitions: before.transitions.flatMap((t) => {
      const next = after.transitions.find((x) => x.id === t.id);
      return next && changed(t, next) ? [{ id: t.id, name: t.name, before: t, after: next }] : [];
    }),
    statuses: before.statuses.flatMap((s) => {
      const next = after.statuses.find((x) => x.statusReference === s.statusReference);
      return next && changed(s, next) ? [{ name: statusName(s.statusReference), before: s, after: next }] : [];
    }),
  };
}

/** The effect of some workflow mutations: from the raw live workflow when there is one, else synthesized. */
function workflowChange(model: GovernanceModel, mutations: Mutation[], source: LiveSource | undefined): { diff: WorkflowDiff; body: UpdateRequestBody } {
  if (source) {
    const { workflow } = editRawWorkflow(source, mutations, { groupIds: source.groupIds, resolutionId: existingResolution(source) ?? '{resolutionId}' });
    const names = new Map(source.raw.statuses.map((s) => [s.statusReference, s.name]));
    return { diff: diffWorkflows(source.raw.workflow, workflow, (r) => names.get(r) ?? r), body: updateBody(source, workflow) };
  }
  const placeholders = emptyResolved();
  const before = emitWorkflow(model, placeholders).payload;
  const after = emitWorkflow(applyMutations(model, mutations), placeholders).payload;
  const names = new Map(before.statuses.map((s) => [s.statusReference, s.name]));
  return {
    diff: diffWorkflows(before.workflows[0], after.workflows[0], (r) => names.get(r) ?? r),
    body: {
      statuses: after.statuses,
      workflows: [{ id: '{workflowId}', version: '{version}', statuses: after.workflows[0].statuses, transitions: after.workflows[0].transitions }],
    },
  };
}

const existingResolution = (source: LiveSource): string | null =>
  source.raw.workflow.transitions.flatMap((t) => t.actions ?? []).find((r) => isResolutionUpdate(r) && hasValue(r))?.parameters!.value ?? null;

function previewOperation(model: GovernanceModel, knob: CandidateKnob, source: LiveSource | undefined): PatchOperation {
  const m = knob.mutation;
  const channel = channelOf(m);
  const base = { knobId: knob.id, label: knob.label, channel, status: 'preview' as const, automatable: channel === 'workflow' };
  const schemeId = source?.permissionSchemeId ?? '{schemeId}';
  switch (m.kind) {
    case 'removeSchemeHolder': {
      if (m.scheme === 'CONFIDENTIAL') {
        return {
          ...base,
          method: 'DELETE',
          path: route`/rest/api/3/issuesecurityschemes/{schemeId}/level/{levelId}/member/{memberId}`.value,
          body: { level: 'confidential', holder: m.holder },
          note: 'Manual: removes a member from the issue security level, which may be shared by other projects.',
        };
      }
      const grant = source?.grants.find((g) => g.scheme === m.scheme && g.holderKey === holderKey(m.holder));
      return {
        ...base,
        method: 'DELETE',
        path: grant ? route`/rest/api/3/permissionscheme/${schemeId}/permission/${grant.permissionId}`.value : route`/rest/api/3/permissionscheme/{schemeId}/permission/{permissionId}`.value,
        note: 'Manual: a permission scheme is often shared, so check which projects use it before deleting the grant.',
      };
    }
    case 'grantSchemeHolder':
      return {
        ...base,
        method: m.scheme === 'CONFIDENTIAL' ? 'PUT' : 'POST',
        path:
          m.scheme === 'CONFIDENTIAL'
            ? route`/rest/api/3/issuesecurityschemes/{schemeId}/level/{levelId}/member`.value
            : source
              ? route`/rest/api/3/permissionscheme/${schemeId}/permission`.value
              : route`/rest/api/3/permissionscheme/{schemeId}/permission`.value,
        body: m.scheme === 'CONFIDENTIAL' ? { members: [{ type: m.holder.type, parameter: m.holder.parameter }] } : { permission: m.scheme, holder: m.holder },
        note: 'Manual: this grants access, so an administrator should confirm it.',
      };
    case 'restrictConfluencePage':
      return {
        ...base,
        method: 'PUT',
        path: route`/wiki/rest/api/content/${m.pageId}/restriction`.value,
        body: [{ operation: 'read', restrictions: { group: m.groups.map((name) => ({ type: 'group', name })) } }],
        note: 'Manual: also disable anonymous access for the space. This app holds no Confluence write scope.',
      };
    case 'removeGroupMembership':
      return {
        ...base,
        method: 'DELETE',
        path: route`/rest/api/3/group/user?groupname=${m.group}&accountId=${m.accountIds[0]}`.value,
        body: { oneRequestPerAccount: m.accountIds },
        note: 'Manual: group membership affects every Atlassian product that uses the group.',
      };
    default: {
      let diff: WorkflowDiff = { transitions: [], statuses: [] };
      try {
        diff = workflowChange(model, [m], source).diff;
      } catch {
        // A mutation that is only valid together with others has no stand-alone diff.
      }
      return {
        ...base,
        method: 'POST',
        path: route`/rest/api/3/workflows/update`.value,
        body: diff,
        note: 'Part of one atomic workflow update containing every workflow change in this patch.',
      };
    }
  }
}

/** Checks around a live write share one invocation with two scans, so they get little time and refuse when it runs out. */
const PRECHECK_BUDGET_MS = 4_000;

const governanceOf = (m: GovernanceModel) =>
  canonicalJson({ statuses: m.statuses, transitions: m.transitions, permissionGrants: m.permissionGrants, confidentialSecurityHolders: m.confidentialSecurityHolders });

export async function buildJiraPatchPreviewAndApply(
  baseModel: GovernanceModel,
  selectedKnobs: CandidateKnob[],
  applyLive: boolean,
  options: PatchOptions = {},
): Promise<PatchResult> {
  const source = baseModel.framework === 'CUSTOM_LIVE' ? options.source : undefined;
  const workflowKnobs = selectedKnobs.filter((k) => channelOf(k.mutation) === 'workflow');
  const operations = selectedKnobs.map((k) => previewOperation(baseModel, k, source));
  let diff: WorkflowDiff = { transitions: [], statuses: [] };
  let body: UpdateRequestBody | null = null;
  if (workflowKnobs.length) {
    const change = workflowChange(baseModel, workflowKnobs.map((k) => k.mutation), source);
    diff = change.diff;
    body = change.body;
  }
  const result: PatchResult = { operations, workflowDiff: diff, updateRequestBody: body, appliedLive: false, reason: null };
  if (!applyLive) return result;

  const refuse = (reason: string): PatchResult => ({ ...result, reason });
  if (!source) return refuse('Only settings read by a live scan can be changed in Jira. An example fix can only be tested on a copy.');
  const api = options.api ?? asUserApi();
  try {
    if (!(await verifyCallerPermissions(api)).isJiraAdmin) return refuse('Applying a workflow change needs the Administer Jira permission.');
    if (workflowKnobs.length === 0) return refuse('Nothing in this patch can be applied automatically; follow the manual operations.');
    const rescan = () => scanLiveJiraGovernance({ projectKeys: source.projectKeys, confluencePageIds: source.confluencePageIds, scannedBy: source.scannedBy }, api);
    const fresh = await rescan();
    if (fresh.source.workflowId !== source.workflowId || governanceOf(fresh.model) !== governanceOf(baseModel)) {
      return refuse('The live configuration changed since it was scanned. Scan again and re-run the repair.');
    }
    if (!fresh.source.projectListComplete || fresh.source.sharedWorkflowProjectKeys.length) {
      const others = fresh.source.sharedWorkflowProjectKeys.join(', ') || 'projects that could not all be checked';
      return refuse(`The workflow is also used by ${others}, which this check does not cover. Include every project that uses it.`);
    }
    if (fresh.model.inputGaps?.some((g) => g.blocksProof)) return refuse('The new scan could not read parts that could hide a problem, so nothing was applied.');

    // The whole patch was proven; applying only its workflow part must not be worse than doing nothing.
    const mutations = workflowKnobs.map((k) => k.mutation);
    const partial = applyMutations(fresh.model, mutations);
    const deadline = performance.now() + PRECHECK_BUDGET_MS;
    const before = verifyGovernanceModel(fresh.model, { deadline });
    const after = verifyGovernanceModel(partial, { deadline });
    if (!before.complete || !after.complete) return refuse('The configuration is too large to check in the time Jira allows, so nothing was applied.');
    const present = new Set(before.violations.map((v) => v.key));
    const introduced = after.violations.filter((v) => !present.has(v.key));
    const already = new Set(strandedProjects(fresh.model, before));
    const stranded = strandedProjects(partial, after).filter((key) => !already.has(key));
    if (introduced.length || stranded.length) {
      return refuse(`Applying only the workflow changes would create a new violation or strand a project (${[...introduced.map((v) => v.key), ...stranded].join(', ')}). Apply the manual operations first.`);
    }

    const groupIds = { ...fresh.source.groupIds };
    let resolutionId = existingResolution(fresh.source);
    if (!resolutionId && mutations.some((m) => m.kind === 'addPostFunction' && m.action === 'system:set-resolution')) {
      const reply = await jira(api, route`/rest/api/3/resolution/search`);
      const values: any[] = reply.ok ? (reply.data.values ?? []) : [];
      resolutionId = (values.find((r) => r.name === 'Done') ?? values[0])?.id ?? null;
    }
    const edited = editRawWorkflow(fresh.source, mutations, { groupIds, resolutionId });
    if (edited.failures.length) return refuse(`Not applied, because some changes cannot be expressed in this workflow: ${edited.failures.join('; ')}.`);

    const request = updateBody(fresh.source, edited.workflow);
    const reply = await jira(api, route`/rest/api/3/workflows/update`, { method: 'POST', body: JSON.stringify(request) });
    const mark = (status: 'applied' | 'failed') =>
      operations.map((o): PatchOperation => (o.channel === 'workflow' ? { ...o, status } : { ...o, status: 'manual' }));
    if (!reply.ok) return { ...refuse(`Jira rejected the update (${reply.status}): ${reply.error || 'no detail'}`), operations: mark('failed'), updateRequestBody: request };

    const applied: PatchResult = { ...result, operations: mark('applied'), updateRequestBody: request, appliedLive: true };
    try {
      applied.rescanned = await rescan();
      const expected = new Set(after.violations.map((v) => v.key));
      const unexpected = verifyGovernanceModel(applied.rescanned.model, { deadline: performance.now() + PRECHECK_BUDGET_MS }).violations.filter((v) => !expected.has(v.key));
      if (unexpected.length) applied.reason = `Jira now holds findings the preview did not predict: ${unexpected.map((v) => v.key).join(', ')}.`;
    } catch (error) {
      applied.reason = `The update was accepted, but reading it back failed: ${error instanceof Error ? error.message : String(error)}. Scan again.`;
    }
    return applied;
  } catch (error) {
    return refuse(`Not applied: ${error instanceof Error ? error.message : String(error)}`);
  }
}
