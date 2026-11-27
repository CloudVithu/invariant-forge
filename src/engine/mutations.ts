import type {
  ConditionGroup,
  ConditionNode,
  GovernanceModel,
  PermissionHolderSpec,
  PermissionKey,
  PostFunctionAction,
  WorkflowTransitionSpec,
} from '../types/governance';
import { holderKey } from './ast';

/** Address of a node inside a transition's condition tree or one of its validators. */
export interface ConditionSite {
  transitionId: string;
  root: 'condition' | number;
  path: number[];
}

/** One atomic, administrator-executable configuration change. Plain data, so patches can be stored. */
export type Mutation =
  | { kind: 'removeConditionBranch'; site: ConditionSite }
  | { kind: 'tightenAnyToAll'; site: ConditionSite }
  | { kind: 'relaxAllToAny'; site: ConditionSite }
  | { kind: 'addGroupGuard'; transitionId: string; group: string }
  | { kind: 'addPostFunction'; transitionId: string; action: PostFunctionAction }
  | { kind: 'removePostFunction'; transitionId: string; action: PostFunctionAction }
  | { kind: 'alignStatusOverride'; statusId: string; groups: string[] }
  | { kind: 'removeStatusOverride'; statusId: string }
  | { kind: 'lockStatusEditing'; statusId: string }
  | { kind: 'removeSchemeHolder'; scheme: PermissionKey | 'CONFIDENTIAL'; holder: PermissionHolderSpec }
  | { kind: 'grantSchemeHolder'; scheme: PermissionKey | 'CONFIDENTIAL'; holder: PermissionHolderSpec }
  | { kind: 'restrictConfluencePage'; pageId: string; groups: string[] }
  | { kind: 'removeGroupMembership'; group: string; accountIds: string[] };

/**
 * 'loosen' only adds capability and 'restrict' only removes it. 'state' changes what issues carry
 * (resolution, security level), which can open some guards and close others.
 */
export type MutationEffect = 'restrict' | 'loosen' | 'state';

export function mutationEffect(m: Mutation): MutationEffect {
  switch (m.kind) {
    case 'relaxAllToAny':
    case 'alignStatusOverride':
    case 'removeStatusOverride':
    case 'grantSchemeHolder':
      return 'loosen';
    case 'addPostFunction':
    case 'removePostFunction':
      return 'state';
    default:
      return 'restrict';
  }
}

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`Cannot apply mutation: no ${what}`);
  return value;
}

export function nodeAt(t: WorkflowTransitionSpec, site: ConditionSite): ConditionNode {
  let node = need(site.root === 'condition' ? t.conditions : t.validators?.[site.root], `condition on ${t.id}`);
  for (const i of site.path) {
    node = need(node.kind === 'group' ? node.children[i] : undefined, `branch ${site.path.join('.')} on ${t.id}`);
  }
  return node;
}

function groupAt(t: WorkflowTransitionSpec, site: ConditionSite): ConditionGroup {
  const node = nodeAt(t, site);
  if (node.kind !== 'group') throw new Error(`Cannot apply mutation: ${t.id} ${site.path.join('.')} is not a group`);
  return node;
}

function schemeOf(model: GovernanceModel, scheme: PermissionKey | 'CONFIDENTIAL'): PermissionHolderSpec[] {
  return scheme === 'CONFIDENTIAL' ? model.confidentialSecurityHolders : need(model.permissionGrants[scheme], `scheme ${scheme}`);
}

/**
 * Applies a set of mutations to a copy of the model. The outcome does not depend on their order: every
 * condition address refers to the original tree. Throws when the set would empty a condition group or
 * the security level, since an empty group means "unrestricted" and an empty level means "none in use".
 */
