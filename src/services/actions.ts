import { BLUEPRINT_IDS, loadBlueprint, parseBlueprintId } from '../blueprints';
import { synthesizeRepair, type RepairResult } from '../engine/cegarRepair';
import { startsFrom } from '../engine/guardEval';
import { canStep } from '../engine/knobs';
import { analyzeAuthorship, isApprovalStep, selfApprovalReason, type IssueHistory } from './changelogSod';
import { CHECKED_INVARIANTS, verifyGovernanceModel, type InvariantId, type Violation, type VerificationResult, type WitnessStep, escalationDescription, isPrivilegedStep } from '../engine/modelChecker';
import { buildQuotient } from '../engine/quotient';
import type { GovernanceModel, PrincipalUser } from '../types/governance';
import { PRIVACY_INDEX_KEY, registerCaller } from './privacyRegistry';

/** The slice of Forge KVS the app needs. Values default to governance models. */
export interface ModelStore {
  get<T = GovernanceModel>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Every stored key with this prefix. Lets the privacy cycle find data its registry missed. */
  listKeys?(prefix: string): Promise<string[]>;
}

export const storeKeys = {
  privacyIndex: PRIVACY_INDEX_KEY,
  /** Working models are per caller: loading one never affects anybody else. */
  working: (accountId: string) => `working-model:${accountId}`,
  workingMeta: (accountId: string) => `working-meta:${accountId}`,
  /** The unpatched model behind a simulated repair, so that a later live apply starts from reality. */
  repairBase: (accountId: string) => `repair-base:${accountId}`,
  liveSource: (accountId: string) => `live-source:${accountId}`,
  /** What the caller's last live scan inferred, excluded or could not read. */
  scanReport: (accountId: string) => `scan-report:${accountId}`,
  /** Verified live configuration of a project, consumed by the workflow validator. Admin-written. */
  live: (projectKey: string) => `live-model:${projectKey}`,
  liveMeta: (projectKey: string) => `live-meta:${projectKey}`,
  validatorMode: (projectKey: string) => `validator-mode:${projectKey}`,
};

export type ValidatorMode = 'enforce-closed' | 'audit-open';

/** What the caller's working model is. `simulated` means it contains changes that are not in Jira. */
export interface WorkingMeta {
  source: string;
  simulated: boolean;
  appliedLive: boolean;
}

export interface ScanReport {
  warnings: string[];
  excludedProjects: Array<{ projectKey: string; reason: string }>;
  classifications: Array<{ transitionId: string; name: string; transitionClass: string }>;
}

export async function saveWorkingModel(store: ModelStore, accountId: string, model: GovernanceModel, meta: WorkingMeta, at: Date = new Date()): Promise<void> {
  // A simulation retrieves nothing, so the data keeps its age.
  await registerCaller(store, accountId, meta.simulated ? null : at);
  if (!meta.simulated) {
    // Whatever was kept for the previous model is no longer needed.
    await store.delete(storeKeys.repairBase(accountId));
    if (model.framework !== 'CUSTOM_LIVE') {
      await store.delete(storeKeys.liveSource(accountId));
      await store.delete(storeKeys.scanReport(accountId));
    }
  }
  await store.set(storeKeys.working(accountId), model);
  await store.set(storeKeys.workingMeta(accountId), meta);
}

type Failure = { ok: false; error: string };
const failure = (error: unknown): Failure => ({ ok: false, error: error instanceof Error ? error.message : String(error) });

async function resolveModel(store: ModelStore, accountId: string | null, requested: string | undefined): Promise<GovernanceModel> {
  const name = (requested ?? '').trim().toLowerCase();
  const blueprint = parseBlueprintId(name);
  if (blueprint) return loadBlueprint(blueprint);
  if (name !== '' && name !== 'working') throw new Error(`Unknown model "${requested}". Use ${BLUEPRINT_IDS.join(', ')} or working.`);
  const model = accountId ? await store.get(storeKeys.working(accountId)) : undefined;
  if (!model) throw new Error(`No working model is loaded for you. Load a blueprint first, or name one of: ${BLUEPRINT_IDS.join(', ')}.`);
  return model;
}

