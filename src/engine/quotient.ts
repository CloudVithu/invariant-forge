import type { GovernanceModel, PrincipalUser } from '../types/governance';
import { allHolders, allRules, parameterList } from './ast';

/**
 * Exact bisimulation quotient of the user population.
 *
 * A guard can observe a user only through (1) membership in a group the model names, (2) a role the
 * model names, held in one of the model's projects, (3) being a specific account the model names,
 * (4) the contractor and clearance flags, and (5) the dynamic relations assignee, approver and
 * reporter, which the model checker tracks in its state. Two users with equal (1)-(4) are therefore
 * interchangeable: swapping them in any run gives another valid run. Signatures encode exactly (1)-(4).
 */

export interface ModelReferences {
  groups: string[];
  roles: string[];
  accountIds: string[];
}

export interface ActorArchetype {
  id: string;
  /** Bit string over the referenced groups, (project, role) pairs, accounts and flags. */
  sig: string;
  memberCount: number;
  /** Lexicographically smallest member, so the choice does not depend on input order. */
  representative: PrincipalUser;
  /** Up to three smallest members: enough distinct people for the assignee, approver and reporter. */
  sampleMembers: PrincipalUser[];
  isExternalContractor: boolean;
  clearedForPhiAndFinancials: boolean;
}

export interface PrincipalQuotient {
  archetypes: ActorArchetype[];
  references: ModelReferences;
  archetypeOf(accountId: string): ActorArchetype | undefined;
}

const SAMPLE_SIZE = 3;

export function collectReferences(model: GovernanceModel): ModelReferences {
  const groups = new Set<string>();
  const roles = new Set<string>();
  const accountIds = new Set<string>();

  for (const holder of allHolders(model)) {
    if (holder.parameter === undefined) continue;
    if (holder.type === 'group') groups.add(holder.parameter);
    if (holder.type === 'projectRole') roles.add(holder.parameter);
    if (holder.type === 'user') accountIds.add(holder.parameter);
  }
  for (const rule of allRules(model)) {
    if (rule.ruleKey === 'system:user-in-group') parameterList(rule, 'groupName').forEach((g) => groups.add(g));
    if (rule.ruleKey === 'system:user-in-project-role') parameterList(rule, 'roleKey').forEach((r) => roles.add(r));
    if (rule.ruleKey === 'system:user-is-account') parameterList(rule, 'accountId').forEach((a) => accountIds.add(a));
  }
  for (const s of model.statuses) s.transitionAllowedGroupsOverride?.forEach((g) => groups.add(g));
  for (const p of model.projects) p.requiredAuthorizedPaths.forEach((path) => groups.add(path.archetypeGroup));
  for (const link of model.confluenceLinks) link.allowedGroups.forEach((g) => groups.add(g));

  const sorted = (s: Set<string>) => [...s].sort();
  return { groups: sorted(groups), roles: sorted(roles), accountIds: sorted(accountIds) };
}

export function buildQuotient(model: GovernanceModel): PrincipalQuotient {
  const references = collectReferences(model);

  let width = 0;
  const groupBit = new Map(references.groups.map((g) => [g, width++]));
  const roleBit = new Map<string, Map<string, number>>();
  if (references.roles.length > 0) {
    for (const p of model.projects) {
      if (!roleBit.has(p.projectKey)) roleBit.set(p.projectKey, new Map(references.roles.map((r) => [r, width++])));
    }
  }
  const accountBit = new Map(references.accountIds.map((a) => [a, width++]));
  const contractorBit = width++;
  const clearedBit = width++;
  // Added only where something needs them, so a model of people alone keeps the signatures it had.
  const appBit = model.users.some((u) => u.kind === 'app') ? width++ : -1;
  const readerBit = model.users.some((u) => u.kind === 'page-reader') ? width++ : -1;

  const bits = new Uint8Array(width);
  const classes = new Map<string, { members: number; samples: PrincipalUser[] }>();
  const sigOf = new Map<string, string>();

  for (const user of model.users) {
    bits.fill(0);
    for (const g of user.groups) {
      const bit = groupBit.get(g);
      if (bit !== undefined) bits[bit] = 1;
    }
    for (const [projectKey, roleBits] of roleBit) {
      for (const role of user.projectRoles[projectKey] ?? []) {
        const bit = roleBits.get(role);
        if (bit !== undefined) bits[bit] = 1;
      }
    }
    const own = accountBit.get(user.accountId);
    if (own !== undefined) bits[own] = 1;
    if (user.isExternalContractor) bits[contractorBit] = 1;
    if (user.clearedForPhiAndFinancials) bits[clearedBit] = 1;
    if (user.kind === 'app') bits[appBit] = 1;
    if (user.kind === 'page-reader') bits[readerBit] = 1;

    const sig = bits.join('');
    sigOf.set(user.accountId, sig);
    const entry = classes.get(sig);
    if (!entry) classes.set(sig, { members: 1, samples: [user] });
    else {
      entry.members++;
      const { samples } = entry;
      if (samples.length < SAMPLE_SIZE || user.accountId < samples[samples.length - 1].accountId) {
        samples.push(user);
        samples.sort((a, b) => (a.accountId < b.accountId ? -1 : 1));
        if (samples.length > SAMPLE_SIZE) samples.pop();
      }
    }
  }

  const bySig = new Map<string, ActorArchetype>();
  const archetypes = [...classes.keys()].sort().map((sig, index) => {
    const { members, samples } = classes.get(sig)!;
    const representative = samples[0];
    const archetype: ActorArchetype = {
      id: `A${index + 1}`,
      sig,
      memberCount: members,
      representative,
      sampleMembers: samples,
      isExternalContractor: representative.isExternalContractor === true,
      clearedForPhiAndFinancials: representative.clearedForPhiAndFinancials === true,
    };
    bySig.set(sig, archetype);
    return archetype;
  });

  return {
    archetypes,
    references,
    archetypeOf: (accountId) => bySig.get(sigOf.get(accountId) ?? ''),
  };
}

/** Whether this class takes any part in Jira: everybody but those listed only as readers of a linked page. */
export const actsInJira = (a: ActorArchetype): boolean => a.representative.kind !== 'page-reader';

/**
 * Whether somebody other than one given member of `actor` can act: a second member of the same class,
 * or any member of another class, for which `satisfies` holds.
 */
export function canTeammateAct(
  archetypes: ActorArchetype[],
  actor: ActorArchetype,
  satisfies: (candidate: ActorArchetype) => boolean,
): boolean {
  return archetypes.some((a) => (a.sig === actor.sig ? a.memberCount >= 2 : true) && satisfies(a));
}
