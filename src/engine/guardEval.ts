import type {
  ConditionNode,
  ConditionRule,
  GovernanceModel,
  PermissionHolderSpec,
  PermissionKey,
  PrincipalUser,
  WorkflowTransitionSpec,
} from '../types/governance';
import { canonicalJson, forEachRule, holderKey, parameterList } from './ast';

/** Kleene truth value. UNKNOWN marks rules the model cannot decide (scripts, unmodeled fields). */
export const Tri = { FALSE: 0, UNKNOWN: 1, TRUE: 2 } as const;
export type Tri = (typeof Tri)[keyof typeof Tri];

const not = (t: Tri): Tri => (2 - t) as Tri;
const fromBool = (b: boolean): Tri => (b ? Tri.TRUE : Tri.FALSE);

/** Everything a guard can observe about one user acting on one issue. */
export interface Facts {
  user: PrincipalUser;
  /** Null only for models that declare no project; roles then count from any project. */
  projectKey: string | null;
  statusId: string;
  isAssignee: boolean;
  isApprover: boolean;
  isReporter: boolean;
  assigneeEmpty: boolean;
  approverEmpty: boolean;
  resolutionSet: boolean;
  securityActive: boolean;
}

export interface IssueState {
  /** Empty before creation. */
  statusId: string;
  assignee: string | null;
  approver: string | null;
  reporter: string | null;
  resolutionSet: boolean;
  securityActive: boolean;
}

export type Move =
  | { kind: 'transition'; actor: string; transitionId: string }
  | { kind: 'setApprover'; actor: string; target: string }
  | { kind: 'assign'; actor: string; target: string | null };

/** The particular choices that enabled one step, so a repair can be judged against that exact route. */
export interface Derivation {
  /** BROWSE_PROJECTS holder used. */
  browse: string | null;
  /** Security level holder used, when a level was active. */
  security: string | null;
  /** Holder of the permission the step needed. */
  permission: string | null;
  /** Group that satisfied the status override, when one applied. */
  override: string | null;
  /** Canonical form of each child used to satisfy an ANY group. */
  anyChoices: string[];
  /** Group or role used for each condition leaf that lists several. */
  memberships: string[];
}

export function securityConfigured(model: GovernanceModel): boolean {
  return model.confidentialSecurityHolders.length > 0;
}

export function initialIssueState(model: GovernanceModel): IssueState {
  return {
    statusId: '',
    assignee: null,
    approver: null,
    reporter: null,
    resolutionSet: false,
    securityActive: securityConfigured(model),
  };
}

export function factsFor(user: PrincipalUser, projectKey: string | null, s: IssueState): Facts {
  return {
    user,
    projectKey,
    statusId: s.statusId,
    isAssignee: s.assignee === user.accountId,
    isApprover: s.approver === user.accountId,
    isReporter: s.reporter === user.accountId,
    assigneeEmpty: s.assignee === null,
    approverEmpty: s.approver === null,
    resolutionSet: s.resolutionSet,
    securityActive: s.securityActive,
  };
}

function hasRole(user: PrincipalUser, projectKey: string | null, role: string): boolean {
  if (projectKey !== null) return user.projectRoles[projectKey]?.includes(role) ?? false;
  return Object.values(user.projectRoles).some((roles) => roles.includes(role));
}

export function matchesHolder(holder: PermissionHolderSpec, f: Facts): boolean {
  switch (holder.type) {
    case 'anyone':
      return true;
    case 'group':
      return holder.parameter !== undefined && f.user.groups.includes(holder.parameter);
    case 'projectRole':
      return holder.parameter !== undefined && hasRole(f.user, f.projectKey, holder.parameter);
    case 'user':
      return holder.parameter === f.user.accountId;
    case 'assignee':
      return f.isAssignee;
    case 'reporter':
      return f.isReporter;
    case 'userCustomField':
      return f.isApprover;
  }
}

function matchesAny(holders: PermissionHolderSpec[], f: Facts, only?: string | null): boolean {
  return holders.some((h) => matchesHolder(h, f) && (only == null || holderKey(h) === only));
}

