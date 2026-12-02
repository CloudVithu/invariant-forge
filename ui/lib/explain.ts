import { GATE_CLAUSE_PREFIX, Tri, evalCondition, evalTransition, holdsPermission, securityConfigured, startsFrom, type Facts } from '../../src/engine/guardEval';
import type { Violation } from '../../src/engine/modelChecker';
import { buildQuotient } from '../../src/engine/quotient';
import { STAND_IN_ACCOUNT_ID, type GovernanceModel } from '../../src/types/governance';
import { replayPath } from './trace';

export interface GateUser {
  accountId: string;
  displayName: string;
  override: boolean;
  guard: boolean;
  permission: boolean;
  /** Opens every gate of one and the same exit. */
  all: boolean;
}

export interface ExitGates {
  statusName: string;
  override: string[] | null;
  exits: Array<{ id: string; name: string; toName: string }>;
  users: GateUser[];
  empty: boolean;
}

/** Every combination of being assignee, approver and reporter, so a closed gate is closed for good. */
function* situations(model: GovernanceModel, projectKey: string | null, statusId: string): Generator<Omit<Facts, 'user'>> {
  const secured = securityConfigured(model);
  for (let bits = 0; bits < (secured ? 64 : 32); bits++) {
    const isAssignee = (bits & 1) !== 0;
    const isApprover = (bits & 2) !== 0;
    yield {
      projectKey,
      statusId,
      isAssignee,
      isApprover,
      isReporter: (bits & 4) !== 0,
      assigneeEmpty: !isAssignee && (bits & 8) !== 0,
      approverEmpty: !isApprover && (bits & 8) !== 0,
      resolutionSet: (bits & 16) !== 0,
      securityActive: secured && (bits & 32) === 0,
    };
  }
}

/** Which of the three locks on leaving a status each user can open. Null when no transition leaves it. */
export function exitGates(model: GovernanceModel, statusId: string, projectKey: string | null): ExitGates | null {
  const status = model.statuses.find((s) => s.id === statusId);
  const exits = model.transitions.filter((t) => t.type !== 'initial' && startsFrom(t, statusId) && t.toStatusId !== statusId);
  if (!status || exits.length === 0) return null;
  const override = status.transitionAllowedGroupsOverride ?? null;
  const all = [...situations(model, projectKey, statusId)];
  const users = model.users.filter((u) => u.kind !== 'page-reader').map((user): GateUser => {
    const facts = all.map((s): Facts => ({ ...s, user }));
    return {
      accountId: user.accountId,
      displayName: user.displayName,
      override: override === null || override.some((g) => user.groups.includes(g)),
      guard: facts.some((f) => exits.some((t) => [t.conditions, ...(t.validators ?? [])].every((c) => evalCondition(model, c, f) !== Tri.FALSE))),
      permission: facts.some((f) => holdsPermission(model, 'TRANSITION_ISSUES', f)),
      all: facts.some((f) => exits.some((t) => evalTransition(model, t, f) !== Tri.FALSE)),
    };
  });
  return {
    statusName: status.name,
    override,
    exits: exits.map((t) => ({ id: t.id, name: t.name, toName: model.statuses.find((s) => s.id === t.toStatusId)?.name ?? t.toStatusId })),
    users,
    empty: users.every((u) => !u.all),
  };
}

/** Users with the same three answers, largest group last so the rare key holders are read first. */
export function gatePatterns(gates: ExitGates): Array<Pick<GateUser, 'override' | 'guard' | 'permission' | 'all'> & { names: string[] }> {
  const patterns = new Map<string, ReturnType<typeof gatePatterns>[number]>();
  for (const { override, guard, permission, all, displayName } of gates.users) {
    const key = [override, guard, permission, all].map(Number).join('');
    const known = patterns.get(key);
    if (known) known.names.push(displayName);
    else patterns.set(key, { override, guard, permission, all, names: [displayName] });
  }
  const score = (p: { override: boolean; guard: boolean }) => Number(p.override) * 2 + Number(p.guard);
  return [...patterns.values()].sort((a, b) => score(b) - score(a) || a.names.length - b.names.length);
}

/**
 * A problem about a person is found once for everybody with the same relevant access, and shows one of
 * their names. Says so, so that the name is not read as the only account concerned.
 */
export function exampleOfGroup(model: GovernanceModel, v: Violation): string | null {
  const candidate = v.replay?.candidate;
  const named = v.subject.archetypeId ? model.users.find((u) => u.accountId === candidate) : undefined;
  if (!named) return null;
  const quotient = buildQuotient(model);
  const group = quotient.archetypeOf(named.accountId)?.id;
  const others = model.users.filter((u) => u.accountId !== named.accountId && quotient.archetypeOf(u.accountId)?.id === group);
  if (others.length === 0) return named.displayName;
  const standIn = others.some((u) => u.accountId === STAND_IN_ACCOUNT_ID);
  const people = others.length - (standIn ? 1 : 0);
  const count = people === 0 ? '' : `${people} ${people === 1 ? 'other' : 'others'}`;
  const who = standIn ? (count ? `${count} and other licensed users` : 'Other licensed users') : count;
  return `Example: ${named.displayName}. ${who} ${!standIn && people === 1 ? 'has' : 'have'} the same access.`;
}

export interface Explanation {
  headline: string;
  body: string;
  gates: ExitGates | null;
}

