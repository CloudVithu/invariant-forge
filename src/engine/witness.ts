import type { ConfluenceLinkExposureSpec, GovernanceModel, PermissionHolderSpec, PrincipalUser } from '../types/governance';
import { holderKey, relevantFields } from './ast';
import {
  Tri,
  applyMove,
  canAssign,
  canEditFields,
  evalMove,
  evalTransition,
  explainMove,
  factsFor,
  initialIssueState,
  matchesHolder,
  startsFrom,
  type Derivation,
  type IssueState,
  type Move,
} from './guardEval';
import type { Violation, WitnessStep } from './modelChecker';
import { buildQuotient, type PrincipalQuotient, actsInJira } from './quotient';

/** Groups on a page's viewer list that contain at least one uncleared user, with an example. */
export function exposedConfluenceGroups(
  model: GovernanceModel,
  link: ConfluenceLinkExposureSpec,
): Array<{ group: string; example: PrincipalUser }> {
  const exposed: Array<{ group: string; example: PrincipalUser }> = [];
  for (const group of link.allowedGroups) {
    const example = model.users.find((u) => !u.clearedForPhiAndFinancials && u.groups.includes(group));
    if (example) exposed.push({ group, example });
  }
  return exposed;
}

export interface BuiltWitness {
  steps: WitnessStep[];
  derivations: Derivation[];
  conditional: boolean;
  final: IssueState;
}

/** Re-executes an abstract path on the concrete model, recording why each step was enabled. */
export function buildWitness(
  model: GovernanceModel,
  q: PrincipalQuotient,
  candidate: PrincipalUser,
  projectKey: string | null,
  start: IssueState,
  moves: Move[],
): BuiltWitness {
  const users = new Map(model.users.map((u) => [u.accountId, u]));
  const statusName = (id: string) => model.statuses.find((s) => s.id === id)?.name ?? '(new)';
  const name = (id: string | null) => (id === null ? 'nobody' : (users.get(id)?.displayName ?? id));
  const relation = (id: string | null) => (id === null ? 'none' : id === candidate.accountId ? 'self' : `other (${name(id)})`);

  const steps: WitnessStep[] = [];
  const derivations: Derivation[] = [];
  let conditional = false;
  let submitted = false;
  let approved = false;
  let state = start;

  moves.forEach((move, i) => {
    const actor = users.get(move.actor)!;
    const explanation = explainMove(model, actor, projectKey, state, move);
    if (explanation.result === Tri.FALSE) throw new Error(`Witness step ${i + 1} does not replay on the concrete model`);
    if (explanation.result === Tri.UNKNOWN) conditional = true;
    const next = applyMove(model, state, move);
    let actionLabel: string;
    if (move.kind === 'transition') {
      const t = model.transitions.find((x) => x.id === move.transitionId)!;
      actionLabel = t.name;
      if (move.actor === candidate.accountId) {
        submitted ||= t.transitionClass === 'submit';
        approved ||= t.transitionClass === 'approve';
      }
    } else {
      const target = move.target === move.actor ? 'themselves' : name(move.target);
      actionLabel = move.kind === 'setApprover' ? `Set approver field to ${target}` : `Assign to ${target}`;
    }
    steps.push({
      stepIndex: i + 1,
      actorDisplay: actor.displayName,
      archetypeId: q.archetypeOf(move.actor)?.id ?? '',
      actionLabel,
      transitionId: move.kind === 'transition' ? move.transitionId : null,
      fromStatus: statusName(state.statusId),
      toStatus: statusName(next.statusId),
      enablingClause: explanation.clause,
      stateSummary: [
        `status=${statusName(next.statusId)}`,
        `assignee=${relation(next.assignee)}`,
        `approver=${relation(next.approver)}`,
        `resolution=${next.resolutionSet ? 'set' : 'unset'}`,
        `confidential=${next.securityActive ? 'on' : 'off'}`,
        `submitted=${submitted}`,
        `approved=${approved}`,
      ].join('; '),
    });
    derivations.push(explanation.derivation);
    state = next;
  });
  return { steps, derivations, conditional, final: state };
}

const quotientCache = new WeakMap<GovernanceModel, PrincipalQuotient>();

/** Quotient of a model that will not be mutated afterwards. */
export function quotientOf(model: GovernanceModel): PrincipalQuotient {
  let q = quotientCache.get(model);
  if (!q) quotientCache.set(model, (q = buildQuotient(model)));
  return q;
}

