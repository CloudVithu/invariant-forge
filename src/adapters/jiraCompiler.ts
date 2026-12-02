import type {
  ConditionNode,
  ConditionRule,
  InputGap,
  PermissionHolderSpec,
  PostFunctionAction,
  TransitionClass,
  WorkflowStatusSpec,
  WorkflowTransitionSpec,
} from '../types/governance';

/**
 * Pure translation of Jira Cloud Workflows v2 JSON into the governance AST. Shapes and rule keys follow
 * Atlassian's published REST v3 OpenAPI description. Anything that cannot be expressed exactly becomes
 * 'opaque:custom' or an input gap; nothing is ever approximated silently.
 */

export interface RawRule {
  id?: string;
  ruleKey: string;
  parameters?: Record<string, string>;
}

export interface RawConditionGroup {
  operation: 'ALL' | 'ANY';
  conditions?: RawRule[];
  conditionGroups?: RawConditionGroup[];
}

export interface RawTransition {
  id: string;
  type: 'INITIAL' | 'GLOBAL' | 'DIRECTED';
  name: string;
  toStatusReference?: string;
  links?: Array<{ fromStatusReference?: string; fromPort?: number; toPort?: number }>;
  conditions?: RawConditionGroup;
  validators?: RawRule[];
  actions?: RawRule[];
  [extra: string]: unknown;
}

export interface RawWorkflowStatus {
  statusReference: string;
  properties?: Record<string, string>;
  [extra: string]: unknown;
}

export interface RawWorkflow {
  id: string;
  name: string;
  description?: string;
  scope?: { type?: 'GLOBAL' | 'PROJECT' };
  version?: { id?: string; versionNumber?: number };
  statuses: RawWorkflowStatus[];
  transitions: RawTransition[];
  [extra: string]: unknown;
}

export interface RawStatusDetail {
  statusReference: string;
  id?: string;
  name: string;
  statusCategory: string;
  description?: string;
}

export interface NameLookup {
  groupNameById: Map<string, string>;
  roleNameById: Map<string, string>;
}

/** Where an AST condition node came from, so a repair can edit the raw JSON precisely. */
export type RawOrigin =
  | { kind: 'group'; raw: RawConditionGroup; parent: RawConditionGroup | null }
  | { kind: 'rule'; raw: RawRule; parent: RawConditionGroup }
  /** One comma-separated value inside a restrict-issue-transition rule. */
  | { kind: 'criterion'; raw: RawRule; parent: RawConditionGroup; parameter: string; value: string };

export interface UserFieldWrite {
  transition: WorkflowTransitionSpec;
  fieldId: string;
  ruleKey: string;
}

/** Records that a step may change the issue in a way the model lacks, so findings after it are unsure. */
export function markUnread(transition: WorkflowTransitionSpec, ruleKey: string): void {
  const known = transition.unmodeledEffects ?? [];
  if (!known.includes(ruleKey)) transition.unmodeledEffects = [...known, ruleKey];
}

export interface CompiledWorkflow {
  statuses: WorkflowStatusSpec[];
  transitions: WorkflowTransitionSpec[];
  gaps: InputGap[];
  /** Gaps that only matter if the model reads the named field. */
  fieldGaps: Array<{ field: 'assignee'; gap: InputGap }>;
  /** Steps that may change another field. That only matters if it turns out to be a user field guards read. */
  userFieldWrites: UserFieldWrite[];
  origins: Map<ConditionNode, RawOrigin>;
  statusIdByReference: Map<string, string>;
}

export const NOBODY_GROUP = 'nobody (system:restrict-from-all-users)';

