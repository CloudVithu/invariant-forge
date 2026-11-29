/**
 * Formal AST for Jira Cloud workflows (v2), permission schemes, issue security schemes and Confluence
 * restrictions. Everything here is plain JSON so a model can be stored, hashed and replayed.
 */

export type ComplianceFramework = 'SOX_404' | 'HIPAA_PHI' | 'FDA_21CFR11' | 'CUSTOM_LIVE';

/** Stands for every licensed user in none of the groups or roles a scan read. It is not a person. */
export const STAND_IN_ACCOUNT_ID = 'invariant:any-other-licensed-user';

export interface PrincipalUser {
  accountId: string;
  displayName: string;
  groups: string[];
  /** projectKey -> role keys held in that project. */
  projectRoles: Record<string, string[]>;
  isExternalContractor?: boolean;
  /**
   * Absent means a person. An app can move work but is never reported as somebody who could break a rule.
   * A page reader is here only so that a linked page can be checked, and takes no part in the Jira checks.
   */
  kind?: 'app' | 'page-reader';
  /** Absent means NOT cleared. */
  clearedForPhiAndFinancials?: boolean;
}

export type PermissionHolderType =
  | 'anyone'
  | 'group'
  | 'projectRole'
  | 'user'
  | 'assignee'
  | 'reporter'
  | 'userCustomField';

export interface PermissionHolderSpec {
  type: PermissionHolderType;
  /** Group name, role key or accountId. Ignored by 'anyone', 'assignee', 'reporter', 'userCustomField'. */
  parameter?: string;
}

export type ConditionRuleKey =
  | 'system:user-in-group'
  | 'system:user-in-project-role'
  | 'system:user-is-assignee'
  | 'system:user-custom-field'
  | 'system:check-permission-validator'
  | 'system:value-field-condition'
  | 'system:user-is-reporter'
  | 'system:user-is-account'
  /** This app's own workflow validator; see guardEval for how the checker treats it. */
  | 'invariant:self-validator'
  | 'opaque:custom';

/**
 * Leaf parameters by rule key (comma-separated values mean "any of"):
 *  - user-in-group: groupName
 *  - user-in-project-role: roleKey (evaluated in the issue's project)
 *  - check-permission-validator: permissionKey
 *  - value-field-condition: field, value ('EMPTY' for unset), comparator ('=' default, or '!=')
 *  - user-is-account: accountId
 *  - invariant:self-validator: disabled ('true' when Jira reports the rule as disabled)
 *  - user-is-assignee, user-is-reporter, user-custom-field, opaque:custom: none read by the engine
 */
export interface ConditionRule {
  kind: 'rule';
  ruleKey: ConditionRuleKey;
  parameters: Record<string, string>;
}

/** An empty group is unrestricted, as in Jira. */
export interface ConditionGroup {
  kind: 'group';
  operation: 'ALL' | 'ANY';
  children: ConditionNode[];
}

export type ConditionNode = ConditionGroup | ConditionRule;

export type PostFunctionAction =
  | 'system:assign-to-current-user'
  | 'system:clear-assignee'
  | 'system:set-resolution'
  | 'system:clear-resolution'
  | 'system:clear-security-level'
  | 'system:set-security-level';

export interface WorkflowStatusSpec {
  id: string;
  name: string;
  category: 'TODO' | 'INDETERMINATE' | 'DONE';
  /** Mirrors the jira.issue.editable status property. */
  editable: boolean;
  /** Mirrors jira.permission.transition.group: when present, only these groups may transition out. */
  transitionAllowedGroupsOverride?: string[];
}

export type TransitionClass =
  | 'initiate'
  | 'triage'
  | 'submit'
  | 'edit_metadata'
  | 'approve'
  | 'deploy'
  | 'hold'
  | 'unhold'
  | 'reopen'
  | 'standard';

export interface WorkflowTransitionSpec {
  id: string;
  name: string;
  /** Read only when type is 'directed'. */
  fromStatusIds: string[];
  toStatusId: string;
  type: 'initial' | 'directed' | 'global';
  transitionClass: TransitionClass;
  conditions?: ConditionNode;
  /** All must pass. */
  validators?: ConditionNode[];
  postFunctions: PostFunctionAction[];
  /** Rule keys of this step's screen and post functions that may change the issue in ways the model lacks. */
  unmodeledEffects?: string[];
}

export interface RequiredAuthorizedPath {
  archetypeGroup: string;
  fromStatusId: string;
  /**
   * Equal to fromStatusId to require in-place EDIT_ISSUES capability. When no single transition joins
   * the two statuses, a multi-step path walked by the group alone is required.
   */
  toStatusId: string;
  weight: number;
}

export interface ProjectContextSpec {
  projectKey: string;
  projectName: string;
  workflowId: string;
  requiredAuthorizedPaths: RequiredAuthorizedPath[];
}

export interface ConfluenceLinkExposureSpec {
  pageId: string;
  title: string;
  attachedToConfidentialFlow: boolean;
  /** Effective viewer groups. Ingestion must expand an unrestricted page to its space's groups. */
  allowedGroups: string[];
  anonymousAccess: boolean;
  /** True when the page is view-restricted to an unknown subset of `allowedGroups`. */
  viewersUpperBound?: boolean;
}

/** The permissions the engine acts on. */
type CorePermissionKey = 'BROWSE_PROJECTS' | 'EDIT_ISSUES' | 'TRANSITION_ISSUES' | 'ASSIGN_ISSUES';
export type PermissionKey = CorePermissionKey | 'CREATE_ISSUES';
/** CREATE_ISSUES is present only when some rule asks for it; without it such a rule stays undecidable. */
export type PermissionGrants = Record<CorePermissionKey, PermissionHolderSpec[]> & { CREATE_ISSUES?: PermissionHolderSpec[] };

export interface GovernanceModel {
  modelId: string;
  title: string;
  framework: ComplianceFramework;
  users: PrincipalUser[];
  permissionGrants: PermissionGrants;
  /** Issue security level members. Empty means no security level is in use. */
  confidentialSecurityHolders: PermissionHolderSpec[];
  statuses: WorkflowStatusSpec[];
  transitions: WorkflowTransitionSpec[];
  projects: ProjectContextSpec[];
  confluenceLinks: ConfluenceLinkExposureSpec[];
  /** Configuration a live scan could not read or express. Absent for hand-authored models. */
  inputGaps?: InputGap[];
}

export interface InputGap {
  code: string;
  message: string;
  /** True when the gap could hide a violation, so no proof certificate may be issued. */
  blocksProof: boolean;
}