/** Whether no sequence of field edits and same-status transitions from `state` lets anyone leave the status. */
export function isStuck(model: GovernanceModel, projectKey: string | null, state: IssueState): boolean {
  const users = new Map<string, PrincipalUser>();
  for (const a of quotientOf(model).archetypes.filter(actsInJira)) for (const u of a.sampleMembers) users.set(u.accountId, u);
  for (const u of model.users) {
    if (u.accountId === state.assignee || u.accountId === state.approver || u.accountId === state.reporter) users.set(u.accountId, u);
  }
  const actors = [...users.values()];
  const relevant = relevantFields(model);
  const outgoing = model.transitions.filter((t) => t.type !== 'initial' && startsFrom(t, state.statusId));
  const keyOf = (s: IssueState) => `${s.assignee}|${s.approver}|${s.reporter}|${s.resolutionSet}|${s.securityActive}`;

  const seen = new Set([keyOf(state)]);
  const pending = [state];
  const push = (next: IssueState) => {
    const key = keyOf(next);
    if (!seen.has(key)) {
      seen.add(key);
      pending.push(next);
    }
  };
  while (pending.length) {
    const s = pending.pop()!;
    const facts = actors.map((u) => factsFor(u, projectKey, s));
    for (const f of facts) {
      for (const t of outgoing) {
        if (evalTransition(model, t, f) === Tri.FALSE) continue;
        if (t.toStatusId !== state.statusId) return false;
        push(applyMove(model, s, { kind: 'transition', actor: f.user.accountId, transitionId: t.id }));
      }
    }
    if (relevant.approver && facts.some((f) => canEditFields(model, f))) {
      for (const u of actors) push({ ...s, approver: u.accountId });
    }
    if (relevant.assignee && facts.some((f) => canAssign(model, f))) {
      push({ ...s, assignee: null });
      for (const u of actors) push({ ...s, assignee: u.accountId });
    }
  }
  return true;
}

export function creationBlocked(model: GovernanceModel, projectKey: string | null): boolean {
  const start = initialIssueState(model);
  const initial = model.transitions.filter((t) => t.type === 'initial');
  return (
    initial.length > 0 &&
    quotientOf(model).archetypes.filter(actsInJira).every((a) =>
      initial.every((t) => evalTransition(model, t, factsFor(a.representative, projectKey, start)) === Tri.FALSE),
    )
  );
}

export interface TraceReplay {
  before: IssueState;
  after: IssueState;
  submitted: boolean;
  approved: boolean;
}

/** Replays a violation's trace along its recorded derivations; null when any step is no longer enabled. */
export function replayTrace(model: GovernanceModel, v: Violation): TraceReplay | null {
  const { replay } = v;
  if (!replay) return null;
  let after = replay.start.statusId === '' ? initialIssueState(model) : replay.start;
  const result: TraceReplay = { before: after, after, submitted: false, approved: false };
  for (let i = 0; i < replay.moves.length; i++) {
    const move = replay.moves[i];
    const actor = model.users.find((u) => u.accountId === move.actor);
    if (!actor || evalMove(model, actor, replay.projectKey, after, move, replay.derivations[i]) === Tri.FALSE) return null;
    if (move.kind === 'transition' && move.actor === replay.candidate) {
      const { transitionClass } = model.transitions.find((t) => t.id === move.transitionId)!;
      result.submitted ||= transitionClass === 'submit';
      result.approved ||= transitionClass === 'approve';
    }
    result.before = after;
    after = applyMove(model, after, move);
  }
  result.after = after;
  return result;
}

/** Whether this exact violation, along this exact trace and derivation, is still present in `model`. */
export function violationPersists(model: GovernanceModel, v: Violation): boolean {
  const goal = v.goal;
  if (goal.kind === 'confluence') {
    const link = model.confluenceLinks.find((l) => l.pageId === v.subject.pageId);
    return !!link && link.attachedToConfidentialFlow && (link.anonymousAccess || exposedConfluenceGroups(model, link).length > 0);
  }
  if (goal.kind === 'creationBlocked') return creationBlocked(model, v.projectKeys[0] ?? null);

  const trace = replayTrace(model, v);
  if (!trace) return false;
  const { projectKey, candidate } = v.replay!;
  const user = model.users.find((u) => u.accountId === candidate)!;
  const categoryOf = (id: string) => model.statuses.find((s) => s.id === id)?.category;
  switch (goal.kind) {
    case 'sod':
      return trace.submitted && trace.approved;
    case 'escalation':
      return user.isExternalContractor === true;
    case 'securityDrop':
      return trace.before.securityActive && !trace.after.securityActive;
    case 'integrity':
      return goal.mode === 'unresolvedDone'
        ? categoryOf(trace.after.statusId) === 'DONE' && !trace.after.resolutionSet
        : categoryOf(trace.after.statusId) !== 'DONE' && trace.after.resolutionSet;
    case 'admit': {
      const f = factsFor(user, projectKey, trace.after);
      const uses = (holders: PermissionHolderSpec[], key: string) => holders.some((h) => holderKey(h) === key && matchesHolder(h, f));
      return (
        trace.after.securityActive &&
        !user.clearedForPhiAndFinancials &&
        uses(model.confidentialSecurityHolders, goal.holder) &&
        uses(model.permissionGrants.BROWSE_PROJECTS, goal.browse)
      );
    }
    case 'deadlock':
      return isStuck(model, projectKey, trace.after);
  }
}
