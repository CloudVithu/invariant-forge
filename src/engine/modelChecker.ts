import { createHash } from 'node:crypto';
import type { GovernanceModel, PrincipalUser, WorkflowTransitionSpec } from '../types/governance';
import { allRules, canonicalJson, forEachRule, holderKey, relevantFields, type Relevance } from './ast';
import {
  Tri,
  canAssign,
  canEditFields,
  carriesRuntimeGate,
  evalTransition,
  initialIssueState,
  isUndecidableRule,
  isVisible,
  matchesHolder,
  progressOf,
  securityConfigured,
  startsFrom,
  type Derivation,
  type Facts,
  type IssueState,
  type Move,
} from './guardEval';
import { buildQuotient, canTeammateAct, type ActorArchetype, type PrincipalQuotient, actsInJira } from './quotient';
import { buildWitness, exposedConfluenceGroups } from './witness';

/**
 * Symbolic model checker for the product of workflow, permissions and issue security.
 *
 * For one candidate user u, the product state is (status, assignee, approver, reporter, resolutionSet,
 * securityActive, actorSubmitted, actorApproved). Every colleague of u is represented by members of the
 * quotient classes, and the last two flags follow u alone, so u acting twice is never confused with u
 * and a colleague acting once each. Field dimensions that no guard reads are dropped.
 *
 * Why a few representatives suffice: guards only ever gain truth from being the assignee, approver or
 * reporter, so in any run a colleague can be replaced throughout by another member of the same class.
 * Reachability therefore needs one representative per class. Deadlock also needs the people named in
 * the assignee, approver and reporter fields to stay distinct, hence up to two colleagues from u's class.
 *
 * Threat model: u may do anything the configuration allows, colleagues may take any enabled transition,
 * and anyone entitled to edit or assign may name anyone. A proof holds against all of that.
 */

export type InvariantId = 'INV-SOD-01' | 'INV-ESC-02' | 'INV-DLK-03' | 'INV-PHI-04' | 'INV-INT-05';

export const CHECKED_INVARIANTS: InvariantId[] = ['INV-SOD-01', 'INV-ESC-02', 'INV-DLK-03', 'INV-PHI-04', 'INV-INT-05'];

export interface WitnessStep {
  stepIndex: number;
  actorDisplay: string;
  archetypeId: string;
  actionLabel: string;
  /** Null for field edits and Confluence views. */
  transitionId: string | null;
  fromStatus: string;
  toStatus: string;
  enablingClause: string;
  stateSummary: string;
}

/** What a violation asserts about its final step or state; enough to re-check it on another model. */
export type ViolationGoal =
  | { kind: 'sod' }
  | { kind: 'escalation' }
  | { kind: 'deadlock' }
  | { kind: 'creationBlocked' }
  | { kind: 'securityDrop' }
  | { kind: 'admit'; holder: string; browse: string }
  | { kind: 'integrity'; mode: 'unresolvedDone' | 'resolvedActive' }
  | { kind: 'confluence' };

export interface ReplayRecord {
  candidate: string;
  projectKey: string | null;
  start: IssueState;
  moves: Move[];
  derivations: Derivation[];
}

export interface Violation {
  /** Stable identity: same defect, same key. */
  key: string;
  invariant: InvariantId;
  title: string;
  description: string;
  goal: ViolationGoal;
  subject: { archetypeId?: string; statusId?: string; transitionId?: string; pageId?: string };
  projectKeys: string[];
  /** True when the trace passes through a rule the engine cannot decide. */
  conditional: boolean;
  witness: WitnessStep[];
  /** Absent for static findings (Confluence, blocked creation). */
  replay?: ReplayRecord;
  /** DLK-03 only. */
  outDegree?: number;
  missedBySyntacticLinter?: boolean;
  /** SOD-01 only: whether somebody else could have performed the approval. */
  teammateCanAct?: boolean;
}

export type WarningCode =
  | 'UNDECIDABLE_RULE'
  | 'PROGRESS_UNDECIDABLE'
  | 'VACUOUS_APPROVAL'
  | 'UNLISTED_CONFLUENCE_VIEWERS'
  | 'MULTIPLE_WORKFLOWS'
  | 'STATE_LIMIT'
  | 'INPUT_GAP'
  /** Informational: which app accounts were not reported as people. */
  | 'APPS_NOT_REPORTED'
  /** Informational: which transitions carry this app's validator. */
  | 'RUNTIME_GATE';

export interface VerificationWarning {
  code: WarningCode;
  message: string;
}

export interface ProofCertificate {
  algorithm: 'SHA-256';
  verdict: 'UNSAT';
  digest: string;
  /**
   * 'modulo-opaque-rules' when the model contains undecidable rules. Safety invariants are then still
   * over-approximated, but absence of deadlock is not established for statuses that depend on them.
   * The same value marks a live scan with non-blocking input gaps (see the INPUT_GAP warnings), and any
   * PROGRESS_UNDECIDABLE finding, including progress that only this app's own validator stands in.
   */
  soundness: 'exact' | 'modulo-opaque-rules';
  checkedInvariants: InvariantId[];
  quotientClassCount: number;
  exploredProductStates: number;
}

/** A check that holds without having been tested: there was nothing to apply it to, or it rests on an assumption. */
export interface UntestedCheck {
  invariant: InvariantId;
  reason: string;
}