/**
 * Forge stops an action after 55 s. These budgets sit well inside that, and its processors are much
 * slower than a developer's: a repair that takes 0.4 s locally has needed more than 3.5 s there.
 * An unfinished search is reported as such and certifies nothing.
 */
const ACTION_VERIFY_MS = 12_000;
const ACTION_REPAIR_MS = 12_000;
const verifyInTime = (model: GovernanceModel) => verifyGovernanceModel(model, { deadline: performance.now() + ACTION_VERIFY_MS });

export interface VerifySummary {
  ok: true;
  modelId: string;
  title: string;
  /** True when a certificate was issued. It covers only what had something to test: read emptyChecks. */
  certified: boolean;
  /** The certificate digest, or NO_RECORD_CODE. */
  recordCode: string;
  emptyChecks: VerificationResult['emptyChecks'];
  assumedChecks: VerificationResult['assumedChecks'];
  /** What the result does and does not establish. Sent with the data, since MCP clients get no other instructions. */
  scope: string;
  violations: Array<Pick<Violation, 'invariant' | 'title' | 'description' | 'projectKeys' | 'conditional' | 'missedBySyntacticLinter'> & { traceLength: number }>;
  warnings: VerificationResult['warnings'];
  certificate: VerificationResult['certificate'];
  quotientClassCount: number;
  exploredProductStates: number;
}

/** Sent in place of a code. Seen live: given only an empty field, an agent wrote a code of its own. */
export const NO_RECORD_CODE = 'No record code exists for this result. Do not make one up. One is made only when a complete check finds no problems.';

const NOT_PASSED = 'A check listed in emptyChecks had nothing to test, and one listed in assumedChecks rests on an assumption: neither is passed or proven. ';
const NOT_A_FINDING = 'This is not a finding of compliance with any law or standard.';
/** What the note says depends on the result: it must never describe a record that does not exist. */
const verifyScope = (certified: boolean) =>
  (certified ? 'The recordCode field records this search: no run of the modeled configuration breaks a check. ' : `${NO_RECORD_CODE} `) + NOT_PASSED + NOT_A_FINDING;

export async function verifyAction(store: ModelStore, accountId: string | null, input: { model?: string }): Promise<VerifySummary | Failure> {
  try {
    const model = await resolveModel(store, accountId, input.model);
    const r = verifyInTime(model);
    return {
      ok: true,
      modelId: model.modelId,
      title: model.title,
      // Without a complete search there is no certificate.
      certified: r.certificate !== null,
      recordCode: r.certificate?.digest ?? NO_RECORD_CODE,
      emptyChecks: r.emptyChecks,
      assumedChecks: r.assumedChecks,
      scope: verifyScope(r.certificate !== null),
      violations: r.violations.map(({ invariant, title, description, projectKeys, conditional, missedBySyntacticLinter, witness }) => ({
        invariant,
        title,
        description,
        projectKeys,
        conditional,
        missedBySyntacticLinter,
        traceLength: witness.length,
      })),
      warnings: r.warnings,
      certificate: r.certificate,
      quotientClassCount: r.quotientClassCount,
      exploredProductStates: r.exploredProductStates,
    };
  } catch (error) {
    return failure(error);
  }
}

export interface TraceSummary {
  ok: true;
  modelId: string;
  /** Present when the search stopped early. */
  incomplete?: string;
  traces: Array<{ invariant: InvariantId; title: string; description: string; projectKeys: string[]; conditional: boolean; steps: WitnessStep[] }>;
}

export async function traceAction(store: ModelStore, accountId: string | null, input: { model?: string; invariant?: string }): Promise<TraceSummary | Failure> {
  try {
    const wanted = (input.invariant ?? '').trim().toUpperCase();
    if (wanted !== '' && !(CHECKED_INVARIANTS as string[]).includes(wanted))
      throw new Error(`Unknown invariant "${input.invariant}". Use one of: ${CHECKED_INVARIANTS.join(', ')}.`);
    const model = await resolveModel(store, accountId, input.model);
    const { violations, complete } = verifyInTime(model);
    return {
      ok: true,
      modelId: model.modelId,
      ...(complete ? {} : { incomplete: 'The search stopped early, so other violations may exist.' }),
      traces: violations
        .filter((v) => wanted === '' || v.invariant === wanted)
        .map(({ invariant, title, description, projectKeys, conditional, witness }) => ({ invariant, title, description, projectKeys, conditional, steps: witness })),
    };
  } catch (error) {
    return failure(error);
  }
}