export function applyMutations(model: GovernanceModel, mutations: Mutation[]): GovernanceModel {
  const { users, ...rest } = model;
  // Through JSON rather than structuredClone: node identity marks edits below, so a rule object shared
  // by two branches must become two nodes.
  const out: GovernanceModel = { ...(JSON.parse(JSON.stringify(rest)) as typeof rest), users };
  const transition = (id: string) => need(out.transitions.find((t) => t.id === id), `transition ${id}`);
  const status = (id: string) => need(out.statuses.find((s) => s.id === id), `status ${id}`);

  // Resolve every address before any tree changes shape.
  const doomed = new Set<ConditionNode>();
  const operations: Array<[ConditionGroup, 'ALL' | 'ANY']> = [];
  for (const m of mutations) {
    if (m.kind === 'removeConditionBranch') doomed.add(nodeAt(transition(m.site.transitionId), m.site));
    if (m.kind === 'tightenAnyToAll') operations.push([groupAt(transition(m.site.transitionId), m.site), 'ALL']);
    if (m.kind === 'relaxAllToAny') operations.push([groupAt(transition(m.site.transitionId), m.site), 'ANY']);
  }
  for (const [group, operation] of operations) group.operation = operation;
  if (doomed.size > 0) {
    const prune = (node: ConditionNode): void => {
      if (node.kind === 'rule') return;
      const kept = node.children.filter((c) => !doomed.has(c));
      if (node.children.length > 0 && kept.length === 0) throw new Error('Cannot apply mutation: it would empty a condition group');
      node.children = kept;
      kept.forEach(prune);
    };
    for (const t of out.transitions) {
      if (t.conditions) prune(t.conditions);
      t.validators?.forEach(prune);
    }
  }

  // Guards are added in a canonical order so that equal sets give equal models.
  const guards = mutations.flatMap((m) => (m.kind === 'addGroupGuard' ? [m] : [])).sort((a, b) => (a.group < b.group ? 1 : -1));
  for (const m of mutations) {
    switch (m.kind) {
      case 'addPostFunction':
        transition(m.transitionId).postFunctions.push(m.action);
        break;
      case 'removePostFunction': {
        const t = transition(m.transitionId);
        t.postFunctions = t.postFunctions.filter((a) => a !== m.action);
        break;
      }
      case 'alignStatusOverride': {
        const s = status(m.statusId);
        // Removing the override altogether subsumes widening it.
        if (s.transitionAllowedGroupsOverride) s.transitionAllowedGroupsOverride = [...m.groups];
        break;
      }
      case 'removeStatusOverride':
        delete status(m.statusId).transitionAllowedGroupsOverride;
        break;
      case 'lockStatusEditing':
        status(m.statusId).editable = false;
        break;
      case 'removeSchemeHolder': {
        const holders = schemeOf(out, m.scheme);
        const at = holders.findIndex((h) => holderKey(h) === holderKey(m.holder));
        if (at >= 0) holders.splice(at, 1);
        if (m.scheme === 'CONFIDENTIAL' && holders.length === 0)
          throw new Error('Cannot apply mutation: it would empty the security level');
        break;
      }
      case 'grantSchemeHolder':
        schemeOf(out, m.scheme).push({ ...m.holder });
        break;
      case 'restrictConfluencePage': {
        const link = need(out.confluenceLinks.find((l) => l.pageId === m.pageId), `page ${m.pageId}`);
        link.allowedGroups = [...m.groups];
        link.anonymousAccess = false;
        break;
      }
      case 'removeGroupMembership': {
        const named = new Set(m.accountIds);
        out.users = out.users.map((u) => (named.has(u.accountId) ? { ...u, groups: u.groups.filter((g) => g !== m.group) } : u));
        break;
      }
    }
  }
  for (const m of guards) {
    const t = transition(m.transitionId);
    const rule: ConditionNode = { kind: 'rule', ruleKey: 'system:user-in-group', parameters: { groupName: m.group } };
    t.conditions = t.conditions ? { kind: 'group', operation: 'ALL', children: [t.conditions, rule] } : rule;
  }
  return out;
}