export interface VerificationResult {
  modelId: string;
  violations: Violation[];
  /** Empty when the search did not finish, because what can be reached is then unknown. */
  emptyChecks: UntestedCheck[];
  /** Checks whose clean result only repeats something the scan assumed. Also empty for an unfinished search. */
  assumedChecks: UntestedCheck[];
  warnings: VerificationWarning[];
  certificate: ProofCertificate | null;
  /** False when the state limit stopped the search; no certificate is issued then. */
  complete: boolean;
  quotientClassCount: number;
  exploredProductStates: number;
  /** Per project, statuses some run can reach. */
  reachableStatusIds: Record<string, string[]>;
  runtimeMs: number;
}

export interface VerifyOptions {
  /** 'all' checks every user as a candidate instead of one per class. */
  candidates?: 'quotient' | 'all';
  /** 'all' lets every other user act as a colleague instead of class representatives. */
  environment?: 'quotient' | 'all';
  /** Upper bound on explored product states over the whole run. */
  maxStates?: number;
  /** performance.now() value after which the search is abandoned, exactly like the state limit. */
  deadline?: number;
}

const DEFAULT_MAX_STATES = 3_000_000;

export function validateModel(model: GovernanceModel): void {
  const problems: string[] = [];
  const unique = (what: string, ids: string[]) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) problems.push(`duplicate ${what} ${id}`);
      seen.add(id);
    }
  };
  if (model.users.length === 0) problems.push('no users');
  if (model.statuses.length === 0) problems.push('no statuses');
  unique('account', model.users.map((u) => u.accountId));
  unique('status', model.statuses.map((s) => s.id));
  unique('transition', model.transitions.map((t) => t.id));
  unique('project', model.projects.map((p) => p.projectKey));
  const known = new Set(model.statuses.map((s) => s.id));
  for (const t of model.transitions) {
    if (!known.has(t.toStatusId)) problems.push(`transition ${t.id} targets unknown status ${t.toStatusId}`);
    if (t.type === 'directed') {
      for (const from of t.fromStatusIds)
        if (!known.has(from)) problems.push(`transition ${t.id} starts from unknown status ${from}`);
    }
  }
  if (problems.length) throw new Error(`Invalid governance model: ${problems.join('; ')}`);
}

/** Transitions to a different status, counted the way a syntactic linter would. */
export function outDegree(model: GovernanceModel, statusId: string): number {
  return model.transitions.filter((t) => startsFrom(t, statusId) && t.toStatusId !== statusId).length;
}

/** Projects whose role assignments are indistinguishable to every class share one exploration. */
function projectContexts(model: GovernanceModel, q: PrincipalQuotient): Array<{ projectKey: string | null; projectKeys: string[] }> {
  if (model.projects.length === 0) return [{ projectKey: null, projectKeys: [] }];
  const bySignature = new Map<string, string[]>();
  for (const { projectKey } of model.projects) {
    const signature = q.archetypes
      .map((a) => q.references.roles.map((r) => (a.representative.projectRoles[projectKey]?.includes(r) ? 1 : 0)).join(''))
      .join('|');
    const keys = bySignature.get(signature);
    if (keys) keys.push(projectKey);
    else bySignature.set(signature, [projectKey]);
  }
  return [...bySignature.values()].map((keys) => ({ projectKey: keys[0], projectKeys: keys }));
}

interface Finding {
  key: string;
  invariant: InvariantId;
  title: string;
  description: string;
  goal: ViolationGoal;
  subject: Violation['subject'];
}

/** Colleagues who may act alongside the candidate; see the module comment for why these suffice. */
function colleaguesOf(q: PrincipalQuotient, own: ActorArchetype, candidate: PrincipalUser, r: Relevance): PrincipalUser[] {
  const distinct = Number(r.assignee) + Number(r.approver) + Number(r.reporter);
  const ownNeeded = Math.max(1, distinct - 1);
  const colleagues: PrincipalUser[] = [];
  for (const a of q.archetypes) {
    if (!actsInJira(a)) continue;
    if (a.sig !== own.sig) colleagues.push(a.representative);
    else colleagues.push(...a.sampleMembers.filter((u) => u.accountId !== candidate.accountId).slice(0, ownNeeded));
  }
  return colleagues;
}

/** Approving and deploying are the steps INV-ESC-02 keeps external people out of. */
export const isPrivilegedStep = (t: WorkflowTransitionSpec): boolean => t.transitionClass === 'approve' || t.transitionClass === 'deploy';
export const escalationDescription = (t: WorkflowTransitionSpec): string => `An external contractor can execute ${t.transitionClass} transition "${t.name}".`;

const APP_NAMES_SHOWN = 12;

function appsNote(model: GovernanceModel): string | null {
  const names = model.users.filter((u) => u.kind === 'app').map((u) => u.displayName).sort();
  if (names.length === 0) return null;
  const shown = names.slice(0, APP_NAMES_SHOWN).join(', ') + (names.length > APP_NAMES_SHOWN ? ` and ${names.length - APP_NAMES_SHOWN} more` : '');
  const one = names.length === 1;
  return (
    `${names.length} app account${one ? ' has' : 's have'} access here (${shown}). ${one ? 'It counts' : 'They count'} when checking whether work can move, ` +
    `but ${one ? 'is' : 'are'} not reported as people who could break a rule. Whether an app's own automation could misuse a step is not checked.`
  );
}

