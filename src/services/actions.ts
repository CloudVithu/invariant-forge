import { BLUEPRINT_IDS, loadBlueprint, parseBlueprintId } from '../blueprints';
import { synthesizeRepair, type RepairResult } from '../engine/cegarRepair';
import { startsFrom } from '../engine/guardEval';
import { CHECKED_INVARIANTS, verifyGovernanceModel, type InvariantId, type Violation, type VerificationResult, type WitnessStep } from '../engine/modelChecker';
import { buildQuotient } from '../engine/quotient';
import type { GovernanceModel } from '../types/governance';

/** The slice of Forge KVS these actions need. */
export interface ModelStore {
  get(key: string): Promise<GovernanceModel | undefined>;
  set(key: string, model: GovernanceModel): Promise<void>;
}

/** Working models are per caller: loading one never affects anybody else. */
const workingKey = (accountId: string) => `working-model:${accountId}`;
/** Verified live configuration of a project, consumed by the workflow validator. */
const liveKey = (projectKey: string) => `live-model:${projectKey}`;

type Failure = { ok: false; error: string };
const failure = (error: unknown): Failure => ({ ok: false, error: error instanceof Error ? error.message : String(error) });

async function resolveModel(store: ModelStore, accountId: string | null, requested: string | undefined): Promise<GovernanceModel> {
  const name = (requested ?? '').trim().toLowerCase();
  const blueprint = parseBlueprintId(name);
  if (blueprint) return loadBlueprint(blueprint);
  if (name !== '' && name !== 'working') throw new Error(`Unknown model "${requested}". Use ${BLUEPRINT_IDS.join(', ')} or working.`);
  const model = accountId ? await store.get(workingKey(accountId)) : undefined;
  if (!model) throw new Error(`No working model is loaded for you. Load a blueprint first, or name one of: ${BLUEPRINT_IDS.join(', ')}.`);
  return model;
}

export interface VerifySummary {
  ok: true;
  modelId: string;
  title: string;
  compliant: boolean;
  violations: Array<Pick<Violation, 'invariant' | 'title' | 'description' | 'projectKeys' | 'conditional' | 'missedBySyntacticLinter'> & { traceLength: number }>;
  warnings: VerificationResult['warnings'];
  certificate: VerificationResult['certificate'];
  quotientClassCount: number;
  exploredProductStates: number;
}

export async function verifyAction(store: ModelStore, accountId: string | null, input: { model?: string }): Promise<VerifySummary | Failure> {
  try {
    const model = await resolveModel(store, accountId, input.model);
    const r = verifyGovernanceModel(model);
    return {
      ok: true,
      modelId: model.modelId,
      title: model.title,
      // Without a complete search there is no certificate and hence no claim of compliance.
      compliant: r.certificate !== null,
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
  traces: Array<{ invariant: InvariantId; title: string; description: string; projectKeys: string[]; conditional: boolean; steps: WitnessStep[] }>;
}

export async function traceAction(store: ModelStore, accountId: string | null, input: { model?: string; invariant?: string }): Promise<TraceSummary | Failure> {
  try {
    const wanted = (input.invariant ?? '').trim().toUpperCase();
    if (wanted !== '' && !(CHECKED_INVARIANTS as string[]).includes(wanted))
      throw new Error(`Unknown invariant "${input.invariant}". Use one of: ${CHECKED_INVARIANTS.join(', ')}.`);
    const model = await resolveModel(store, accountId, input.model);
    const { violations } = verifyGovernanceModel(model);
    return {
      ok: true,
      modelId: model.modelId,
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
  blocking: string[];
  comparison?: RepairResult['comparison'];
}

export async function repairAction(
  store: ModelStore,
  accountId: string | null,
  input: { model?: string; includeNaiveComparison?: boolean | string },
): Promise<RepairSummary | Failure> {
  try {
    const model = await resolveModel(store, accountId, input.model);
    const r = synthesizeRepair(model);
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
      blocking: r.blocking,
      // Comparison metrics are only computed for a proven repair.
      comparison: wantComparison && r.status === 'REPAIRED' ? r.comparison : undefined,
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
    await store.set(workingKey(accountId), model);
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
  user?: { accountId?: string };
}

export interface ValidatorResult {
  result: boolean;
  errorMessage?: string;
}

/**
 * Runtime gate for a transition that carries the Invariant validator. An administrator attaches it on
 * purpose, so it fails closed: what cannot be verified is blocked, with the reason.
 */
export async function evaluateTransition(store: ModelStore, event: ValidatorEvent): Promise<ValidatorResult> {
  const block = (why: string): ValidatorResult => ({ result: false, errorMessage: `Invariant Compliance Gate: ${why}` });
  try {
    const key = event.issue?.key;
    const projectKey = key?.slice(0, key.lastIndexOf('-'));
    const from = event.transition?.from?.id;
    const to = event.transition?.to?.id;
    const accountId = event.user?.accountId;
    if (!projectKey || !from || !to || !accountId) return block('the transition request is incomplete, so it cannot be verified.');

    const model = await store.get(liveKey(projectKey));
    if (!model) return block(`no verified governance model exists for project ${projectKey}. Ask a Jira administrator to run Invariant for this project.`);
    const transitions = model.transitions.filter((t) => startsFrom(t, from) && t.toStatusId === to);
    if (transitions.length === 0) return block('this transition is not part of the verified governance model. The model needs to be refreshed.');
    const q = buildQuotient(model);
    const actor = q.archetypeOf(accountId);
    if (!actor) return block('your account is not part of the verified governance model. The model needs to be refreshed.');

    const r = verifyGovernanceModel(model);
    if (!r.complete) return block('verification did not finish, so compliance cannot be established.');
    const ids = new Set(transitions.map((t) => t.id));
    const hit = r.violations.find((v) => {
      if (!v.subject.transitionId || !ids.has(v.subject.transitionId)) return false;
      if (v.projectKeys.length > 0 && !v.projectKeys.includes(projectKey)) return false;
      return !v.subject.archetypeId || v.subject.archetypeId === actor.id;
    });
    return hit ? block(`${hit.invariant}: ${hit.description}`) : { result: true };
  } catch (error) {
    return block(`verification failed (${error instanceof Error ? error.message : String(error)}), so compliance cannot be established.`);
  }
}