/** BROWSE_PROJECTS, intersected with the security level while one is active. */
export function isVisible(model: GovernanceModel, f: Facts, via?: Derivation): boolean {
  return (
    matchesAny(model.permissionGrants.BROWSE_PROJECTS, f, via?.browse) &&
    (!f.securityActive || matchesAny(model.confidentialSecurityHolders, f, via?.security))
  );
}

/** Effective permission: a scheme grant on an issue the user can see. */
export function holdsPermission(model: GovernanceModel, key: PermissionKey, f: Facts, via?: Derivation): boolean {
  return isVisible(model, f, via) && matchesAny(model.permissionGrants[key] ?? [], f, via?.permission);
}

/**
 * Create issues as asked before the issue exists. Jira also requires Browse projects, but no security
 * level applies to an issue that is not there yet, and whoever creates it becomes its reporter.
 */
function mayCreate(model: GovernanceModel, f: Facts): boolean {
  const creator = { ...f, isReporter: true };
  return matchesAny(model.permissionGrants.BROWSE_PROJECTS, creator) && matchesAny(model.permissionGrants.CREATE_ISSUES ?? [], creator);
}

function fieldEmptiness(field: string, f: Facts): boolean | undefined {
  switch (field) {
    case 'resolution':
      return !f.resolutionSet;
    case 'assignee':
      return f.assigneeEmpty;
    case 'security':
      return !f.securityActive;
    case 'approver':
      return f.approverEmpty;
    default:
      return undefined;
  }
}

function evalFieldRule(rule: ConditionRule, f: Facts): Tri {
  const { field = '', value = '', comparator = '=' } = rule.parameters;
  if (comparator !== '=' && comparator !== '!=') return Tri.UNKNOWN;
  const empty = fieldEmptiness(field, f);
  if (empty === undefined) return Tri.UNKNOWN;
  let equal: Tri;
  if (value === 'EMPTY') equal = fromBool(empty);
  else equal = empty ? Tri.FALSE : Tri.UNKNOWN;
  return comparator === '=' ? equal : not(equal);
}

/** Groups or roles named by a membership leaf that the user actually holds. */
function heldMemberships(rule: ConditionRule, f: Facts): string[] {
  return rule.ruleKey === 'system:user-in-group'
    ? parameterList(rule, 'groupName').filter((g) => f.user.groups.includes(g))
    : parameterList(rule, 'roleKey').filter((r) => hasRole(f.user, f.projectKey, r));
}

function listsSeveral(rule: ConditionRule): boolean {
  return parameterList(rule, rule.ruleKey === 'system:user-in-group' ? 'groupName' : 'roleKey').length > 1;
}

function evalRule(model: GovernanceModel, rule: ConditionRule, f: Facts, via?: Derivation): Tri {
  switch (rule.ruleKey) {
    case 'system:user-in-group':
    case 'system:user-in-project-role': {
      const held = heldMemberships(rule, f);
      return fromBool(via && listsSeveral(rule) ? held.some((m) => via.memberships.includes(m)) : held.length > 0);
    }
    case 'system:user-is-assignee':
      return fromBool(f.isAssignee);
    case 'system:user-custom-field':
      return fromBool(f.isApprover);
    case 'system:user-is-reporter':
      return fromBool(f.isReporter);
    case 'system:user-is-account':
      return fromBool(parameterList(rule, 'accountId').includes(f.user.accountId));
    case 'system:check-permission-validator': {
      const key = rule.parameters.permissionKey;
      if (!(key in model.permissionGrants)) return Tri.UNKNOWN;
      if (key === 'CREATE_ISSUES' && f.statusId === '') return fromBool(mayCreate(model, f));
      return fromBool(holdsPermission(model, key as PermissionKey, f));
    }
    case 'system:value-field-condition':
      return evalFieldRule(rule, f);
    // The gate blocks what this model itself proves wrong, so it cannot also be an input to that proof:
    // for violations it lets everything through. It is never relied on for progress; see progressOf.
    case 'invariant:self-validator':
      return Tri.TRUE;
    case 'opaque:custom':
      return Tri.UNKNOWN;
  }
}