/** Deadlock and resolution always have statuses to apply to; the other three need something specific. */
function emptyChecksOf(model: GovernanceModel, fired: Set<string>, violations: Violation[]): UntestedCheck[] {
  const canTake = (matches: (t: WorkflowTransitionSpec) => boolean) => model.transitions.some((t) => fired.has(t.id) && matches(t));
  const empty: UntestedCheck[] = [];
  const submits = canTake((t) => t.transitionClass === 'submit');
  const approves = canTake((t) => t.transitionClass === 'approve');
  if (!submits || !approves) {
    const missing = [...(submits ? [] : ['as a submission']), ...(approves ? [] : ['as an approval'])].join(' or ');
    empty.push({ invariant: 'INV-SOD-01', reason: `No step the app recognises ${missing} can be taken.` });
  }
  if (!canTake(isPrivilegedStep)) {
    empty.push({ invariant: 'INV-ESC-02', reason: 'No step the app recognises as an approval or deployment can be taken.' });
  } else if (!model.users.some((u) => u.isExternalContractor && !u.kind)) {
    empty.push({ invariant: 'INV-ESC-02', reason: 'Nobody read into this model is identified as external.' });
  }
  if (!securityConfigured(model) && !model.confluenceLinks.some((l) => l.attachedToConfidentialFlow)) {
    empty.push({ invariant: 'INV-PHI-04', reason: 'This model has no confidential security level and no confidential linked page.' });
  }
  return empty.filter((e) => !violations.some((v) => v.invariant === e.invariant));
}

/** Where the scan had to assume how resolution is set, finding it consistent shows nothing about the site. */
function assumedChecksOf(model: GovernanceModel, violations: Violation[]): UntestedCheck[] {
  const assumed = model.inputGaps?.some((g) => g.code === 'TEAM_MANAGED_RESOLUTION') === true;
  if (!assumed || violations.some((v) => v.invariant === 'INV-INT-05')) return [];
  const reason =
    'The app did not read how this team-managed workflow sets resolution. It assumes it is set on entering a Done status and cleared on leaving it.';
  return [{ invariant: 'INV-INT-05', reason }];
}

/** One breadth-first exploration of the product automaton for one candidate in one project context. */
class Exploration {
  readonly firedTransitions = new Set<string>();
  readonly undecidableProgress = new Set<string>();
  /** Set when issues can be created, but by no step that is certain to be allowed. */
  creationUnproven = false;
  readonly reachedStatuses = new Set<string>();
  readonly findings = new Map<string, { finding: Finding; node: number; move: Move | null }>();
  truncated = false;

  private readonly codes: number[] = [];
  private readonly parents: number[] = [];
  private readonly moves: Array<Move | null> = [];
  private readonly index = new Map<number, number>();
  private readonly dimA: number;
  private readonly dimP: number;
  private readonly dimR: number;
  private readonly statusIndex: Map<string, number>;
  private readonly outgoing: number[][];
  private readonly transitionMemo: Int8Array;
  private readonly permissionMemo: Int8Array;
  /** Edges that stay within a status, for deadlock analysis. */
  private readonly innerFrom: number[] = [];
  private readonly innerTo: number[] = [];
  /** What each inner edge proves about getting somewhere. */
  private readonly innerProgress: Tri[] = [];
  private readonly gated: boolean[];
  private readonly exits: number[] = [];

  constructor(
    private readonly model: GovernanceModel,
    private readonly actors: PrincipalUser[],
    private readonly own: ActorArchetype,
    private readonly projectKey: string | null,
    private readonly relevant: Relevance,
    private readonly budget: number,
    private readonly deadline: number,
  ) {
    const n = actors.length + 1;
    this.dimA = relevant.assignee ? n : 1;
    this.dimP = relevant.approver ? n : 1;
    this.dimR = relevant.reporter ? n : 1;
    this.statusIndex = new Map(model.statuses.map((s, i) => [s.id, i]));
    this.outgoing = model.statuses.map((s) =>
      model.transitions.flatMap((t, i) => (t.type !== 'initial' && startsFrom(t, s.id) ? [i] : [])),
    );
    this.gated = model.transitions.map(carriesRuntimeGate);
    const cells = model.statuses.length * actors.length * 128;
    this.transitionMemo = new Int8Array(cells * Math.max(1, model.transitions.length)).fill(-1);
    this.permissionMemo = new Int8Array(cells * 2).fill(-1);
  }

  get stateCount(): number {
    return this.codes.length;
  }

  /** Moves from the start state to a node. */
  pathTo(node: number): { startNode: number; moves: Move[] } {
    const moves: Move[] = [];
    let at = node;
    while (this.parents[at] >= 0) {
      moves.push(this.moves[at]!);
      at = this.parents[at];
    }
    const creation = this.moves[at];
    if (creation) moves.push(creation);
    return { startNode: at, moves: moves.reverse() };
  }

  /** Start of a trace: before creation, or the assumed initial status when no creation is modelled. */
  startState(startNode: number): IssueState {
    const s = initialIssueState(this.model);
    if (this.moves[startNode]) return s;
    const d = this.decode(this.codes[startNode]);
    return { ...s, statusId: this.model.statuses[d.s].id, reporter: d.r > 0 ? this.actors[d.r - 1].accountId : null };
  }

  private encode(s: number, a: number, p: number, r: number, res: number, sec: number, sub: number, app: number): number {
    return ((((((s * this.dimA + a) * this.dimP + p) * this.dimR + r) * 2 + res) * 2 + sec) * 2 + sub) * 2 + app;
  }

  private decode(code: number) {
    const app = code % 2;
    code = Math.floor(code / 2);
    const sub = code % 2;
    code = Math.floor(code / 2);
    const sec = code % 2;
    code = Math.floor(code / 2);
    const res = code % 2;
    code = Math.floor(code / 2);
    const r = code % this.dimR;
    code = Math.floor(code / this.dimR);
    const p = code % this.dimP;
    code = Math.floor(code / this.dimP);
    const a = code % this.dimA;
    return { s: Math.floor(code / this.dimA), a, p, r, res, sec, sub, app };
  }

