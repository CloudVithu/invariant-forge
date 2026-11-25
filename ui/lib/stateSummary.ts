import { initialIssueState, type IssueState } from '../../src/engine/guardEval';
import type { Violation } from '../../src/engine/modelChecker';
import type { GovernanceModel } from '../../src/types/governance';

export const REGISTER_KEYS = ['status', 'assignee', 'approver', 'resolution', 'confidential', 'submitted', 'approved'] as const;
export type RegisterKey = (typeof REGISTER_KEYS)[number];
export type RegisterValues = Record<RegisterKey, string>;

export type ParsedSummary =
  | { kind: 'issue'; values: RegisterValues }
  | { kind: 'page'; allowedGroups: string[]; anonymousAccess: boolean };

// Anchored on the closed vocabularies at the end, so free text in names cannot shift a field.
const RELATION = String.raw`none|self|other \(.*\)`;
const ISSUE = new RegExp(
  `^status=(.*?); assignee=(${RELATION}); approver=(${RELATION}); resolution=(set|unset); confidential=(on|off); submitted=(true|false); approved=(true|false)$`,
  's',
);
const PAGE = /^allowedGroups=\[(.*)\]; anonymousAccess=(true|false)$/s;

/** Reads WitnessStep.stateSummary as the engine writes it; null when it is something else. */
export function parseStateSummary(summary: string): ParsedSummary | null {
  const issue = ISSUE.exec(summary);
  if (issue) return { kind: 'issue', values: Object.fromEntries(REGISTER_KEYS.map((k, i) => [k, issue[i + 1]])) as RegisterValues };
  const page = PAGE.exec(summary);
  if (page) return { kind: 'page', allowedGroups: page[1] ? page[1].split(', ') : [], anonymousAccess: page[2] === 'true' };
  return null;
}

export interface RegisterCell {
  key: RegisterKey;
  value: string;
  changed: boolean;
}

function startValues(model: GovernanceModel, start: IssueState, candidate: string): RegisterValues {
  const relation = (id: string | null) =>
    id === null ? 'none' : id === candidate ? 'self' : `other (${model.users.find((u) => u.accountId === id)?.displayName ?? id})`;
  return {
    status: model.statuses.find((s) => s.id === start.statusId)?.name ?? '(new)',
    assignee: relation(start.assignee),
    approver: relation(start.approver),
    resolution: start.resolutionSet ? 'set' : 'unset',
    confidential: start.securityActive ? 'on' : 'off',
    submitted: 'false',
    approved: 'false',
  };
}

/** The state after each step, with the variables that step changed. Empty for findings without an issue run. */
export function registerTimeline(violation: Violation, model: GovernanceModel): RegisterCell[][] {
  const parsed = violation.witness.map((s) => parseStateSummary(s.stateSummary));
  if (parsed.length === 0 || parsed.some((p) => p?.kind !== 'issue')) return [];
  let before = startValues(model, violation.replay?.start ?? initialIssueState(model), violation.replay?.candidate ?? '');
  return parsed.map((p) => {
    const after = (p as Extract<ParsedSummary, { kind: 'issue' }>).values;
    const cells = REGISTER_KEYS.map((key) => ({ key, value: after[key], changed: after[key] !== before[key] }));
    before = after;
    return cells;
  });
}