const leaf = (ruleKey: ConditionRule['ruleKey'], parameters: Record<string, string> = {}): ConditionRule => ({ kind: 'rule', ruleKey, parameters });
const opaque = (name: string): ConditionRule => leaf('opaque:custom', { name });
const csv = (value: string | undefined) => (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const CATEGORY: Record<string, WorkflowStatusSpec['category']> = { TODO: 'TODO', IN_PROGRESS: 'INDETERMINATE', DONE: 'DONE' };

/** Name-first heuristic. Order matters: refusals and requests mention approval without granting it. */
export function classifyTransition(
  name: string,
  type: WorkflowTransitionSpec['type'],
  fromCategories: WorkflowStatusSpec['category'][],
  toCategory: WorkflowStatusSpec['category'],
): TransitionClass {
  if (type === 'initial') return 'initiate';
  const n = name.toLowerCase();
  if (/reject|decline|disapprov|deny|refuse|return|send back|rework|request changes|cancel|revoke/.test(n)) return 'standard';
  if (/re-?open|revise|reactivate/.test(n)) return 'reopen';
  if (/unhold|lift .*hold|release .*hold|resume|unblock|unpause/.test(n)) return 'unhold';
  if (/\bhold\b|pause|suspend|\bblock\b/.test(n)) return 'hold';
  if (/submit|request (approval|review|sign)|(send|ready) (for|to) (approval|review|sign|qa)|propose/.test(n)) return 'submit';
  if (/approv|sign[ -]?off|\bsign\b|authori[sz]|certif|endorse/.test(n)) return 'approve';
  if (/deploy|release|publish|go[ -]?live|make effective|ship|promote/.test(n)) return 'deploy';
  if (/triage|start|begin|assign|accept|pick up|send to/.test(n)) return 'triage';
  if (toCategory !== 'DONE' && fromCategories.length > 0 && fromCategories.every((c) => c === 'DONE')) return 'reopen';
  return 'standard';
}

interface Context extends NameLookup {
  gaps: InputGap[];
  origins: Map<ConditionNode, RawOrigin>;
}

function criteriaOf(rule: RawRule, ctx: Context): Array<{ node: ConditionRule; parameter: string; value: string }> {
  const p = rule.parameters ?? {};
  const out: Array<{ node: ConditionRule; parameter: string; value: string }> = [];
  const each = (parameter: string, toNode: (value: string) => ConditionRule) => {
    for (const value of csv(p[parameter])) out.push({ node: toNode(value), parameter, value });
  };
  each('accountIds', (v) =>
    v === 'allow-assignee' ? leaf('system:user-is-assignee') : v === 'allow-reporter' ? leaf('system:user-is-reporter') : leaf('system:user-is-account', { accountId: v }),
  );
  each('groupIds', (id) => {
    const groupName = ctx.groupNameById.get(id);
    return groupName === undefined ? opaque('system:restrict-issue-transition:unresolved-group') : leaf('system:user-in-group', { groupName });
  });
  each('roleIds', (id) => {
    const roleKey = ctx.roleNameById.get(id);
    return roleKey === undefined ? opaque('system:restrict-issue-transition:unresolved-role') : leaf('system:user-in-project-role', { roleKey });
  });
  each('permissionKeys', (permissionKey) => leaf('system:check-permission-validator', { permissionKey }));
  each('allowUserCustomFields', () => leaf('system:user-custom-field'));
  each('groupCustomFields', () => opaque('system:restrict-issue-transition:groupCustomFields'));
  return out;
}

function compileCondition(rule: RawRule, parent: RawConditionGroup, ctx: Context): ConditionNode {
  const remember = (node: ConditionNode): ConditionNode => {
    ctx.origins.set(node, { kind: 'rule', raw: rule, parent });
    return node;
  };
  const p = rule.parameters ?? {};
  if (rule.ruleKey === 'system:restrict-issue-transition') {
    const criteria = criteriaOf(rule, ctx);
    let node: ConditionNode;
    if (criteria.length === 0) node = opaque(rule.ruleKey);
    else if (criteria.length === 1) node = criteria[0].node;
    else {
      for (const c of criteria) ctx.origins.set(c.node, { kind: 'criterion', raw: rule, parent, parameter: c.parameter, value: c.value });
      node = { kind: 'group', operation: 'ANY', children: criteria.map((c) => c.node) };
    }
    // A deny list subtracts users, which the AST cannot express: keep the allow side and mark the rest unknown.
    if (csv(p.denyUserCustomFields).length > 0) {
      node = { kind: 'group', operation: 'ALL', children: [node, opaque('system:restrict-issue-transition:denyUserCustomFields')] };
    }
    return remember(node);
  }
  if (rule.ruleKey === 'system:restrict-from-all-users') return remember(leaf('system:user-in-group', { groupName: NOBODY_GROUP }));
  if (rule.ruleKey === 'system:check-field-value') {
    const field = p.fieldId ?? 'unknown';
    if (['resolution', 'assignee', 'security'].includes(field)) {
      return remember(leaf('system:value-field-condition', { field, value: p.fieldValue ?? '', comparator: p.comparator ?? '=' }));
    }
  }
  // Includes separation-of-duties and previous-status rules: they read issue history, which the model lacks.
  return remember(opaque(rule.ruleKey));
}

function compileGroup(raw: RawConditionGroup, parent: RawConditionGroup | null, ctx: Context): ConditionNode {
  const rules = raw.conditions ?? [];
  const groups = raw.conditionGroups ?? [];
  if (rules.length === 1 && groups.length === 0) return compileCondition(rules[0], raw, ctx);
  const node: ConditionNode = {
    kind: 'group',
    operation: raw.operation,
    children: [...rules.map((r) => compileCondition(r, raw, ctx)), ...groups.map((g) => compileGroup(g, raw, ctx))],
  };
  ctx.origins.set(node, { kind: 'group', raw, parent });
  return node;
}

export const APP_ID = 'cb47c25c-5876-42a2-a8a4-a34347f3e9c2';
export const VALIDATOR_MODULE_KEY = 'invariant-transition-validator';
/** Parameters that say which app and module a rule belongs to. A Forge rule uses `key`. */
const IDENTITY_PARAMETERS = ['key', 'extensionKey', 'extensionId', 'moduleKey', 'appKey', 'appId', 'validatorKey'];
/** Written by whoever configured the rule, so they identify nothing. */
const FREE_TEXT_PARAMETERS = new Set(['config', 'tag']);
const OWN_APP = new RegExp(`(?<![0-9a-f-])${APP_ID}(?![0-9a-f-])`, 'i');
const OWN_MODULE = new RegExp(`(^|[/:])${VALIDATOR_MODULE_KEY}($|[/?#])`);
const NAMED_APP = /ecosystem::(?:extension|app)\/([^/\s"']+)/gi;

/**
 * Whether a rule is this app's validator. A module key is unique only within one app, so whenever a
 * rule names an app, that app decides, and no other text can overrule it.
 */
function isOwnValidator(rule: RawRule): boolean {
  if (/^(system|connect):/.test(rule.ruleKey)) return false;
  const parameters = rule.parameters ?? {};
  if ([parameters.appKey, parameters.appId].some((app) => app && !OWN_APP.test(app))) return false;
  const identity = IDENTITY_PARAMETERS.flatMap((name) => parameters[name] || []);
  const searched = [
    rule.ruleKey,
    // Only a shape with no identifier at all is searched more widely.
    ...(identity.length ? identity : Object.entries(parameters).flatMap(([name, value]) => (FREE_TEXT_PARAMETERS.has(name) ? [] : [String(value)]))),
  ];
  const apps = searched.flatMap((text) => [...text.matchAll(NAMED_APP)].map((m) => m[1].toLowerCase()));
  if (apps.length > 0) return apps.every((app) => app === APP_ID);
  return searched.some((text) => OWN_APP.test(text) || OWN_MODULE.test(text));
}

/** The rule key plus whatever identifies the app behind it, so that a scan shows what Jira really sent. */
function identified(rule: RawRule): string {
  const parts = IDENTITY_PARAMETERS.flatMap((name) => {
    const value = rule.parameters?.[name];
    return value ? [`${name}=${String(value).replace(/[^A-Za-z0-9_.:/-]/g, '').slice(0, 200)}`] : [];
  });
  return parts.length ? `${rule.ruleKey} [${parts.join(', ')}]`.slice(0, 300) : rule.ruleKey;
}

function compileValidator(rule: RawRule): ConditionNode {
  const p = rule.parameters ?? {};
  if (isOwnValidator(rule)) return leaf('invariant:self-validator', p.disabled === 'true' ? { disabled: 'true' } : {});
  if (rule.ruleKey === 'system:check-permission-validator') return leaf('system:check-permission-validator', { permissionKey: p.permissionKey ?? '' });
  if (rule.ruleKey === 'system:validate-field-value') {
    const fields = csv(p.fieldsRequired);
    if (p.ruleType === 'fieldRequired' && fields.length === 1 && fields[0] === 'assignee') {
      return leaf('system:value-field-condition', { field: 'assignee', value: 'EMPTY', comparator: '!=' });
    }
    return opaque(`${rule.ruleKey}:${p.ruleType ?? 'unknown'}`);
  }
  return opaque(identified(rule));
}

/** Issue fields the model tracks. A screen or post function that touches one can change a verdict. */
const GUARDED_FIELDS = ['resolution', 'assignee', 'security', 'securitylevel'];

/** What one transition's screen and post functions could not be translated into. */
interface Unread {
  ruleKeys: string[];
  fieldWrites: Array<{ fieldId: string; ruleKey: string }>;
}

function compilePostFunctions(t: RawTransition, gaps: InputGap[], fieldGaps: CompiledWorkflow['fieldGaps'], unread: Unread): PostFunctionAction[] {
  const actions: PostFunctionAction[] = [];
  const assigneeGap = (why: string) =>
    fieldGaps.push({ field: 'assignee', gap: { code: 'UNMODELED_ASSIGNEE_CHANGE', message: `Transition "${t.name}" ${why}, which is not modeled.`, blocksProof: true } });
  const writes = (fieldId: string | undefined, ruleKey: string) => {
    if (fieldId) unread.fieldWrites.push({ fieldId, ruleKey });
  };
  for (const rule of t.actions ?? []) {
    const p = rule.parameters ?? {};
    switch (rule.ruleKey) {
      case 'system:change-assignee':
        if (p.type === 'to-current-user') actions.push('system:assign-to-current-user');
        else if (p.type === 'to-unassigned') actions.push('system:clear-assignee');
        else assigneeGap(`assigns the work item ${p.type ?? 'to another user'}`);
        break;
      case 'system:update-field': {
        const set = (p.value ?? '').trim() !== '';
        if (p.field === 'resolution') actions.push(set ? 'system:set-resolution' : 'system:clear-resolution');
        else if (p.field === 'security' || p.field === 'securitylevel') actions.push(set ? 'system:set-security-level' : 'system:clear-security-level');
        else if (p.field === 'assignee') {
          if (set) assigneeGap('writes a specific assignee');
          else actions.push('system:clear-assignee');
        } else writes(p.field, rule.ruleKey);
        break;
      }
      case 'system:copy-value-from-other-field':
        if (p.targetFieldKey === 'assignee') assigneeGap('copies a value into the assignee');
        else if (p.targetFieldKey === 'resolution' || p.targetFieldKey === 'security') {
          gaps.push({ code: 'UNMODELED_FIELD_COPY', message: `Transition "${t.name}" copies a value into ${p.targetFieldKey}, which is not modeled.`, blocksProof: true });
          unread.ruleKeys.push(rule.ruleKey);
        } else writes(p.targetFieldKey, rule.ruleKey);
        break;
      // Sends data out; it does not itself change the issue.
      case 'system:trigger-webhook':
        break;
      case 'forge:workflow-post-function':
      case 'connect:remote-workflow-function':
        gaps.push({ code: 'APP_POST_FUNCTION', message: `Transition "${t.name}" runs an app post function whose effects are unknown.`, blocksProof: false });
        unread.ruleKeys.push(rule.ruleKey);
        break;
      default:
        gaps.push({ code: 'UNMODELED_TRANSITION_ACTION', message: `Transition "${t.name}" runs ${rule.ruleKey}, whose effects on the work item are not modeled.`, blocksProof: false });
        unread.ruleKeys.push(rule.ruleKey);
    }
  }
  return actions;
}

/** A screen lets the person moving the issue change fields. Jira keeps it apart from the post functions. */
function compileScreen(t: RawTransition, gaps: InputGap[], unread: Unread): void {
  const screen = t.transitionScreen as (RawRule & { params?: Record<string, string> }) | null | undefined;
  if (!screen?.ruleKey) return;
  if (screen.ruleKey === 'system:remind-people-to-update-fields') {
    // Atlassian's description spells the parameters of screen rules both ways.
    const named = csv((screen.parameters ?? screen.params)?.remindingFieldIds);
    if (named.length > 0 && !named.some((f) => GUARDED_FIELDS.includes(f))) {
      for (const fieldId of named) unread.fieldWrites.push({ fieldId, ruleKey: screen.ruleKey });
      return;
    }
  }
  gaps.push({ code: 'UNMODELED_TRANSITION_SCREEN', message: `Transition "${t.name}" shows a screen (${screen.ruleKey}) on which fields may be changed, which is not modeled.`, blocksProof: false });
  unread.ruleKeys.push(screen.ruleKey);
}

const TRANSITION_PERMISSION = /^jira\.permission\.transition\.(.+)$/;

function transitionOverride(
  statusName: string,
  properties: Record<string, string>,
  ctx: Context,
): string[] | undefined {
  const groups: string[] = [];
  let present = false;
  let unsupported: string | null = null;
  let denied = false;
  for (const [key, value] of Object.entries(properties)) {
    const match = TRANSITION_PERMISSION.exec(key);
    if (!match) {
      if (key.startsWith('jira.permission.')) {
        ctx.gaps.push({ code: 'UNMODELED_STATUS_PERMISSION', message: `Status "${statusName}" sets ${key}, which is not modeled.`, blocksProof: false });
      }
      continue;
    }
    present = true;
    const [kind] = match[1].split('.');
    if (kind === 'denied') denied = true;
    else if (kind === 'group') groups.push(value);
    else if (kind === 'groupid') {
      const name = ctx.groupNameById.get(value);
      if (name === undefined) unsupported = key;
      else groups.push(name);
    } else unsupported = key;
  }
  if (!present) return undefined;
  if (denied) return [];
  if (unsupported) {
    // Applying only the part that was understood would forbid users Jira allows and could hide a violation.
    ctx.gaps.push({ code: 'UNMODELED_STATUS_PERMISSION', message: `Status "${statusName}" restricts transitions with ${unsupported}; the whole restriction is ignored.`, blocksProof: false });
    return undefined;
  }
  return [...new Set(groups)].sort();
}

export function compileWorkflow(workflow: RawWorkflow, details: RawStatusDetail[], lookup: NameLookup): CompiledWorkflow {
  const ctx: Context = { ...lookup, gaps: [], origins: new Map() };
  const fieldGaps: CompiledWorkflow['fieldGaps'] = [];
  const userFieldWrites: UserFieldWrite[] = [];
  const detailByReference = new Map(details.map((d) => [d.statusReference, d]));
  const statusIdByReference = new Map<string, string>();

  const statuses = workflow.statuses.map((s): WorkflowStatusSpec => {
    const detail = detailByReference.get(s.statusReference);
    if (!detail) throw new Error(`Workflow "${workflow.name}" references a status that was not returned: ${s.statusReference}`);
    const id = detail.id ?? detail.statusReference;
    statusIdByReference.set(s.statusReference, id);
    const properties = s.properties ?? {};
    const editable = (properties['jira.issue.editable'] ?? properties.issueEditable ?? 'true').toString().toLowerCase() !== 'false';
    const override = transitionOverride(detail.name, properties, ctx);
    return {
      id,
      name: detail.name,
      category: CATEGORY[detail.statusCategory] ?? 'INDETERMINATE',
      editable,
      ...(override === undefined ? {} : { transitionAllowedGroupsOverride: override }),
    };
  });
  const categoryOf = new Map(statuses.map((s) => [s.id, s.category]));
  const teamManaged = workflow.scope?.type === 'PROJECT';

  const transitions: WorkflowTransitionSpec[] = [];
  let resolutionAssumed = false;
  for (const raw of workflow.transitions) {
    const toStatusId = statusIdByReference.get(raw.toStatusReference ?? '');
    const type = raw.type === 'INITIAL' ? 'initial' : raw.type === 'GLOBAL' ? 'global' : 'directed';
    const fromStatusIds = type === 'directed' ? (raw.links ?? []).flatMap((l) => statusIdByReference.get(l.fromStatusReference ?? '') ?? []) : [];
    if (toStatusId === undefined || (type === 'directed' && fromStatusIds.length === 0)) {
      ctx.gaps.push({ code: 'UNMODELED_TRANSITION', message: `Transition "${raw.name}" has no resolvable source or target status.`, blocksProof: true });
      continue;
    }
    const toCategory = categoryOf.get(toStatusId)!;
    const conditions = raw.conditions && (raw.conditions.conditions?.length || raw.conditions.conditionGroups?.length) ? compileGroup(raw.conditions, null, ctx) : undefined;
    const validators = (raw.validators ?? []).map(compileValidator);
    const unread: Unread = { ruleKeys: [], fieldWrites: [] };
    const postFunctions = compilePostFunctions(raw, ctx.gaps, fieldGaps, unread);
    compileScreen(raw, ctx.gaps, unread);
    if (teamManaged && !postFunctions.some((a) => a.endsWith('-resolution'))) {
      postFunctions.push(toCategory === 'DONE' ? 'system:set-resolution' : 'system:clear-resolution');
      resolutionAssumed = true;
    }
    const compiled: WorkflowTransitionSpec = {
      id: String(raw.id),
      name: raw.name,
      type,
      fromStatusIds,
      toStatusId,
      transitionClass: classifyTransition(raw.name, type, fromStatusIds.map((id) => categoryOf.get(id)!), toCategory),
      ...(conditions ? { conditions } : {}),
      ...(validators.length ? { validators } : {}),
      postFunctions,
    };
    for (const ruleKey of unread.ruleKeys) markUnread(compiled, ruleKey);
    userFieldWrites.push(...unread.fieldWrites.map((write) => ({ ...write, transition: compiled })));
    transitions.push(compiled);
  }
  if (resolutionAssumed) {
    ctx.gaps.push({
      code: 'TEAM_MANAGED_RESOLUTION',
      message: 'Team-managed workflow: resolution is assumed to be set on entering a Done status and cleared on leaving it.',
      blocksProof: false,
    });
  }
  return { statuses, transitions, gaps: ctx.gaps, fieldGaps, userFieldWrites, origins: ctx.origins, statusIdByReference };
}

export const PROJECT_LEAD_ROLE = 'Project Lead (derived)';

export interface MappedHolder {
  spec?: PermissionHolderSpec;
  gap?: InputGap;
  /** Grant open to every licensed user, so unlisted users need representing. */
  openToAll?: boolean;
  needsProjectLead?: boolean;
}

export interface RawHolder {
  type: string;
  parameter?: string;
  value?: string;
}

/** Maps a permission-scheme or security-level holder. `where` names the grant in any gap message. */
export function mapHolder(holder: RawHolder, lookup: NameLookup, where: string): MappedHolder {
  const blocked = (why: string): MappedHolder => ({
    gap: { code: 'UNSUPPORTED_HOLDER', message: `${where}: ${why}, so access through it cannot be checked.`, blocksProof: true },
  });
  const parameter = holder.parameter ?? holder.value;
  switch (holder.type) {
    case 'anyone':
      return { spec: { type: 'anyone' }, openToAll: true };
    case 'applicationRole':
      return {
        spec: { type: 'anyone' },
        openToAll: true,
        ...(parameter
          ? { gap: { code: 'APPLICATION_ROLE_WIDENED', message: `${where}: application role ${parameter} is treated as every licensed user.`, blocksProof: false } }
          : {}),
      };
    case 'group': {
      const name = holder.parameter ?? (holder.value ? lookup.groupNameById.get(holder.value) : undefined);
      return name ? { spec: { type: 'group', parameter: name } } : blocked('its group cannot be resolved');
    }
    case 'projectRole': {
      const name = lookup.roleNameById.get(String(parameter));
      return name ? { spec: { type: 'projectRole', parameter: name } } : blocked(`project role ${parameter} cannot be resolved`);
    }
    case 'user':
      return parameter ? { spec: { type: 'user', parameter } } : blocked('it names no account');
    case 'assignee':
    case 'currentAssignee':
      return { spec: { type: 'assignee' } };
    case 'reporter':
      return { spec: { type: 'reporter' } };
    case 'userCustomField':
      return { spec: { type: 'userCustomField', ...(parameter ? { parameter } : {}) } };
    case 'projectLead':
      return { spec: { type: 'projectRole', parameter: PROJECT_LEAD_ROLE }, needsProjectLead: true };
    case 'sd.customer.portal.only':
      return { gap: { code: 'PORTAL_HOLDER_IGNORED', message: `${where}: the service desk portal holder is not modeled.`, blocksProof: false } };
    default:
      return blocked(`holder type ${holder.type} is not supported`);
  }
}