  private facts(actor: number, s: number, bits: number): Facts {
    return {
      user: this.actors[actor],
      projectKey: this.projectKey,
      statusId: s < 0 ? '' : this.model.statuses[s].id,
      isAssignee: (bits & 1) !== 0,
      isApprover: (bits & 2) !== 0,
      isReporter: (bits & 4) !== 0,
      assigneeEmpty: (bits & 8) !== 0,
      approverEmpty: (bits & 16) !== 0,
      resolutionSet: (bits & 32) !== 0,
      securityActive: (bits & 64) !== 0,
    };
  }

  private static bits(actor: number, d: { a: number; p: number; r: number; res: number; sec: number }): number {
    const id = actor + 1;
    return (
      (d.a === id ? 1 : 0) |
      (d.p === id ? 2 : 0) |
      (d.r === id ? 4 : 0) |
      (d.a === 0 ? 8 : 0) |
      (d.p === 0 ? 16 : 0) |
      (d.res ? 32 : 0) |
      (d.sec ? 64 : 0)
    );
  }

  private enabled(t: number, actor: number, s: number, bits: number): Tri {
    const cell = ((t * this.model.statuses.length + s) * this.actors.length + actor) * 128 + bits;
    let value = this.transitionMemo[cell];
    if (value < 0) {
      value = evalTransition(this.model, this.model.transitions[t], this.facts(actor, s, bits));
      this.transitionMemo[cell] = value;
    }
    return value as Tri;
  }

  private may(what: 'edit' | 'assign', actor: number, s: number, bits: number): boolean {
    const offset = what === 'edit' ? 0 : 1;
    const cell = ((offset * this.model.statuses.length + s) * this.actors.length + actor) * 128 + bits;
    let value = this.permissionMemo[cell];
    if (value < 0) {
      const f = this.facts(actor, s, bits);
      value = (what === 'edit' ? canEditFields(this.model, f) : canAssign(this.model, f)) ? 1 : 0;
      this.permissionMemo[cell] = value;
    }
    return value === 1;
  }

  private report(finding: Finding, node: number, move: Move | null): void {
    // Breadth-first order makes the first report of a key the shortest.
    if (!this.findings.has(finding.key)) this.findings.set(finding.key, { finding, node, move });
  }

  private visit(code: number, parent: number, move: Move | null): number {
    const known = this.index.get(code);
    if (known !== undefined) return known;
    const node = this.codes.length;
    if (node >= this.budget) {
      this.truncated = true;
      return -1;
    }
    this.index.set(code, node);
    this.codes.push(code);
    this.parents.push(parent);
    this.moves.push(move);
    this.exits.push(0);
    this.checkState(node);
    return node;
  }

  /** PHI-04(a), second half: an uncleared candidate among the effective viewers while the level is on. */
  private checkState(node: number): void {
    if (this.own.clearedForPhiAndFinancials) return;
    const d = this.decode(this.codes[node]);
    if (!d.sec) return;
    const f = this.facts(0, d.s, Exploration.bits(0, d));
    if (!isVisible(this.model, f)) return;
    const browse = holderKey(this.model.permissionGrants.BROWSE_PROJECTS.find((h) => matchesHolder(h, f))!);
    for (const holder of this.model.confidentialSecurityHolders) {
      if (!matchesHolder(holder, f)) continue;
      const key = holderKey(holder);
      this.report(
        {
          key: `INV-PHI-04|admit|${this.own.sig}|${key}`,
          invariant: 'INV-PHI-04',
          title: 'Uncleared user admitted to a confidential work item',
          description: `An uncleared user becomes an effective viewer through security level holder ${key}.`,
          goal: { kind: 'admit', holder: key, browse },
          subject: { archetypeId: this.own.id },
        },
        node,
        null,
      );
    }
  }

  private checkTransition(node: number, t: WorkflowTransitionSpec, actor: number, before: { s: number; res: number; sec: number; sub: number; app: number }, after: { s: number; res: number; sec: number; sub: number; app: number }, move: Move): void {
    const here = { transitionId: t.id };
    if (actor === 0 && this.own.isExternalContractor && isPrivilegedStep(t)) {
      this.report(
        {
          key: `INV-ESC-02|${this.own.sig}|${t.id}`,
          invariant: 'INV-ESC-02',
          title: 'External contractor executes a privileged transition',
          description: escalationDescription(t),
          goal: { kind: 'escalation' },
          subject: { ...here, archetypeId: this.own.id },
        },
        node,
        move,
      );
    }
    if (after.sub && after.app && !(before.sub && before.app)) {
      this.report(
        {
          key: `INV-SOD-01|${this.own.sig}|${t.id}`,
          invariant: 'INV-SOD-01',
          title: 'One user both submits and approves',
          description: `A single user can submit and approve the same work item, completing the pair with "${t.name}".`,
          goal: { kind: 'sod' },
          subject: { ...here, archetypeId: this.own.id },
        },
        node,
        move,
      );
    }
    if (before.sec && !after.sec) {
      this.report(
        {
          key: `INV-PHI-04|drop|${t.id}`,
          invariant: 'INV-PHI-04',
          title: 'Security level removed from a confidential work item',
          description: `Transition "${t.name}" clears the security level and exposes the work item to every project browser.`,
          goal: { kind: 'securityDrop' },
          subject: here,
        },
        node,
        move,
      );
    }
    const status = this.model.statuses[after.s];
    const done = status.category === 'DONE';
    const bad = done ? !after.res : after.res === 1;
    const wasBad = before.s >= 0 && (this.model.statuses[before.s].category === 'DONE' ? !before.res : before.res === 1);
    // Reported where consistency is first lost; every inconsistent run passes through such a step.
    if (bad && !wasBad) {
      this.report(
        {
          key: `INV-INT-05|${done ? 'unresolvedDone' : 'resolvedActive'}|${t.id}`,
          invariant: 'INV-INT-05',
          title: done ? 'Completed without a resolution' : 'Active work item still carries a resolution',
          description: done
            ? `Transition "${t.name}" reaches DONE status "${status.name}" with no resolution set.`
            : `Transition "${t.name}" reaches active status "${status.name}" with the resolution still set.`,
          goal: { kind: 'integrity', mode: done ? 'unresolvedDone' : 'resolvedActive' },
          subject: { ...here, statusId: status.id },
        },
        node,
        move,
      );
    }
  }