export function carriesRuntimeGate(t: WorkflowTransitionSpec): boolean {
  let carries = false;
  for (const node of [t.conditions, ...(t.validators ?? [])]) {
    forEachRule(node, (rule) => {
      carries ||= rule.ruleKey === 'invariant:self-validator';
    });
  }
  return carries;
}

/**
 * How much a transition that is enabled with `verdict` proves about getting somewhere. At run time the
 * gate may refuse it, for a missing model, an unknown actor or somebody's own submission.
 */
export const progressOf = (gated: boolean, verdict: Tri): Tri => (gated ? (Math.min(verdict, Tri.UNKNOWN) as Tri) : verdict);

/** Whether a rule can ever evaluate to UNKNOWN; drives warnings and proof scope. */
export function isUndecidableRule(model: GovernanceModel, rule: ConditionRule): boolean {
  if (rule.ruleKey === 'opaque:custom') return true;
  if (rule.ruleKey === 'system:check-permission-validator') return !(rule.parameters.permissionKey in model.permissionGrants);
  if (rule.ruleKey === 'system:value-field-condition') {
    const { field = '', value = '', comparator = '=' } = rule.parameters;
    return !['resolution', 'assignee', 'security', 'approver'].includes(field) || value !== 'EMPTY' || !['=', '!='].includes(comparator);
  }
  return false;
}

/** With `via`, an ANY group may only be satisfied through a child the derivation used. */
export function evalCondition(model: GovernanceModel, node: ConditionNode | undefined, f: Facts, via?: Derivation): Tri {
  if (!node) return Tri.TRUE;
  if (node.kind === 'rule') return evalRule(model, node, f, via);
  if (node.children.length === 0) return Tri.TRUE;
  if (node.operation === 'ALL') {
    let result: Tri = Tri.TRUE;
    for (const child of node.children) {
      result = Math.min(result, evalCondition(model, child, f, via)) as Tri;
      if (result === Tri.FALSE) break;
    }
    return result;
  }
  let result: Tri = Tri.FALSE;
  for (const child of node.children) {
    if (via && !via.anyChoices.includes(canonicalJson(child))) continue;
    result = Math.max(result, evalCondition(model, child, f, via)) as Tri;
    if (result === Tri.TRUE) break;
  }
  return result;
}

function passesStatusOverride(model: GovernanceModel, f: Facts, via?: Derivation): boolean {
  const allowed = model.statuses.find((s) => s.id === f.statusId)?.transitionAllowedGroupsOverride;
  if (allowed === undefined) return true;
  return allowed.some((g) => f.user.groups.includes(g) && (via?.override == null || via.override === g));
}

/**
 * Whether the user may execute the transition from f.statusId. The caller has already matched the
 * transition's source status. With `via`, only that exact derivation counts.
 */
export function evalTransition(model: GovernanceModel, t: WorkflowTransitionSpec, f: Facts, via?: Derivation): Tri {
  if (t.type !== 'initial') {
    if (!holdsPermission(model, 'TRANSITION_ISSUES', f, via)) return Tri.FALSE;
    if (!passesStatusOverride(model, f, via)) return Tri.FALSE;
  }
  let result = evalCondition(model, t.conditions, f, via);
  for (const v of t.validators ?? []) {
    if (result === Tri.FALSE) break;
    result = Math.min(result, evalCondition(model, v, f, via)) as Tri;
  }
  return result;
}

export function isEditableStatus(model: GovernanceModel, statusId: string): boolean {
  return model.statuses.find((s) => s.id === statusId)?.editable === true;
}

/** Field edits, including naming anyone in the approver field, need EDIT_ISSUES in an editable status. */
export function canEditFields(model: GovernanceModel, f: Facts, via?: Derivation): boolean {
  return isEditableStatus(model, f.statusId) && holdsPermission(model, 'EDIT_ISSUES', f, via);
}

