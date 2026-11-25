import { describe, expect, it } from 'vitest';
import { verifyGovernanceModel } from '../src/engine/modelChecker';
import { buildQuotient } from '../src/engine/quotient';
import { Tri, applyMove, evalMove, factsFor, initialIssueState, isVisible, matchesHolder, startsFrom, type IssueState, type Move } from '../src/engine/guardEval';
import { holderKey } from '../src/engine/ast';
import type { GovernanceModel } from '../src/types/governance';
import { randomModel } from './fixtures';

type Tracked = IssueState & { submitted: boolean; approved: boolean };

/** Deliberately naive: string-keyed states over the concrete population, one pass per tracked user. */
function oracle(model: GovernanceModel): Set<string> {
  const facts = new Set<string>();
  const people = model.users.map((u) => u.accountId);
  const done = (id: string) => model.statuses.find((s) => s.id === id)!.category === 'DONE';
  const bad = (s: IssueState) => (done(s.statusId) ? !s.resolutionSet : s.resolutionSet);

  const successors = (s: IssueState): Array<{ move: Move; next: IssueState }> => {
    const out: Array<{ move: Move; next: IssueState }> = [];
    for (const u of model.users) {
      const moves: Move[] = model.transitions
        .filter((t) => startsFrom(t, s.statusId))
        .map((t) => ({ kind: 'transition', actor: u.accountId, transitionId: t.id }));
      if (s.statusId !== '') {
        for (const target of people) moves.push({ kind: 'setApprover', actor: u.accountId, target });
        for (const target of [...people, null]) moves.push({ kind: 'assign', actor: u.accountId, target });
      }
      for (const move of moves)
        if (evalMove(model, u, 'P', s, move) !== Tri.FALSE) out.push({ move, next: applyMove(model, s, move) });
    }
    return out;
  };

  for (const u of model.users) {
    const start: Tracked = { ...initialIssueState(model), submitted: false, approved: false };
    const seen = new Map<string, Tracked>([[JSON.stringify(start), start]]);
    const queue = [start];
    while (queue.length) {
      const s = queue.shift()!;
      if (s.statusId !== '') {
        const f = factsFor(u, 'P', s);
        if (!u.clearedForPhiAndFinancials && s.securityActive && isVisible(model, f)) {
          for (const h of model.confidentialSecurityHolders)
            if (matchesHolder(h, f)) facts.add(`admit ${u.accountId} ${holderKey(h)}`);
        }
      }
      for (const { move, next } of successors(s)) {
        const t = move.kind === 'transition' ? model.transitions.find((x) => x.id === move.transitionId)! : null;
        const mine = move.actor === u.accountId;
        const tracked: Tracked = {
          ...next,
          submitted: s.submitted || (mine && t?.transitionClass === 'submit'),
          approved: s.approved || (mine && t?.transitionClass === 'approve'),
        };
        if (t) {
          if (mine && u.isExternalContractor && (t.transitionClass === 'approve' || t.transitionClass === 'deploy'))
            facts.add(`esc ${u.accountId} ${t.id}`);
          if (tracked.submitted && tracked.approved) facts.add(`sod ${u.accountId}`);
          if (s.securityActive && !next.securityActive) facts.add(`drop ${t.id}`);
          if (bad(next) && (s.statusId === '' || !bad(s))) facts.add(`int ${t.id}`);
        }
        const key = JSON.stringify(tracked);
        if (!seen.has(key)) {
          seen.set(key, tracked);
          queue.push(tracked);
        }
      }
    }
    if (u === model.users[0]) {
      const states = [...seen.values()].filter((s) => s.statusId !== '');
      if (states.length === 0) facts.add('creation blocked');
      const keyOf = (s: IssueState) => JSON.stringify([s.statusId, s.assignee, s.approver, s.reporter, s.resolutionSet, s.securityActive]);
      const checked = new Set<string>();
      for (const s of states) {
        if (done(s.statusId) || checked.has(keyOf(s))) continue;
        checked.add(keyOf(s));
        const local = new Map<string, IssueState>([[keyOf(s), s]]);
        const pending: IssueState[] = [s];
        let escapes = false;
        while (pending.length && !escapes) {
          for (const { next } of successors(pending.pop()!)) {
            if (next.statusId !== s.statusId) escapes = true;
            else if (!local.has(keyOf(next))) {
              local.set(keyOf(next), next);
              pending.push(next);
            }
          }
        }
        if (!escapes) facts.add(`dlk ${s.statusId}`);
      }
    }
  }
  return facts;
}

/** The checker's verdicts in the oracle's vocabulary, expanding each class to its members. */
function checkerFacts(model: GovernanceModel): Set<string> {
  const q = buildQuotient(model);
  const facts = new Set<string>();
  for (const v of verifyGovernanceModel(model).violations) {
    const members = v.replay
      ? model.users.filter((u) => q.archetypeOf(u.accountId) === q.archetypeOf(v.replay!.candidate)).map((u) => u.accountId)
      : [];
    const g = v.goal;
    if (g.kind === 'sod') members.forEach((u) => facts.add(`sod ${u}`));
    if (g.kind === 'escalation') members.forEach((u) => facts.add(`esc ${u} ${v.subject.transitionId}`));
    if (g.kind === 'admit') members.forEach((u) => facts.add(`admit ${u} ${g.holder}`));
    if (g.kind === 'securityDrop') facts.add(`drop ${v.subject.transitionId}`);
    if (g.kind === 'integrity') facts.add(`int ${v.subject.transitionId}`);
    if (g.kind === 'deadlock') facts.add(`dlk ${v.subject.statusId}`);
    if (g.kind === 'creationBlocked') facts.add('creation blocked');
  }
  return facts;
}

describe('agreement with a naive explicit-state oracle', () => {
  it('gives identical verdicts on 250 random models', () => {
    const tally = new Map<string, number>();
    let clean = 0;
    for (let seed = 0; seed < 250; seed++) {
      const model = randomModel(seed);
      const expected = oracle(model);
      expect([...checkerFacts(model)].sort(), `seed ${seed}`).toEqual([...expected].sort());
      for (const kind of new Set([...expected].map((f) => f.split(' ')[0]))) tally.set(kind, (tally.get(kind) ?? 0) + 1);
      if (expected.size === 0) clean++;
    }
    // Every verdict class, and clean models, must actually occur in the sample.
    for (const kind of ['sod', 'esc', 'admit', 'drop', 'int', 'dlk', 'creation'])
      expect(tally.get(kind) ?? 0, kind).toBeGreaterThan(5);
    expect(clean).toBeGreaterThan(0);
  }, 300_000);
});