  private fire(t: WorkflowTransitionSpec, actor: number, d: { a: number; p: number; r: number; res: number; sec: number; sub: number; app: number }) {
    const id = actor + 1;
    let { a, res, sec } = d;
    for (const action of t.postFunctions) {
      if (action === 'system:assign-to-current-user') a = this.relevant.assignee ? id : 0;
      else if (action === 'system:clear-assignee') a = 0;
      else if (action === 'system:set-resolution') res = 1;
      else if (action === 'system:clear-resolution') res = 0;
      else if (action === 'system:set-security-level') sec = securityConfigured(this.model) ? 1 : 0;
      else if (action === 'system:clear-security-level') sec = 0;
    }
    return {
      s: this.statusIndex.get(t.toStatusId)!,
      a,
      p: d.p,
      r: t.type === 'initial' && this.relevant.reporter ? id : d.r,
      res,
      sec,
      sub: actor === 0 && t.transitionClass === 'submit' ? 1 : d.sub,
      app: actor === 0 && t.transitionClass === 'approve' ? 1 : d.app,
    };
  }

  private seed(): void {
    const sec = securityConfigured(this.model) ? 1 : 0;
    const blank = { s: -1, a: 0, p: 0, r: 0, res: 0, sec, sub: 0, app: 0 };
    const initial = this.model.transitions.filter((t) => t.type === 'initial');
    if (initial.length === 0) {
      const first = Math.max(0, this.model.statuses.findIndex((s) => s.category === 'TODO'));
      if (this.relevant.reporter) {
        for (let r = 1; r <= this.actors.length; r++) this.visit(this.encode(first, 0, 0, r, 0, sec, 0, 0), -1, null);
      } else this.visit(this.encode(first, 0, 0, 0, 0, sec, 0, 0), -1, null);
      return;
    }
    let surelyCreates = false;
    for (let actor = 0; actor < this.actors.length; actor++) {
      for (const t of initial) {
        const verdict = evalTransition(this.model, t, this.facts(actor, -1, Exploration.bits(actor, blank)));
        if (verdict === Tri.FALSE) continue;
        surelyCreates ||= progressOf(carriesRuntimeGate(t), verdict) === Tri.TRUE;
        this.firedTransitions.add(t.id);
        const next = this.fire(t, actor, blank);
        const move: Move = { kind: 'transition', actor: this.actors[actor].accountId, transitionId: t.id };
        this.checkTransition(-1, t, actor, blank, next, move);
        this.visit(this.encode(next.s, next.a, next.p, next.r, next.res, next.sec, next.sub, next.app), -1, move);
      }
    }
    this.creationUnproven = this.codes.length > 0 && !surelyCreates;
    if (this.codes.length === 0) {
      this.report(
        {
          key: 'INV-DLK-03|creation',
          invariant: 'INV-DLK-03',
          title: 'Nobody can create a work item',
          description: 'Every initial transition is unsatisfiable for every user, so no work item can enter the workflow.',
          goal: { kind: 'creationBlocked' },
          subject: {},
        },
        -1,
        null,
      );
    }
  }

  private expandField(node: number, d: ReturnType<Exploration['decode']>, what: 'edit' | 'assign', bits: number[]): void {
    const current = what === 'edit' ? d.p : d.a;
    const able = (actor: number) => this.may(what, actor, d.s, bits[actor]);
    let anyone = -1;
    for (let actor = 0; actor < this.actors.length && anyone < 0; actor++) if (able(actor)) anyone = actor;
    if (anyone < 0) return;
    for (let target = what === 'edit' ? 1 : 0; target <= this.actors.length; target++) {
      if (target === current) continue;
      // Prefer the target acting alone: the same edge, with the more telling trace.
      const actor = target > 0 && able(target - 1) ? target - 1 : anyone;
      const by = this.actors[actor].accountId;
      const move: Move =
        what === 'edit'
          ? { kind: 'setApprover', actor: by, target: this.actors[target - 1].accountId }
          : { kind: 'assign', actor: by, target: target === 0 ? null : this.actors[target - 1].accountId };
      const code =
        what === 'edit'
          ? this.encode(d.s, d.a, target, d.r, d.res, d.sec, d.sub, d.app)
          : this.encode(d.s, target, d.p, d.r, d.res, d.sec, d.sub, d.app);
      const to = this.visit(code, node, move);
      if (to >= 0) {
        this.innerFrom.push(node);
        this.innerTo.push(to);
        this.innerProgress.push(Tri.TRUE);
      }
    }
  }