export function canAssign(model: GovernanceModel, f: Facts, via?: Derivation): boolean {
  return isEditableStatus(model, f.statusId) && holdsPermission(model, 'ASSIGN_ISSUES', f, via);
}

/** A transition's effect on the issue, regardless of whether it is enabled. */
export function applyMove(model: GovernanceModel, s: IssueState, move: Move): IssueState {
  if (move.kind === 'setApprover') return { ...s, approver: move.target };
  if (move.kind === 'assign') return { ...s, assignee: move.target };
  const t = model.transitions.find((x) => x.id === move.transitionId);
  if (!t) throw new Error(`Unknown transition ${move.transitionId}`);
  const next: IssueState = { ...s, statusId: t.toStatusId };
  if (t.type === 'initial') next.reporter = move.actor;
  for (const action of t.postFunctions) {
    switch (action) {
      case 'system:assign-to-current-user':
        next.assignee = move.actor;
        break;
      case 'system:clear-assignee':
        next.assignee = null;
        break;
      case 'system:set-resolution':
        next.resolutionSet = true;
        break;
      case 'system:clear-resolution':
        next.resolutionSet = false;
        break;
      case 'system:set-security-level':
        next.securityActive = securityConfigured(model);
        break;
      case 'system:clear-security-level':
        next.securityActive = false;
        break;
    }
  }
  return next;
}

/** Whether `t` leaves the given status (or creates the issue, for the pre-creation state). */
export function startsFrom(t: WorkflowTransitionSpec, statusId: string): boolean {
  if (t.type === 'initial') return statusId === '';
  if (statusId === '') return false;
  return t.type === 'global' || t.fromStatusIds.includes(statusId);
}

/** Tri-valued enabledness of any move by `actor` in state `s`. */
export function evalMove(
  model: GovernanceModel,
  actor: PrincipalUser,
  projectKey: string | null,
  s: IssueState,
  move: Move,
  via?: Derivation,
): Tri {
  const f = factsFor(actor, projectKey, s);
  if (move.kind === 'setApprover') return fromBool(canEditFields(model, f, via));
  if (move.kind === 'assign') return fromBool(canAssign(model, f, via));
  const t = model.transitions.find((x) => x.id === move.transitionId);
  return t && startsFrom(t, s.statusId) ? evalTransition(model, t, f, via) : Tri.FALSE;
}

export function describeHolder(h: PermissionHolderSpec): string {
  switch (h.type) {
    case 'anyone':
      return 'every licensed user';
    case 'group':
      return `group ${h.parameter}`;
    case 'projectRole':
      return `project role ${h.parameter}`;
    case 'user':
      return `user ${h.parameter}`;
    case 'assignee':
      return 'current assignee';
    case 'reporter':
      return 'reporter';
    case 'userCustomField':
      return 'approver field';
  }
}

export const GATE_CLAUSE_PREFIX = 'carries the Invariant approval gate';

export function describeRule(rule: ConditionRule): string {
  const p = rule.parameters;
  switch (rule.ruleKey) {
    case 'system:user-in-group':
      return `member of ${parameterList(rule, 'groupName').join(' or ')}`;
    case 'system:user-in-project-role':
      return `holds project role ${parameterList(rule, 'roleKey').join(' or ')}`;
    case 'system:user-is-assignee':
      return 'is the assignee';
    case 'system:user-custom-field':
      return 'named in the approver field';
    case 'system:user-is-reporter':
      return 'is the reporter';
    case 'system:user-is-account':
      return `is the named user ${parameterList(rule, 'accountId').join(' or ')}`;
    case 'system:check-permission-validator':
      return `holds ${p.permissionKey}`;
    case 'system:value-field-condition':
      return `${p.field} ${p.comparator ?? '='} ${p.value}`;
    case 'invariant:self-validator':
      return `${GATE_CLAUSE_PREFIX} (${p.disabled === 'true' ? 'reported disabled by Jira' : 'enforced at runtime'})`;
    case 'opaque:custom':
      return `opaque rule ${p.name ?? '(unnamed)'} (not decidable)`;
  }
}