export interface RepairSummary {
  ok: true;
  modelId: string;
  status: RepairResult['status'];
  initialViolations: number;
  remainingViolations: number | null;
  optimalCost: number;
  patch: Array<{ change: string; cost: number; baseEditWeight: number; brokenPaths: number }>;
  iterations: number;
  milp: RepairResult['milp'];
  certificate: VerificationResult['certificate'];
  /** The digest for the proposed fix, or NO_RECORD_CODE. */
  recordCode: string;
  /** Checks with nothing to test, or resting on an assumption, in the model the certificate or final result describes. */
  emptyChecks: VerificationResult['emptyChecks'];
  assumedChecks: VerificationResult['assumedChecks'];
  blocking: string[];
  /** What the result does and does not establish. Sent with the data, since MCP clients get no other instructions. */
  scope: string;
  comparison?: RepairResult['comparison'] | { baselinesSkipped: true; note: string };
}

const REPAIR_SCOPE =
  'These are proposed changes; nothing was changed in Jira or Confluence. A record code in this result belongs to the proposed fix, which has not been applied. A repaired cost is the lowest among the changes the solver offers, not over every possible change. ' +
  'The check covers five invariants on the modeled configuration, except any listed in emptyChecks, which had nothing to test, or in assumedChecks, which rest on an assumption. It is not a finding of compliance with any law or standard.';

/** Unfinished comparisons are replaced whole: placeholder zeros would read as measurements. */
function comparisonOf(r: RepairResult): RepairSummary['comparison'] {
  if (!r.comparison.baselinesSkipped) return r.comparison;
  return { baselinesSkipped: true, note: 'The naive and greedy comparisons were not computed, because the time budget ran out. There are no figures for them.' };
}

export async function repairAction(
  store: ModelStore,
  accountId: string | null,
  input: { model?: string; includeNaiveComparison?: boolean | string },
): Promise<RepairSummary | Failure> {
  try {
    const model = await resolveModel(store, accountId, input.model);
    const r = synthesizeRepair(model, { maxRuntimeMs: ACTION_REPAIR_MS });
    const wantComparison = String(input.includeNaiveComparison ?? true).toLowerCase() !== 'false';
    return {
      ok: true,
      modelId: model.modelId,
      status: r.status,
      initialViolations: r.initialViolations,
      remainingViolations: r.finalVerification ? r.finalVerification.violations.length : null,
      optimalCost: r.optimalCost,
      patch: r.selectedKnobs.map((k) => ({ change: k.label, cost: k.cost, baseEditWeight: k.baseEditWeight, brokenPaths: k.brokenPaths.length })),
      iterations: r.iterations.length,
      milp: r.milp,
      certificate: r.finalVerification?.certificate ?? null,
      recordCode: r.finalVerification?.certificate?.digest ?? NO_RECORD_CODE,
      emptyChecks: r.finalVerification?.emptyChecks ?? [],
      assumedChecks: r.finalVerification?.assumedChecks ?? [],
      blocking: r.blocking,
      scope: REPAIR_SCOPE,
      // Comparison metrics are only computed for a proven repair.
      comparison: wantComparison && r.status === 'REPAIRED' ? comparisonOf(r) : undefined,
    };
  } catch (error) {
    return failure(error);
  }
}

export interface BlueprintSummary {
  ok: true;
  modelId: string;
  title: string;
  framework: string;
  projects: string[];
  users: number;
  statuses: number;
  transitions: number;
}

export async function loadBlueprintAction(store: ModelStore, accountId: string | null, input: { framework?: string }): Promise<BlueprintSummary | Failure> {
  try {
    const id = parseBlueprintId(input.framework);
    if (!id) throw new Error(`Unknown framework "${input.framework ?? ''}". Use one of: ${BLUEPRINT_IDS.join(', ')}.`);
    if (!accountId) throw new Error('A signed-in user is required to load a working model.');
    const model = loadBlueprint(id);
    await saveWorkingModel(store, accountId, model, { source: id, simulated: false, appliedLive: false });
    return {
      ok: true,
      modelId: model.modelId,
      title: model.title,
      framework: model.framework,
      projects: model.projects.map((p) => p.projectKey),
      users: model.users.length,
      statuses: model.statuses.length,
      transitions: model.transitions.length,
    };
  } catch (error) {
    return failure(error);
  }
}