  run(): void {
    this.seed();
    const count = this.actors.length;
    const bits = new Array<number>(count);
    for (let node = 0; node < this.codes.length && !this.truncated; node++) {
      if (node % 64 === 0 && performance.now() > this.deadline) {
        this.truncated = true;
        break;
      }
      const d = this.decode(this.codes[node]);
      this.reachedStatuses.add(this.model.statuses[d.s].id);
      for (let actor = 0; actor < count; actor++) bits[actor] = Exploration.bits(actor, d);
      if (this.relevant.approver) this.expandField(node, d, 'edit', bits);
      if (this.relevant.assignee) this.expandField(node, d, 'assign', bits);
      for (let actor = 0; actor < count; actor++) {
        for (const ti of this.outgoing[d.s]) {
          const verdict = this.enabled(ti, actor, d.s, bits[actor]);
          if (verdict === Tri.FALSE) continue;
          const t = this.model.transitions[ti];
          this.firedTransitions.add(t.id);
          const next = this.fire(t, actor, d);
          const code = this.encode(next.s, next.a, next.p, next.r, next.res, next.sec, next.sub, next.app);
          const move: Move = { kind: 'transition', actor: this.actors[actor].accountId, transitionId: t.id };
          this.checkTransition(node, t, actor, d, next, move);
          const to = this.visit(code, node, move);
          const progress = progressOf(this.gated[ti], verdict);
          if (next.s !== d.s) this.exits[node] = Math.max(this.exits[node], progress);
          else if (to >= 0 && to !== node) {
            this.innerFrom.push(node);
            this.innerTo.push(to);
            this.innerProgress.push(progress);
          }
        }
      }
    }
    this.dropReverseOrderDuplicates();
    if (!this.truncated) this.checkDeadlocks();
  }

  /**
   * Approving first and resubmitting later is the same defect as submit-then-approve. It is kept only
   * when it is the sole way to break the rule.
   */
  private dropReverseOrderDuplicates(): void {
    const classOf = new Map(this.model.transitions.map((t) => [t.id, t.transitionClass]));
    const sod = [...this.findings.values()].map((x) => x.finding).filter((x) => x.goal.kind === 'sod');
    if (!sod.some((x) => classOf.get(x.subject.transitionId!) === 'approve')) return;
    for (const x of sod) if (classOf.get(x.subject.transitionId!) !== 'approve') this.findings.delete(x.key);
  }

  /** A state is stuck when no run that stays in its status ever reaches a state with an exit. */
  private checkDeadlocks(): void {
    const total = this.codes.length;
    const head = new Int32Array(total).fill(-1);
    const next = new Int32Array(this.innerTo.length);
    for (let e = 0; e < this.innerTo.length; e++) {
      next[e] = head[this.innerTo[e]];
      head[this.innerTo[e]] = e;
    }
    const canLeave = (atLeast: Tri): Uint8Array => {
      const ok = new Uint8Array(total);
      const stack: number[] = [];
      for (let node = 0; node < total; node++) {
        if (this.exits[node] >= atLeast) {
          ok[node] = 1;
          stack.push(node);
        }
      }
      while (stack.length) {
        const node = stack.pop()!;
        for (let e = head[node]; e >= 0; e = next[e]) {
          const from = this.innerFrom[e];
          // A chain proves no more than its weakest step.
          if (!ok[from] && this.innerProgress[e] >= atLeast) {
            ok[from] = 1;
            stack.push(from);
          }
        }
      }
      return ok;
    };
    const maybe = canLeave(Tri.UNKNOWN);
    const surely = canLeave(Tri.TRUE);
    for (let node = 0; node < total; node++) {
      if (surely[node]) continue;
      const status = this.model.statuses[this.decode(this.codes[node]).s];
      if (status.category === 'DONE') continue;
      if (maybe[node]) {
        this.undecidableProgress.add(status.id);
        continue;
      }
      this.report(
        {
          key: `INV-DLK-03|${status.id}`,
          invariant: 'INV-DLK-03',
          title: 'Workflow deadlock',
          description: `Status "${status.name}" is reachable, but no user can ever move a work item out of it.`,
          goal: { kind: 'deadlock' },
          subject: { statusId: status.id },
        },
        node,
        null,
      );
    }
  }
}

/**
 * Whether a finding relies on what an unread screen or post function left behind. A step's effects only
 * reach what comes after it. 'sod' and 'escalation' are settled once the last step is allowed, so only
 * earlier steps count; every other finding judges the state that the last step leaves.
 */
function restsOnUnreadStep(model: GovernanceModel, kind: ViolationGoal['kind'], moves: Move[]): boolean {
  const relied = kind === 'sod' || kind === 'escalation' ? moves.slice(0, -1) : moves;
  return relied.some((m) => m.kind === 'transition' && model.transitions.some((t) => t.id === m.transitionId && (t.unmodeledEffects?.length ?? 0) > 0));
}

/** What stands between these transitions and certain progress, naming the gate only where it is one. */
function whyUnproven(model: GovernanceModel, transitions: WorkflowTransitionSpec[]): string {
  const rule = 'a rule that cannot be decided';
  const gate = 'the Invariant approval gate letting it through';
  if (!transitions.some(carriesRuntimeGate)) return `may depend on ${rule}`;
  const undecided = transitions.some((t) =>
    [t.conditions, ...(t.validators ?? [])].some((node) => {
      let found = false;
      forEachRule(node, (r) => {
        found ||= isUndecidableRule(model, r);
      });
      return found;
    }),
  );
  return undecided ? `may depend on ${rule}, or on ${gate}` : `may depend on ${gate}`;
}

function runtimeGateNote(model: GovernanceModel): string | null {
  const gated = model.transitions.filter(carriesRuntimeGate);
  if (gated.length === 0) return null;
  const names = (list: WorkflowTransitionSpec[]) => list.map((t) => `"${t.name}"`).join(', ');
  const parts = [
    `The Invariant approval gate is on ${names(gated)}. The search for problems does not count on the gate to stop anything. The check that work can always move on does not count on the gate to let anybody through.`,
  ];
  const disabled = gated.filter((t) => (t.validators ?? []).some((v) => v.kind === 'rule' && v.ruleKey === 'invariant:self-validator' && v.parameters.disabled === 'true'));
  if (disabled.length) parts.push(`Jira reports it as disabled on ${names(disabled)}.`);
  const creating = gated.filter((t) => t.type === 'initial');
  if (creating.length) {
    parts.push(`It does not support a create transition: in enforce-closed it blocks every new work item through ${names(creating)}. Remove it from there.`);
  }
  return parts.join(' ');
}

