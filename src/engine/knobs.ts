import type {
  ConditionNode,
  GovernanceModel,
  PermissionHolderSpec,
  PermissionKey,
  PrincipalUser,
  RequiredAuthorizedPath,
  WorkflowTransitionSpec,
} from '../types/governance';
import { canonicalJson, forEachRule, holderKey, parameterList } from './ast';
import { Tri, canEditFields, describeHolder, describeRule, evalTransition, securityConfigured, startsFrom, type Facts } from './guardEval';
import { applyMutations, mutationEffect, nodeAt, type ConditionSite, type Mutation, type MutationEffect } from './mutations';
import { collectReferences, actsInJira } from './quotient';
import { exposedConfluenceGroups, quotientOf } from './witness';

/**
 * The repair vocabulary: every atomic mutation offered to the MILP, with its blast radius.
 *
 * cost = baseEditWeight + sum over projects of the weight of each required path this mutation alone breaks.
 */

export interface BrokenPath extends RequiredAuthorizedPath {
  projectKey: string;
}

export interface CandidateKnob {
  id: string;
  mutation: Mutation;
  label: string;
  effect: MutationEffect;
  /** Blanket permission-scheme revocation, the usual manual response. */
  naive: boolean;
  baseEditWeight: number;
  brokenPaths: BrokenPath[];
  cost: number;
}

const PERMISSIONS: PermissionKey[] = ['BROWSE_PROJECTS', 'EDIT_ISSUES', 'TRANSITION_ISSUES', 'ASSIGN_ISSUES'];
const MAX_MEMBERSHIP_CHANGES = 25;

/** Every dynamic situation a path holder could be in; a path is authorized if it works in one of them. */
function* situations(model: GovernanceModel, projectKey: string, statusId: string): Generator<Omit<Facts, 'user'>> {
  for (let bits = 0; bits < 32; bits++) {
    const isAssignee = (bits & 1) !== 0;
    const isApprover = (bits & 2) !== 0;
    for (const empty of isAssignee && isApprover ? [false] : [false, true]) {
      yield {
        projectKey,
        statusId,
        isAssignee,
        isApprover,
        isReporter: (bits & 4) !== 0,
        assigneeEmpty: !isAssignee && empty,
        approverEmpty: !isApprover && empty,
        resolutionSet: (bits & 8) !== 0,
        securityActive: securityConfigured(model) && (bits & 16) === 0,
      };
    }
  }
}

function groupMembers(model: GovernanceModel, group: string): PrincipalUser[] {
  return quotientOf(model).archetypes.filter((a) => actsInJira(a) && a.representative.groups.includes(group)).map((a) => a.representative);
}

/** Whether the configuration lets this user take the step in some assignment, field and security situation. */
export function canStep(model: GovernanceModel, projectKey: string, user: PrincipalUser, t: WorkflowTransitionSpec, from: string): boolean {
  for (const situation of situations(model, projectKey, from)) {
    if (evalTransition(model, t, { ...situation, user }) !== Tri.FALSE) return true;
  }
  return false;
}

/** Whether this user can make the required move in some dynamic situation; see RequiredAuthorizedPath. */
function userCanWalk(model: GovernanceModel, projectKey: string, user: PrincipalUser, { fromStatusId, toStatusId }: RequiredAuthorizedPath): boolean {
  const direct = model.transitions.filter((t) => startsFrom(t, fromStatusId) && t.toStatusId === toStatusId);
  if (direct.length > 0) return direct.some((t) => canStep(model, projectKey, user, t, fromStatusId));
  if (fromStatusId === toStatusId) {
    for (const situation of situations(model, projectKey, fromStatusId)) if (canEditFields(model, { ...situation, user })) return true;
    return false;
  }
  const seen = new Set([fromStatusId]);
  const pending = [fromStatusId];
  while (pending.length) {
    const at = pending.pop()!;
    for (const t of model.transitions) {
      if (!startsFrom(t, at) || seen.has(t.toStatusId) || !canStep(model, projectKey, user, t, at)) continue;
      if (t.toStatusId === toStatusId) return true;
      seen.add(t.toStatusId);
      pending.push(t.toStatusId);
    }
  }
  return false;
}

/** Whether some member of the group can make the required move. */
export function isPathAuthorized(model: GovernanceModel, projectKey: string, path: RequiredAuthorizedPath): boolean {
  return groupMembers(model, path.archetypeGroup).some((u) => userCanWalk(model, projectKey, u, path));
}

/**
 * Required paths lost between two versions of a model: some class of members that could walk the path
 * and is still in the group no longer can, or nobody who could walk it is left in the group.
 */