export function whyMissed(v: Violation, model: GovernanceModel): Explanation {
  const steps = v.witness;
  const last = steps.at(-1);
  const path = replayPath(v, model);
  const candidate = v.replay?.candidate;
  const mine = (i: number) => v.replay?.moves[i]?.actor === candidate;
  const write = path.findIndex((p, i) => p.kind === 'field' && mine(i));
  const status = (id: string | undefined) => model.statuses.find((s) => s.id === id)?.name ?? 'this status';

  if (v.goal.kind === 'deadlock') {
    const gates = v.subject.statusId ? exitGates(model, v.subject.statusId, v.replay?.projectKey ?? v.projectKeys[0] ?? null) : null;
    if (!gates || !v.missedBySyntacticLinter) {
      return {
        headline: 'A missing way out is easy to see; whether work ever gets there is not',
        body: `Reaching "${status(v.subject.statusId)}" takes ${steps.length} permitted steps by different people. These settings allow every one of those steps, so work really can get stuck there.`,
        gates,
      };
    }
    const locks = gates.override ? 'Status Override, Transition Guard and Permission Scheme' : 'Transition Guard and Permission Scheme';
    return {
      headline: gates.empty ? 'The diagram shows a way out, but nobody can use it' : 'The diagram shows a way out, but nobody who gets here can use it',
      body: gates.empty
        ? `An exit is drawn from "${gates.statusName}" (${gates.exits.map((e) => `"${e.name}"`).join(', ')}), so a check that only counts arrows passes it (out-degree ${v.outDegree}). Each lock, ${locks}, opens for somebody or is open to all, but no one person can open them together: 0 of ${model.users.filter((u) => u.kind !== 'page-reader').length} users can leave.`
        : `Somebody could pass every lock in the right circumstances, but no reachable state of a work item in "${gates.statusName}" puts them in those circumstances.`,
      gates,
    };
  }

  if (v.goal.kind === 'sod' || v.goal.kind === 'escalation') {
    const who = model.users.find((u) => u.accountId === candidate)?.displayName ?? 'One person';
    const rule = v.goal.kind === 'sod' ? 'one person submitting and approving' : 'an external person approving or deploying';
    if (write >= 0) {
      const field = v.replay?.moves[write]?.kind === 'assign' ? 'assignee' : 'approver';
      return {
        headline: `Step ${write + 1} writes the ${field} field, and step ${steps.length} turns that value into authority`,
        body: `A permission table lists edit rights and approval rights separately, and both look reasonable. Only following the steps in order shows the problem: editing in "${steps[write].fromStatus}" is allowed (${steps[write].enablingClause}), and "${last?.actionLabel}" then accepts ${who} because they are ${last?.enablingClause.split('; ').filter((c) => !c.startsWith(GATE_CLAUSE_PREFIX)).at(-1)}.${
          v.teammateCanAct ? ' A different colleague could have approved, so the control looks satisfiable on paper.' : ''
        }`,
        gates: null,
      };
    }
    const first = v.goal.kind === 'sod' ? steps.find((s, i) => mine(i) && model.transitions.find((t) => t.id === s.transitionId)?.transitionClass === 'submit') : undefined;
    return {
      headline: `Each permission looks fine on its own; ${who} holding them together is the problem`,
      body: `A table that checks one permission at a time passes each one. ${first ? `${who} may "${first.actionLabel}" (${first.enablingClause}) and may "${last?.actionLabel}" (${last?.enablingClause}).` : `${who} may "${last?.actionLabel}" through: ${last?.enablingClause}.`} Catching ${rule} needs the same identity followed across all the steps, in each project's own roles.`,
      gates: null,
    };
  }

  switch (v.goal.kind) {
    case 'creationBlocked':
      return {
        headline: 'The create step is drawn, but its condition lets nobody through',
        body: 'The diagram has a first transition, so it looks complete. Testing its condition for every group of users shows that none of them can create a work item.',
        gates: null,
      };
    case 'confluence':
      return {
        headline: 'The leak is outside Jira, so a Jira permission report does not show it',
        body: `The security level on the work item is never bypassed. The same information is read from a linked Confluence page instead, because ${last?.enablingClause ?? 'its viewers include uncleared people'}. Checking each product separately passes both.`,
        gates: null,
      };
    case 'admit':
      return {
        headline: 'The security level is never edited; its membership changes by itself',
        body: `The level admits a dynamic holder (${v.goal.holder}), so "${last?.actionLabel}" hands an uncleared person access without touching any scheme. A permission table shows "${v.goal.holder}" as a harmless label, not as whoever it names at the time.`,
        gates: null,
      };
    case 'securityDrop':
      return {
        headline: 'A post function removes the protection as a side effect',
        body: `"${last?.actionLabel}" is an ordinary, permitted transition. Its post function clears the security level after ${steps.length} steps, which a permission table does not show because no permission changes.`,
        gates: null,
      };
    default:
      return {
        headline: 'Status and resolution live in different places and drift apart over a run',
        body: `After step ${steps.length}, "${last?.actionLabel}" leaves "${last?.toStatus}" with its resolution ${v.goal.kind === 'integrity' && v.goal.mode === 'resolvedActive' ? 'still set' : 'unset'}. Looking at one transition at a time misses this, because the value was decided by an earlier step${v.goal.kind === 'integrity' && v.goal.mode === 'resolvedActive' ? '' : ' or never set at all'}.`,
        gates: null,
      };
  }
}