function staticFindings(model: GovernanceModel): { violations: Violation[]; warnings: VerificationWarning[] } {
  const violations: Violation[] = [];
  const warnings: VerificationWarning[] = [];
  const projectKeys = model.projects.map((p) => p.projectKey);
  for (const link of model.confluenceLinks) {
    if (!link.attachedToConfidentialFlow) continue;
    if (link.allowedGroups.length === 0 && !link.anonymousAccess) {
      warnings.push({
        code: 'UNLISTED_CONFLUENCE_VIEWERS',
        message: `Confluence page "${link.title}" lists no viewer groups. It is treated as closed; confirm it is not unrestricted.`,
      });
    }
    const exposure = exposedConfluenceGroups(model, link);
    if (!link.anonymousAccess && exposure.length === 0) continue;
    const viewer = exposure[0]?.example;
    const how = link.anonymousAccess ? 'anonymous access is enabled' : `group ${exposure[0].group} contains uncleared users`;
    violations.push({
      key: `INV-PHI-04|confluence|${link.pageId}`,
      invariant: 'INV-PHI-04',
      title: 'Confidential flow linked to an exposed Confluence page',
      description: `Page "${link.title}" is attached to a confidential flow, but ${how}.${
        link.viewersUpperBound ? ' The page is view-restricted to an unreadable subset, so this is an upper bound on its viewers.' : ''
      }`,
      goal: { kind: 'confluence' },
      subject: { pageId: link.pageId },
      projectKeys,
      conditional: link.viewersUpperBound === true,
      witness: [
        {
          stepIndex: 1,
          actorDisplay: link.anonymousAccess ? 'Anonymous visitor' : viewer!.displayName,
          archetypeId: link.anonymousAccess ? 'anonymous' : (buildQuotient(model).archetypeOf(viewer!.accountId)?.id ?? ''),
          actionLabel: `View Confluence page "${link.title}"`,
          transitionId: null,
          fromStatus: '',
          toStatus: '',
          enablingClause: how,
          stateSummary: `allowedGroups=[${link.allowedGroups.join(', ')}]; anonymousAccess=${link.anonymousAccess}`,
        },
      ],
    });
  }

  const flagged = new Set<string>();
  for (const t of model.transitions) {
    for (const node of [t.conditions, ...(t.validators ?? [])]) {
      forEachRule(node, (rule) => {
        if (!isUndecidableRule(model, rule)) return;
        const message = `Transition "${t.name}" uses ${rule.ruleKey} (${rule.parameters.name ?? rule.parameters.field ?? rule.parameters.permissionKey ?? 'unnamed'}), which cannot be decided. It is treated as possibly true when searching for violations.`;
        if (!flagged.has(message)) warnings.push({ code: 'UNDECIDABLE_RULE', message });
        flagged.add(message);
      });
    }
  }
  for (const gap of model.inputGaps ?? []) warnings.push({ code: 'INPUT_GAP', message: gap.message });
  const note = runtimeGateNote(model);
  if (note) warnings.push({ code: 'RUNTIME_GATE', message: note });
  const apps = appsNote(model);
  if (apps) warnings.push({ code: 'APPS_NOT_REPORTED', message: apps });
  const workflows = [...new Set(model.projects.map((p) => p.workflowId))];
  if (workflows.length > 1) {
    warnings.push({
      code: 'MULTIPLE_WORKFLOWS',
      message: `Projects name several workflows (${workflows.join(', ')}), but the model holds one transition graph. Every project was checked against that graph.`,
    });
  }
  return { violations, warnings };
}