export function brokenPaths(before: GovernanceModel, after: GovernanceModel): BrokenPath[] {
  const moved = before.users === after.users ? null : new Map(after.users.map((u) => [u.accountId, u]));
  const broken: BrokenPath[] = [];
  for (const { projectKey, requiredAuthorizedPaths } of before.projects) {
    for (const path of requiredAuthorizedPaths) {
      const able = groupMembers(before, path.archetypeGroup).filter((u) => userCanWalk(before, projectKey, u, path));
      if (able.length === 0) continue;
      const staying = able.map((u) => (moved ? moved.get(u.accountId)! : u)).filter((u) => u.groups.includes(path.archetypeGroup));
      if (staying.length === 0 || staying.some((u) => !userCanWalk(after, projectKey, u, path))) broken.push({ ...path, projectKey });
    }
  }
  return broken;
}

function describeNode(node: ConditionNode): string {
  if (node.kind === 'rule') return describeRule(node);
  return `(${node.children.map(describeNode).join(node.operation === 'ANY' ? ' or ' : ' and ')})`;
}

function forEachGroup(t: WorkflowTransitionSpec, visit: (site: ConditionSite, operation: 'ALL' | 'ANY', size: number) => void): void {
  const walk = (node: ConditionNode, root: ConditionSite['root'], path: number[]): void => {
    if (node.kind === 'rule') return;
    visit({ transitionId: t.id, root, path }, node.operation, node.children.length);
    node.children.forEach((child, i) => walk(child, root, [...path, i]));
  };
  if (t.conditions) walk(t.conditions, 'condition', []);
  t.validators?.forEach((v, i) => walk(v, i, []));
}

function guardGroups(t: WorkflowTransitionSpec): string[] {
  const groups: string[] = [];
  for (const node of [t.conditions, ...(t.validators ?? [])]) {
    forEachRule(node, (r) => {
      if (r.ruleKey === 'system:user-in-group') groups.push(...parameterList(r, 'groupName'));
    });
  }
  return groups;
}

const isDynamic = (h: PermissionHolderSpec) => h.type === 'assignee' || h.type === 'reporter' || h.type === 'userCustomField';