export interface MoveExplanation {
  result: Tri;
  clause: string;
  derivation: Derivation;
}

function firstMatch(holders: PermissionHolderSpec[], f: Facts): PermissionHolderSpec | undefined {
  return holders.find((h) => matchesHolder(h, f));
}

function emptyDerivation(): Derivation {
  return { browse: null, security: null, permission: null, override: null, anyChoices: [], memberships: [] };
}

function explainPermission(model: GovernanceModel, key: PermissionKey, f: Facts, clauses: string[], derivation: Derivation): void {
  const browse = firstMatch(model.permissionGrants.BROWSE_PROJECTS, f);
  const security = f.securityActive ? firstMatch(model.confidentialSecurityHolders, f) : undefined;
  const grant = firstMatch(model.permissionGrants[key] ?? [], f);
  if (security) clauses.push(`inside the security level via ${describeHolder(security)}`);
  if (grant) clauses.push(`${key} via ${describeHolder(grant)}`);
  derivation.browse = browse ? holderKey(browse) : null;
  derivation.security = security ? holderKey(security) : null;
  derivation.permission = grant ? holderKey(grant) : null;
}

/** Records the leaves used, taking the first definitely-true branch of each ANY (else first unknown). */
function explainCondition(
  model: GovernanceModel,
  node: ConditionNode | undefined,
  f: Facts,
  clauses: string[],
  derivation: Derivation,
): void {
  if (!node || (node.kind === 'group' && node.children.length === 0)) return;
  if (node.kind === 'rule') {
    clauses.push(describeRule(node));
    if ((node.ruleKey === 'system:user-in-group' || node.ruleKey === 'system:user-in-project-role') && listsSeveral(node)) {
      derivation.memberships.push(...heldMemberships(node, f).slice(0, 1));
    }
    return;
  }
  if (node.operation === 'ALL') {
    node.children.forEach((child) => explainCondition(model, child, f, clauses, derivation));
    return;
  }
  const chosen =
    node.children.find((c) => evalCondition(model, c, f) === Tri.TRUE) ??
    node.children.find((c) => evalCondition(model, c, f) === Tri.UNKNOWN);
  if (!chosen) return;
  derivation.anyChoices.push(canonicalJson(chosen));
  explainCondition(model, chosen, f, clauses, derivation);
}

export function explainTransition(model: GovernanceModel, t: WorkflowTransitionSpec, f: Facts): MoveExplanation {
  const clauses: string[] = [];
  const derivation = emptyDerivation();
  if (t.type !== 'initial') {
    explainPermission(model, 'TRANSITION_ISSUES', f, clauses, derivation);
    const allowed = model.statuses.find((s) => s.id === f.statusId)?.transitionAllowedGroupsOverride;
    const used = allowed?.find((g) => f.user.groups.includes(g));
    if (used !== undefined) {
      derivation.override = used;
      clauses.push(`allowed by the status override via ${used}`);
    }
  }
  explainCondition(model, t.conditions, f, clauses, derivation);
  t.validators?.forEach((v) => explainCondition(model, v, f, clauses, derivation));
  return { result: evalTransition(model, t, f), clause: clauses.join('; ') || 'no guard', derivation };
}

export function explainMove(
  model: GovernanceModel,
  actor: PrincipalUser,
  projectKey: string | null,
  s: IssueState,
  move: Move,
): MoveExplanation {
  const f = factsFor(actor, projectKey, s);
  if (move.kind === 'transition') {
    const t = model.transitions.find((x) => x.id === move.transitionId);
    if (!t) throw new Error(`Unknown transition ${move.transitionId}`);
    return explainTransition(model, t, f);
  }
  const clauses: string[] = [];
  const key: PermissionKey = move.kind === 'setApprover' ? 'EDIT_ISSUES' : 'ASSIGN_ISSUES';
  const derivation = emptyDerivation();
  explainPermission(model, key, f, clauses, derivation);
  clauses.push('status is editable');
  return { result: evalMove(model, actor, projectKey, s, move), clause: clauses.join('; '), derivation };
}