export function verifyGovernanceModel(model: GovernanceModel, options: VerifyOptions = {}): VerificationResult {
  const startedAt = performance.now();
  validateModel(model);
  const q = buildQuotient(model);
  const relevant = relevantFields(model);
  const maxStates = options.maxStates ?? DEFAULT_MAX_STATES;
  const deadline = options.deadline ?? Infinity;
  const { violations: fixed, warnings } = staticFindings(model);
  const found = new Map<string, Violation>(fixed.map((v) => [v.key, v]));
  const fired = new Set<string>();
  const undecidable = new Set<string>();
  let creationUnproven = false;
  const reached = new Map<string, Set<string>>(model.projects.map((p) => [p.projectKey, new Set<string>()]));
  let explored = 0;
  let complete = true;

  // Apps are explored too, so that stuck work and the other status-level findings are what they always were.
  const candidates = (options.candidates === 'all' ? model.users : q.archetypes.map((a) => a.representative)).filter((u) => u.kind !== 'page-reader');
  search: for (const context of projectContexts(model, q)) {
    for (const candidate of candidates) {
      const own = q.archetypeOf(candidate.accountId)!;
      const colleagues =
        options.environment === 'all'
          ? model.users.filter((u) => u.accountId !== candidate.accountId && u.kind !== 'page-reader')
          : colleaguesOf(q, own, candidate, relevant);
      const run = new Exploration(model, [candidate, ...colleagues], own, context.projectKey, relevant, maxStates - explored, deadline);
      run.run();
      explored += run.stateCount;
      run.firedTransitions.forEach((id) => fired.add(id));
      for (const key of context.projectKeys) run.reachedStatuses.forEach((id) => reached.get(key)!.add(id));
      run.undecidableProgress.forEach((id) => undecidable.add(id));
      creationUnproven ||= run.creationUnproven;

      for (const { finding, node, move } of run.findings.values()) {
        // A finding tied to one class says that somebody in it could break a rule. That is about people.
        if (candidate.kind === 'app' && finding.subject.archetypeId) continue;
        const path = node >= 0 ? run.pathTo(node) : { startNode: -1, moves: [] };
        const moves = move ? [...path.moves, move] : path.moves;
        const known = found.get(finding.key);
        if (known) {
          for (const k of context.projectKeys) if (!known.projectKeys.includes(k)) known.projectKeys.push(k);
          if (known.witness.length <= moves.length) continue;
        }
        const violation: Violation = {
          ...finding,
          projectKeys: known?.projectKeys ?? [...context.projectKeys],
          conditional: false,
          witness: [],
        };
        if (moves.length > 0 || node >= 0) {
          const start = path.startNode >= 0 ? run.startState(path.startNode) : initialIssueState(model);
          const built = buildWitness(model, q, candidate, context.projectKey, start, moves);
          violation.witness = built.steps;
          violation.conditional = built.conditional || restsOnUnreadStep(model, finding.goal.kind, moves);
          violation.replay = { candidate: candidate.accountId, projectKey: context.projectKey, start, moves, derivations: built.derivations };
        }
        if (finding.goal.kind === 'deadlock') {
          violation.outDegree = outDegree(model, finding.subject.statusId!);
          violation.missedBySyntacticLinter = violation.outDegree > 0;
        }
        if (finding.goal.kind === 'sod') violation.teammateCanAct = teammateCanPerform(model, q, own, context.projectKey, finding.subject.transitionId!);
        found.set(finding.key, violation);
      }
      if (run.truncated) {
        complete = false;
        break search;
      }
    }
  }

  if (!complete) {
    warnings.push({ code: 'STATE_LIMIT', message: `Stopped after ${explored} product states; the result is partial and certifies nothing.` });
  }
  for (const id of [...undecidable].sort()) {
    const name = model.statuses.find((s) => s.id === id)!.name;
    const dependsOn = whyUnproven(model, model.transitions.filter((t) => t.type !== 'initial' && startsFrom(t, id)));
    warnings.push({ code: 'PROGRESS_UNDECIDABLE', message: `Leaving status ${id}${name === id ? '' : ` ("${name}")`} ${dependsOn}, so absence of deadlock there is not proven.` });
  }
  if (creationUnproven) {
    const dependsOn = whyUnproven(model, model.transitions.filter((t) => t.type === 'initial'));
    warnings.push({ code: 'PROGRESS_UNDECIDABLE', message: `Creating a work item ${dependsOn}, so it is not proven that work items can be created.` });
  }
  const approvals = model.transitions.filter((t) => t.transitionClass === 'approve');
  if (complete && approvals.length > 0 && !approvals.some((t) => fired.has(t.id))) {
    warnings.push({ code: 'VACUOUS_APPROVAL', message: 'No approve transition is ever reachable, so segregation of duties holds only vacuously.' });
  }

  const violations = [...found.values()].sort(
    (a, b) =>
      (a.invariant < b.invariant ? -1 : a.invariant > b.invariant ? 1 : 0) ||
      a.witness.length - b.witness.length ||
      (a.key < b.key ? -1 : 1),
  );
  const quotientClassCount = q.archetypes.length;
  const gaps = model.inputGaps ?? [];
  const certificate: ProofCertificate | null =
    violations.length === 0 && complete && !gaps.some((g) => g.blocksProof)
      ? {
          algorithm: 'SHA-256',
          verdict: 'UNSAT',
          digest: createHash('sha256')
            .update(canonicalJson({ model, checkedInvariants: CHECKED_INVARIANTS, quotientClassCount, exploredProductStates: explored }))
            .digest('hex'),
          soundness:
            gaps.length > 0 || undecidable.size > 0 || creationUnproven || allRules(model).some((r) => isUndecidableRule(model, r))
              ? 'modulo-opaque-rules'
              : 'exact',
          checkedInvariants: CHECKED_INVARIANTS,
          quotientClassCount,
          exploredProductStates: explored,
        }
      : null;

  return {
    modelId: model.modelId,
    violations,
    emptyChecks: complete ? emptyChecksOf(model, fired, violations) : [],
    assumedChecks: complete ? assumedChecksOf(model, violations) : [],
    warnings,
    certificate,
    complete,
    quotientClassCount,
    exploredProductStates: explored,
    reachableStatusIds: Object.fromEntries([...reached].map(([key, ids]) => [key, [...ids].sort()])),
    runtimeMs: performance.now() - startedAt,
  };
}

/** Best case for a colleague: able to act if suitably assigned, named approver, or reporter. */
function teammateCanPerform(model: GovernanceModel, q: PrincipalQuotient, own: ActorArchetype, projectKey: string | null, transitionId: string): boolean {
  const t = model.transitions.find((x) => x.id === transitionId)!;
  const statusIds = t.type === 'global' ? model.statuses.map((s) => s.id) : t.fromStatusIds;
  return canTeammateAct(q.archetypes.filter(actsInJira), own, (a) =>
    statusIds.some((statusId) =>
      evalTransition(model, t, {
        user: a.representative,
        projectKey,
        statusId,
        isAssignee: true,
        isApprover: true,
        isReporter: true,
        assigneeEmpty: false,
        approverEmpty: false,
        resolutionSet: false,
        securityActive: securityConfigured(model),
      }) !== Tri.FALSE,
    ),
  );
}
