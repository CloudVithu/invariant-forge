import { startsFrom } from '../engine/guardEval';
import type { GovernanceModel, WorkflowTransitionSpec } from '../types/governance';

/**
 * Instance-level segregation of duties, read from one issue's real status history. The model checker
 * proves what the configuration allows; this decides what this person already did on this issue.
 */

export interface StatusChange {
  authorAccountId: string;
  authorDisplayName: string;
  fromStatusId: string;
  toStatusId: string;
  at: string;
}

export interface IssueHistory {
  creatorAccountId: string | null;
  statusId: string | null;
  /** Oldest first. */
  statusChanges: StatusChange[];
  /** False when part of the history could not be read. */
  complete: boolean;
}

export interface AuthorAction {
  accountId: string;
  displayName: string;
  transitionName: string;
  fromStatusId: string;
  toStatusId: string;
  at: string;
}

export interface Authorship {
  creatorAccountId: string | null;
  /** Submissions since the last rejection or reopen. */
  currentSubmitters: AuthorAction[];
  /** Every submission ever made on the issue. */
  allSubmitters: AuthorAction[];
  /**
   * Empty when the latest move is a recognised submission. Otherwise the moves since the last
   * submission, rejection or reopen (or that rejection or reopen itself, when nothing followed it).
   */
  unexplainedMoves: AuthorAction[];
  /** True when a move since the last rejection or reopen records no author. */
  authorMissing: boolean;
  /** False when the issue has never changed status. */
  everMoved: boolean;
}

const REJECTION_NAME = /reject|decline|disapprov|return|send back|rework|request changes/i;
const APPROVAL_STATUS = /approved|signed|sign[ -]?off complete|authori[sz]ed|certified/i;

export const matchingTransitions = (model: GovernanceModel, fromStatusId: string, toStatusId: string): WorkflowTransitionSpec[] =>
  model.transitions.filter((t) => t.type !== 'initial' && t.toStatusId === toStatusId && startsFrom(t, fromStatusId));

const isReset = (t: WorkflowTransitionSpec) => t.transitionClass === 'reopen' || (t.transitionClass === 'standard' && REJECTION_NAME.test(t.name));

export function analyzeAuthorship(history: IssueHistory, model: GovernanceModel): Authorship {
  const all: AuthorAction[] = [];
  let current: AuthorAction[] = [];
  /** Moves after the latest submission, rejection or reopen. */
  let since: AuthorAction[] = [];
  let latest: AuthorAction | null = null;
  let latestSubmits = false;
  let authorMissing = false;
  for (const change of history.statusChanges) {
    const candidates = matchingTransitions(model, change.fromStatusId, change.toStatusId);
    // When several transitions join the same statuses, assume the reading that restricts more.
    const submit = candidates.find((t) => t.transitionClass === 'submit');
    const action: AuthorAction = {
      accountId: change.authorAccountId,
      displayName: change.authorDisplayName,
      transitionName: submit?.name ?? candidates[0]?.name ?? 'a move that is not in the scanned workflow',
      fromStatusId: change.fromStatusId,
      toStatusId: change.toStatusId,
      at: change.at,
    };
    latest = action;
    latestSubmits = submit !== undefined;
    const reset = !submit && candidates.length > 0 && candidates.every(isReset);
    if (reset) {
      current = [];
      authorMissing = false;
    }
    authorMissing ||= !action.accountId;
    if (submit) {
      all.push(action);
      current.push(action);
    }
    if (submit || reset) since = [];
    else since.push(action);
  }
  return {
    creatorAccountId: history.creatorAccountId,
    currentSubmitters: current,
    allSubmitters: all,
    unexplainedMoves: latestSubmits || !latest ? [] : since.length ? since : [latest],
    authorMissing,
    everMoved: latest !== null,
  };
}

/** Whether this pending move is an approval or sign-off. */
export function isApprovalStep(model: GovernanceModel, pending: WorkflowTransitionSpec[]): boolean {
  if (pending.some((t) => t.transitionClass === 'approve')) return true;
  return pending.some((t) => {
    if (t.transitionClass !== 'standard' || REJECTION_NAME.test(t.name)) return false;
    return APPROVAL_STATUS.test(model.statuses.find((s) => s.id === t.toStatusId)?.name ?? '');
  });
}

/** An instant for people to read, in UTC. Jira writes offsets without a colon, such as +0000. */
export function formatInstant(at: string): string {
  if (!at) return 'an unknown time';
  const date = new Date(at.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(date.getTime()) ? at : `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** The reason `accountId` may not approve this issue, or null when its history does not forbid it. */
export function selfApprovalReason(model: GovernanceModel, authorship: Authorship, accountId: string, issueKey: string): string | null {
  const statusName = (id: string) => model.statuses.find((s) => s.id === id)?.name ?? id;
  const cite = (a: AuthorAction) => `"${a.transitionName}" (${statusName(a.fromStatusId)} -> ${statusName(a.toStatusId)}, ${formatInstant(a.at)})`;
  const blocked = (why: string) => `INV-SOD-01 (runtime changelog): ${why}`;
  const own = authorship.currentSubmitters.find((a) => a.accountId === accountId);
  if (own) {
    return blocked(`on ${issueKey} you performed ${cite(own)} since the last rejection or reopen, so you cannot also approve it.`);
  }
  if (authorship.authorMissing) {
    return blocked(`a status change on ${issueKey} since the last rejection or reopen has no recorded author, so self-approval cannot be ruled out.`);
  }
  if (authorship.creatorAccountId === accountId) {
    const earlier = authorship.allSubmitters.find((a) => a.accountId === accountId);
    if (earlier) return blocked(`you created ${issueKey} and performed ${cite(earlier)}, so you remain its author and cannot approve it.`);
    if (authorship.allSubmitters.length === 0) return blocked(`you created ${issueKey} and nobody else submitted it, so you cannot approve your own work.`);
  }
  // A submission only covers the route it took. Whoever put the issue back in front of an approver by
  // some other route may be its author under a name this app does not recognise.
  const moved = authorship.unexplainedMoves.find((a) => a.accountId === accountId);
  if (moved) {
    return blocked(
      `the latest move on ${issueKey} was not recognised as a submission, and you performed ${cite(moved)}, so self-approval cannot be ruled out. Somebody who has not moved it since can approve.`,
    );
  }
  if (!authorship.everMoved && !authorship.creatorAccountId) {
    return blocked(`neither a submission nor the creator of ${issueKey} is recorded, so self-approval cannot be ruled out.`);
  }
  return null;
}