export interface ValidatorEvent {
  issue?: { key?: string | null };
  transition?: { from?: { id?: string }; to?: { id?: string } };
  /** Not part of the documented Forge payload; the invocation context is the primary source. */
  user?: { accountId?: string };
}

export interface ValidatorResult {
  result: boolean;
  errorMessage?: string;
}

/** Its errors must be safe to show and to log. */
export type ActorLoader = (accountId: string, projectKey: string, model: GovernanceModel) => Promise<PrincipalUser>;

export interface ValidatorOptions {
  /** The acting user, from the Forge invocation context. */
  actorAccountId?: string | null;
  /** Reads one issue's status history, for instance-level segregation of duties. */
  issueLoader?: (issueKey: string) => Promise<IssueHistory>;
  /** Reads the current access of somebody the last scan did not include. */
  actorLoader?: ActorLoader;
  /** Receives what audit-open mode let through. */
  log?: (message: string) => void;
}

const VALIDATOR_DEADLINE_MS = 8000;
const block = (why: string): ValidatorResult => ({ result: false, errorMessage: `Invariant approval gate: ${why}` });

export interface GateRequest {
  issueKey: string;
  projectKey: string;
  fromStatusId: string;
  toStatusId: string;
  actorAccountId: string | null;
}

/** The strict decision, independent of enforcement mode. What cannot be verified is blocked. */
export async function decideTransition(
  store: ModelStore,
  request: GateRequest,
  issueLoader?: ValidatorOptions['issueLoader'],
  verified?: VerificationResult,
  actorLoader?: ActorLoader,
): Promise<ValidatorResult> {
  const { issueKey, projectKey, fromStatusId, toStatusId, actorAccountId } = request;
  const model = await store.get(storeKeys.live(projectKey));
  if (!model) {
    return block(
      `there is no saved check for project ${projectKey}. A Jira administrator should scan ${projectKey} live and then retry: in Jira settings, open Marketplace apps, then Invariant workflow checker under Apps. To observe without blocking meanwhile, set ${projectKey} to audit-open there.`,
    );
  }
  if (!actorAccountId) {
    return block('Jira did not identify the acting user, so segregation of duties cannot be checked. Automated transitions need audit-open mode.');
  }
  const transitions = model.transitions.filter((t) => startsFrom(t, fromStatusId) && t.toStatusId === toStatusId);
  if (transitions.length === 0) return block('this step is not part of the saved check. A Jira administrator should scan the project again.');
  let judged = model;
  let earlier = verified;
  // Somebody listed only so that a linked page could be checked was never read as a Jira user.
  const pageReaderOnly = model.users.some((u) => u.accountId === actorAccountId && u.kind === 'page-reader');
  let actor = pageReaderOnly ? undefined : buildQuotient(model).archetypeOf(actorAccountId);
  if (!actor && actorLoader) {
    let person: PrincipalUser;
    try {
      person = await actorLoader(actorAccountId, projectKey, model);
    } catch (error) {
      return block(
        `your account was not in the last scan, and your current access could not be established (${error instanceof Error ? error.message : 'a Jira request failed'}). A Jira administrator should rescan ${projectKey}.`,
      );
    }
    // A copy for this one decision. A verification made without this person says nothing about them.
    judged = { ...model, users: [...model.users.filter((u) => u.accountId !== actorAccountId), person] };
    earlier = undefined;
    actor = buildQuotient(judged).archetypeOf(actorAccountId);
    // Jira let this person try the step. If what the scan read gives them no way to, something changed since,
    // and no finding could be credited to them: finding nothing would then prove nothing.
    if (!transitions.some((t) => canStep(judged, projectKey, person, t, fromStatusId))) {
      return block(
        `your account was not in the last scan, and what it read does not explain how you may take this step, so your access cannot be judged. A Jira administrator should rescan ${projectKey}.`,
      );
    }
  }
  if (!actor) return block(`your account was not in any group or role read by the last scan, or permissions changed since. A Jira administrator should rescan ${projectKey}.`);

  const r = earlier ?? verifyGovernanceModel(judged, { deadline: performance.now() + VALIDATOR_DEADLINE_MS });
  if (!r.complete) return block('the check did not finish, so this approval cannot be judged.');
  const ids = new Set(transitions.map((t) => t.id));
  const actorClass = actor.id;
  const approvalHistory = issueLoader && isApprovalStep(model, transitions) ? issueLoader : null;
  const found = r.violations.filter((v) => {
    if (!v.subject.transitionId || !ids.has(v.subject.transitionId)) return false;
    if (v.projectKeys.length > 0 && !v.projectKeys.includes(projectKey)) return false;
    // An INV-SOD-01 finding says the configuration lets one person do both. Where this issue's history
    // is consulted, it decides whether this person did.
    if (v.invariant === 'INV-SOD-01' && approvalHistory) return false;
    return !v.subject.archetypeId || v.subject.archetypeId === actorClass;
  });
  // Jira has already let this person try the step. For somebody external at an approval or deployment that
  // is the violation itself, whether or not any state the model can reach brings them here.
  const attempted = actor.isExternalContractor ? transitions.filter(isPrivilegedStep) : [];
  const reasons = [
    ...new Set([...found.map((v) => `${v.invariant}: ${v.description}`), ...attempted.map((t) => `INV-ESC-02: ${escalationDescription(t)}`)]),
  ];
  if (approvalHistory) {
    const reason = await historyReason(model, approvalHistory, issueKey, actorAccountId);
    if (reason) reasons.push(reason);
  }
  return reasons.length ? block(reasons.join(' Also: ')) : { result: true };
}

