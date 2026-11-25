import { loadBlueprint, type BlueprintId } from '../blueprints';
import { allRules, parameterList } from '../engine/ast';
import { NOBODY_GROUP } from './jiraCompiler';
import { fetchGroupsByName } from './jiraDirectory';
import { emitWorkflow, emptyResolved, type Resolved, type WorkflowCreatePayload } from './jiraEmitter';
import { verifyCallerPermissions } from './jiraCaller';
import { asUserApi, jira, route, type ProductApi } from './productApi';

export interface SeedResult {
  ok: true;
  mode: 'LIVE_JIRA_WORKFLOW' | 'DIGITAL_TWIN_SANDBOX';
  appliedLive: boolean;
  reason?: string;
  workflowId?: string;
  missingPrerequisites?: string[];
  requestPayload: WorkflowCreatePayload;
}

/** Looks up the site objects a blueprint refers to. Anything not found stays unresolved. */
export async function resolveSiteNames(groupNames: string[], api: ProductApi): Promise<Resolved> {
  const resolved = emptyResolved();
  for (const g of await fetchGroupsByName(api, groupNames)) resolved.groupIdByName.set(g.name, g.groupId);
  const roles = await jira(api, route`/rest/api/3/role`);
  if (roles.ok) for (const r of roles.data) resolved.roleIdByName.set(r.name, String(r.id));
  const fields = await jira(api, route`/rest/api/3/field`);
  if (fields.ok) {
    resolved.approverFieldId =
      fields.data.find((f: any) => f.custom && /approver/i.test(f.name) && String(f.schema?.custom ?? '').endsWith(':userpicker'))?.id ?? null;
  }
  const resolutions = await jira(api, route`/rest/api/3/resolution/search`);
  if (resolutions.ok) {
    const values: any[] = resolutions.data.values ?? [];
    resolved.resolutionId = (values.find((r) => r.name === 'Done') ?? values[0])?.id ?? null;
  }
  return resolved;
}

/**
 * Creates a blueprint as a real, unassigned global workflow. A workflow missing any of the blueprint's
 * guards would be weaker than the model it illustrates, so it is only created when every one can be
 * expressed; otherwise the exact payload is returned for inspection.
 */
export async function seedDemoWorkflowToJira(blueprintId: BlueprintId, api: ProductApi = asUserApi()): Promise<SeedResult> {
  const model = loadBlueprint(blueprintId);
  const prefix = `[INV-${blueprintId.toUpperCase()}] `;
  const sandbox = (reason: string, payload: WorkflowCreatePayload, missing?: string[]): SeedResult => ({
    ok: true,
    mode: 'DIGITAL_TWIN_SANDBOX',
    appliedLive: false,
    reason,
    ...(missing?.length ? { missingPrerequisites: missing } : {}),
    requestPayload: payload,
  });
  try {
    const groups = new Set<string>();
    for (const r of allRules(model)) if (r.ruleKey === 'system:user-in-group') parameterList(r, 'groupName').forEach((g) => g !== NOBODY_GROUP && groups.add(g));
    model.statuses.forEach((s) => s.transitionAllowedGroupsOverride?.forEach((g) => groups.add(g)));
    const resolved = await resolveSiteNames([...groups].sort(), api);
    const { payload, missing } = emitWorkflow(model, resolved, prefix);

    let isAdmin = false;
    try {
      isAdmin = (await verifyCallerPermissions(api)).isJiraAdmin;
    } catch (error) {
      return sandbox(`Your Jira permissions could not be verified: ${error instanceof Error ? error.message : String(error)}`, payload, missing);
    }
    if (!isAdmin) return sandbox('Creating a workflow needs the Administer Jira permission.', payload, missing);
    if (missing.length) return sandbox(`Create these on the site first, then retry: ${missing.join('; ')}.`, payload, missing);

    const reply = await jira(api, route`/rest/api/3/workflows/create`, { method: 'POST', body: JSON.stringify(payload) });
    if (!reply.ok) return sandbox(`Jira rejected the workflow (${reply.status}): ${reply.error || 'no detail'}`, payload);
    return { ok: true, mode: 'LIVE_JIRA_WORKFLOW', appliedLive: true, workflowId: reply.data.workflows?.[0]?.id, requestPayload: payload };
  } catch (error) {
    return sandbox(`Seeding could not run: ${error instanceof Error ? error.message : String(error)}`, emitWorkflow(model, emptyResolved(), prefix).payload);
  }
}