function proposals(model: GovernanceModel): Array<{ mutation: Mutation; label: string; weight: number; naive?: boolean }> {
  const out: Array<{ mutation: Mutation; label: string; weight: number; naive?: boolean }> = [];
  const add = (mutation: Mutation, label: string, weight: number, naive = false) => out.push({ mutation, label, weight, naive });
  const statusOf = new Map(model.statuses.map((s) => [s.id, s]));
  const references = collectReferences(model);
  const q = quotientOf(model);
  const projects = Math.max(1, model.projects.length);

  const membersAreInternal = (group: string) => {
    const members = q.archetypes.filter((a) => actsInJira(a) && a.representative.groups.includes(group));
    return members.length > 0 && members.every((a) => !a.isExternalContractor);
  };
  for (const t of model.transitions) {
    forEachGroup(t, (site, operation, size) => {
      if (size < 2) return;
      if (operation === 'ANY') {
        for (let i = 0; i < size; i++) {
          const child: ConditionSite = { ...site, path: [...site.path, i] };
          add({ kind: 'removeConditionBranch', site: child }, `On "${t.name}", remove the alternative: ${describeNode(nodeAt(t, child))}`, 1);
        }
        add({ kind: 'tightenAnyToAll', site }, `On "${t.name}", require all of: ${describeNode(nodeAt(t, site))}`, 2);
      } else {
        add({ kind: 'relaxAllToAny', site }, `On "${t.name}", accept any of: ${describeNode(nodeAt(t, site))}`, 4);
      }
    });

    if (['submit', 'approve', 'deploy'].includes(t.transitionClass)) {
      const present = guardGroups(t);
      for (const group of references.groups) {
        if (!present.includes(group) && membersAreInternal(group))
          add({ kind: 'addGroupGuard', transitionId: t.id, group }, `On "${t.name}", also require membership of ${group}`, 2);
      }
    }

    const lastResolution = t.postFunctions.filter((a) => a === 'system:set-resolution' || a === 'system:clear-resolution').at(-1);
    const lastSecurity = t.postFunctions.filter((a) => a === 'system:set-security-level' || a === 'system:clear-security-level').at(-1);
    const toDone = statusOf.get(t.toStatusId)!.category === 'DONE';
    const desired = toDone ? 'system:set-resolution' : 'system:clear-resolution';
    const opposite = toDone ? 'system:clear-resolution' : 'system:set-resolution';
    if (lastResolution === opposite)
      add({ kind: 'removePostFunction', transitionId: t.id, action: opposite }, `On "${t.name}", remove post function ${opposite}`, 1);
    if (lastResolution !== desired)
      add({ kind: 'addPostFunction', transitionId: t.id, action: desired }, `On "${t.name}", add post function ${desired}`, 1);
    if (lastSecurity === 'system:clear-security-level') {
      add({ kind: 'removePostFunction', transitionId: t.id, action: 'system:clear-security-level' }, `On "${t.name}", stop clearing the security level`, 1);
    }
  }

  for (const s of model.statuses) {
    const leaving = model.transitions.filter((t) => t.type === 'directed' && startsFrom(t, s.id));
    if (s.transitionAllowedGroupsOverride) {
      const current = s.transitionAllowedGroupsOverride;
      const aligned = [...new Set([...current, ...leaving.flatMap(guardGroups)])].sort();
      if (aligned.length > current.length)
        add({ kind: 'alignStatusOverride', statusId: s.id, groups: aligned }, `On status "${s.name}", align the transition override with its outgoing guards: ${aligned.join(', ')}`, 1);
      add({ kind: 'removeStatusOverride', statusId: s.id }, `On status "${s.name}", remove the transition override`, 2);
    }
    if (s.editable) add({ kind: 'lockStatusEditing', statusId: s.id }, `Make status "${s.name}" non-editable`, 3);
  }

  for (const group of references.groups) {
    if (!q.archetypes.some((a) => actsInJira(a) && a.representative.groups.includes(group))) continue;
    const holder: PermissionHolderSpec = { type: 'group', parameter: group };
    for (const scheme of ['TRANSITION_ISSUES', 'BROWSE_PROJECTS'] as const) {
      if (!model.permissionGrants[scheme].some((h) => h.type === 'anyone' || holderKey(h) === holderKey(holder)))
        add({ kind: 'grantSchemeHolder', scheme, holder }, `Grant ${scheme} to group ${group}`, 3 * projects);
    }
    if (securityConfigured(model) && !model.confidentialSecurityHolders.some((h) => h.type === 'anyone' || holderKey(h) === holderKey(holder)))
      add({ kind: 'grantSchemeHolder', scheme: 'CONFIDENTIAL', holder }, `Add group ${group} to the security level`, 3 * projects);
  }

  for (const scheme of PERMISSIONS) {
    for (const holder of model.permissionGrants[scheme] ?? []) {
      const dynamic = isDynamic(holder);
      // A scheme edit lands on every project that shares the scheme.
      add({ kind: 'removeSchemeHolder', scheme, holder }, `Revoke ${scheme} from ${describeHolder(holder)}`, dynamic ? 3 : 5 * projects, !dynamic);
    }
  }
  if (model.confidentialSecurityHolders.length > 1) {
    for (const holder of model.confidentialSecurityHolders)
      add({ kind: 'removeSchemeHolder', scheme: 'CONFIDENTIAL', holder }, `Remove ${describeHolder(holder)} from the security level`, isDynamic(holder) ? 2 : 4);
  }

  for (const link of model.confluenceLinks) {
    if (!link.attachedToConfidentialFlow) continue;
    const exposed = new Set(exposedConfluenceGroups(model, link).map((e) => e.group));
    if (exposed.size === 0 && !link.anonymousAccess) continue;
    const groups = link.allowedGroups.filter((g) => !exposed.has(g));
    add({ kind: 'restrictConfluencePage', pageId: link.pageId, groups }, `Restrict Confluence page "${link.title}" to ${groups.join(', ') || 'no groups'}`, 1);
  }

  for (const archetype of q.archetypes) {
    if (!actsInJira(archetype) || archetype.memberCount > MAX_MEMBERSHIP_CHANGES) continue;
    const groups = references.groups.filter((g) => archetype.representative.groups.includes(g));
    if (groups.length === 0) continue;
    const accountIds = model.users.filter((u) => q.archetypeOf(u.accountId) === archetype).map((u) => u.accountId).sort();
    for (const group of groups)
      add({ kind: 'removeGroupMembership', group, accountIds }, `Remove ${accountIds.length} user(s) from group ${group}: ${accountIds.join(', ')}`, 2 + accountIds.length);
  }
  return out;
}

/**
 * Depends on the model alone, so a repair is optimal (or infeasible) over a fixed, reproducible set.
 * `checkBudget` runs before each candidate is costed and may throw to abandon the enumeration.
 */
export function enumerateKnobs(model: GovernanceModel, checkBudget: () => void = () => {}): CandidateKnob[] {
  const knobs = new Map<string, CandidateKnob>();
  for (const { mutation, label, weight, naive } of proposals(model)) {
    checkBudget();
    const id = canonicalJson(mutation);
    if (knobs.has(id)) continue;
    const broken = brokenPaths(model, applyMutations(model, [mutation]));
    knobs.set(id, {
      id,
      mutation,
      label,
      effect: mutationEffect(mutation),
      naive: naive === true,
      baseEditWeight: weight,
      brokenPaths: broken,
      cost: weight + broken.reduce((sum, p) => sum + p.weight, 0),
    });
  }
  return [...knobs.values()];
}