/** Why this issue's own history stops the actor approving it, or null when it does not. */
export async function historyReason(model: GovernanceModel, load: (issueKey: string) => Promise<IssueHistory>, issueKey: string, actorAccountId: string): Promise<string | null> {
  let history: IssueHistory;
  try {
    history = await load(issueKey);
  } catch (error) {
    return `the history of ${issueKey} could not be read (${error instanceof Error ? error.message : String(error)}), so self-approval cannot be ruled out.`;
  }
  if (!history.complete) return `the history of ${issueKey} is too long to read completely, so self-approval cannot be ruled out.`;
  return selfApprovalReason(model, analyzeAuthorship(history, model), actorAccountId, issueKey);
}

/**
 * Runtime gate for a transition that carries the Invariant validator. An administrator attaches it on
 * purpose, so it fails closed unless that project has been set to audit-open.
 */
export async function evaluateTransition(store: ModelStore, event: ValidatorEvent, options: ValidatorOptions = {}): Promise<ValidatorResult> {
  try {
    const key = event.issue?.key;
    const projectKey = key?.slice(0, key.lastIndexOf('-'));
    const from = event.transition?.from?.id;
    const to = event.transition?.to?.id;
    if (!key || !projectKey || !from || !to) return block('the transition request is incomplete, so it cannot be verified.');
    const mode = await store.get<ValidatorMode>(storeKeys.validatorMode(projectKey));
    let decision: ValidatorResult;
    try {
      decision = await decideTransition(
        store,
        { issueKey: key, projectKey, fromStatusId: from, toStatusId: to, actorAccountId: options.actorAccountId ?? event.user?.accountId ?? null },
        options.issueLoader,
        undefined,
        options.actorLoader,
      );
    } catch (error) {
      decision = block(`verification failed (${error instanceof Error ? error.message : String(error)}), so this approval cannot be judged.`);
    }
    // Only the exact opt-out value relaxes enforcement.
    if (mode === 'audit-open' && !decision.result) {
      (options.log ?? console.warn)(`[audit-open] ${key} ${from} -> ${to} would be blocked. ${decision.errorMessage}`);
      return { result: true };
    }
    return decision;
  } catch (error) {
    return block(`verification failed (${error instanceof Error ? error.message : String(error)}), so this approval cannot be judged.`);
  }
}
