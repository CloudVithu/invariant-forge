import { scanConfluencePagesExposure, scanIssueConfluenceLinks } from '../adapters/confluenceAdapter';
import { fetchGroupMembers } from '../adapters/jiraDirectory';
import {
  buildJiraPatchPreviewAndApply,
  loadIssueHistory,
  scanLiveJiraGovernance,
  seedDemoWorkflowToJira,
  verifyCallerPermissions,
  type CallerPermissions,
  type LiveSource,
} from '../adapters/jiraGovernanceAdapter';
import { asUserApi, jira, needsConsent, required, route, type ProductApi } from '../adapters/productApi';
import { BLUEPRINT_IDS, loadBlueprint, parseBlueprintId } from '../blueprints';
import { synthesizeRepair, type RepairResult } from '../engine/cegarRepair';
import { evalTransition, securityConfigured, startsFrom, Tri } from '../engine/guardEval';
import { validateModel, verifyGovernanceModel, type VerificationResult } from '../engine/modelChecker';
import {
  decideTransition,
  loadBlueprintAction,
  repairAction,
  saveWorkingModel,
  storeKeys,
  traceAction,
  verifyAction,
  type ModelStore,
  type ScanReport,
  type ValidatorMode,
  type WorkingMeta,
  historyReason,
} from '../services/actions';
import { analyzeAuthorship, type IssueHistory } from '../services/changelogSod';
import { eraseCallerData } from '../services/privacyLifecycle';
import { registerProjects, unregisterCaller, unregisterProject } from '../services/privacyRegistry';
import type { GovernanceModel } from '../types/governance';

export const UI_RESOLVER_KEYS = [
  'verify',
  'trace',
  'repair',
  'loadBlueprint',
  'getBootstrapState',
  'selectModelSource',
  'runMilpRepair',
  'applyMilpRepair',
  'seedDemoWorkflow',
  'setValidatorMode',
  'deleteMyStoredData',
  'purgeProjectEnforcedModel',
  'getIssueCompliancePanel',
] as const;

export type UiResolverKey = (typeof UI_RESOLVER_KEYS)[number];

export interface UiRequest {
  payload: any;
  /** The caller, taken from the invocation context only. */
  accountId: string | null;
  context: any;
}

export interface UiDependencies {
  store: ModelStore;
  api?: () => ProductApi;
  now?: () => Date;
}

/** Forge UI invocations are limited to 25 s, so the heavy work gets explicit budgets. */
const VERIFY_BUDGET_MS = 12_000;
const REPAIR_BUDGET_MS = 8_000;
/** Leaves time to store and return what was found, however long the calls before it took. */
const INVOCATION_BUDGET_MS = 20_000;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,19}$/i;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,19}-\d{1,10}$/i;

type Failure = { ok: false; error: string };
const fail = (error: string, extra: Record<string, unknown> = {}) => ({ ok: false as const, error, ...extra });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const verify = (model: GovernanceModel, startedAt = performance.now()): VerificationResult =>
  verifyGovernanceModel(model, { deadline: Math.min(performance.now() + VERIFY_BUDGET_MS, startedAt + INVOCATION_BUDGET_MS) });

function blueprintCatalog() {
  return BLUEPRINT_IDS.map((id) => {
    const m = loadBlueprint(id);
    return {
      id,
      title: m.title,
      framework: m.framework,
      projects: m.projects.map((p) => p.projectKey),
      users: m.users.length,
      statuses: m.statuses.length,
      transitions: m.transitions.length,
    };
  });
}

function stringList(value: unknown, pattern: RegExp, what: string, max: number): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > max || !value.every((v) => typeof v === 'string' && pattern.test(v))) {
    throw new Error(`Invalid ${what}.`);
  }
  return value as string[];
}

export function createUiHandlers({ store, api = asUserApi, now = () => new Date() }: UiDependencies): Record<UiResolverKey, (request: UiRequest) => Promise<unknown>> {
  /** Wraps a handler that needs a signed-in caller and must answer with an error object, except to ask for consent. */
  const signedIn =
    (handler: (accountId: string, request: UiRequest) => Promise<unknown>) =>
    async (request: UiRequest): Promise<unknown> => {
      if (!request.accountId) return fail('A signed-in user is required.');
      try {
        return await handler(request.accountId, request);
      } catch (error) {
        if (needsConsent(error)) throw error;
        return fail(message(error));
      }
    };

  async function callerOrNone(accountId: string): Promise<CallerPermissions & { warning?: string }> {
    try {
      return await verifyCallerPermissions(api());
    } catch (error) {
      if (needsConsent(error)) throw error;
      return { isJiraAdmin: false, canBrowse: false, accountId, displayName: '', warning: message(error) };
    }
  }

  async function requireAdmin(what: string): Promise<void> {
    if (!(await verifyCallerPermissions(api())).isJiraAdmin) throw new Error(`${what} needs the Administer Jira permission.`);
  }

  const modeOf = async (projectKey: string): Promise<ValidatorMode> =>
    (await store.get<ValidatorMode>(storeKeys.validatorMode(projectKey))) === 'audit-open' ? 'audit-open' : 'enforce-closed';

  /** Makes a scanned configuration the one the validator enforces. Callers must have checked admin. */
  async function saveEnforcedModel(model: GovernanceModel, result: VerificationResult): Promise<string[]> {
    const keys = model.projects.map((p) => p.projectKey);
    await registerProjects(store, keys);
    for (const projectKey of keys) {
      await store.set(storeKeys.live(projectKey), model);
      await store.set(storeKeys.liveMeta(projectKey), { scannedAt: now().toISOString(), digest: result.certificate?.digest ?? null });
    }
    return keys;
  }

  const metaOf = async (accountId: string, model: GovernanceModel): Promise<WorkingMeta> =>
    (await store.get<WorkingMeta>(storeKeys.workingMeta(accountId))) ?? {
      source: model.framework === 'CUSTOM_LIVE' ? 'live' : model.modelId.replace(/^blueprint-/, ''),
      simulated: false,
      appliedLive: false,
    };

  /** The caller's working model, seeding SOX on first use so that no screen starts empty. */
  async function workingModel(accountId: string): Promise<{ model: GovernanceModel; notice?: string }> {
    let notice: string | undefined;
    const stored = await store.get(storeKeys.working(accountId));
    if (stored) {
      try {
        validateModel(stored);
        return { model: stored };
      } catch (error) {
        notice = `Your stored model could not be read (${message(error)}), so the SOX example was loaded.`;
      }
    }
    const model = loadBlueprint('sox');
    await saveWorkingModel(store, accountId, model, { source: 'sox', simulated: false, appliedLive: false }, now());
    return { model, notice };
  }

  const liveSourceFor = async (accountId: string, model: GovernanceModel) =>
    model.framework === 'CUSTOM_LIVE' ? await store.get<LiveSource>(storeKeys.liveSource(accountId)) : undefined;

  /** Kept with the model it describes, so that a report can never be shown next to a different scan. */
  const saveScanReport = (accountId: string, scan: { model: GovernanceModel } & ScanReport) =>
    store.set(storeKeys.scanReport(accountId), {
      modelId: scan.model.modelId,
      warnings: scan.warnings,
      excludedProjects: scan.excludedProjects,
      classifications: scan.classifications,
    });

  async function scanReportFor(accountId: string, model: GovernanceModel, origin: WorkingMeta): Promise<ScanReport | null> {
    if (origin.source !== 'live') return null;
    const stored = await store.get<ScanReport & { modelId: string }>(storeKeys.scanReport(accountId));
    if (!stored || stored.modelId !== model.modelId) return null;
    return { warnings: stored.warnings, excludedProjects: stored.excludedProjects, classifications: stored.classifications };
  }

  const repairWorking = (model: GovernanceModel): RepairResult => synthesizeRepair(model, { maxRuntimeMs: REPAIR_BUDGET_MS });

  const handlers: Record<UiResolverKey, (request: UiRequest) => Promise<unknown>> = {
    verify: ({ payload, accountId }) => verifyAction(store, accountId, payload),
    trace: ({ payload, accountId }) => traceAction(store, accountId, payload),
    repair: ({ payload, accountId }) => repairAction(store, accountId, payload),
    loadBlueprint: ({ payload, accountId }) => loadBlueprintAction(store, accountId, payload),

    getBootstrapState: signedIn(async (accountId) => {
      const caller = await callerOrNone(accountId);
      const startedAt = performance.now();
      const { model, notice } = await workingModel(accountId);
      const verification = verify(model, startedAt);
      const enforcement =
        model.framework === 'CUSTOM_LIVE'
          ? await Promise.all(
              model.projects.map(async ({ projectKey }) => ({
                projectKey,
                mode: await modeOf(projectKey),
                hasEnforcedModel: (await store.get(storeKeys.live(projectKey))) !== undefined,
              })),
            )
          : [];
      const origin = await metaOf(accountId, model);
      return {
        ok: true,
        caller,
        origin,
        model,
        verification,
        scan: await scanReportFor(accountId, model, origin),
        blueprints: blueprintCatalog(),
        enforcement,
        ...(notice ? { notice } : {}),
      };
    }),

    selectModelSource: signedIn(async (accountId, { payload }) => {
      const source = String(payload.source ?? '');
      const projectKeys = stringList(payload.projectKeys, PROJECT_KEY, 'projectKeys', 25);
      const confluencePageIds = stringList(payload.confluencePageIds, /^\d{1,20}$/, 'confluencePageIds', 20);
      if (source !== 'live') {
        const id = (BLUEPRINT_IDS as string[]).includes(source) ? parseBlueprintId(source) : null;
        if (!id) return fail(`Unknown source "${source}". Use ${BLUEPRINT_IDS.join(', ')} or live.`);
        const model = loadBlueprint(id);
        const origin: WorkingMeta = { source: id, simulated: false, appliedLive: false };
        await saveWorkingModel(store, accountId, model, origin, now());
        return { ok: true, origin, model, verification: verify(model) };
      }

      const startedAt = performance.now();
      const caller = await verifyCallerPermissions(api());
      const scan = await scanLiveJiraGovernance({ projectKeys: projectKeys?.map((k) => k.toUpperCase()), confluencePageIds, scannedBy: accountId }, api());
      const verification = verify(scan.model, startedAt);
      const origin: WorkingMeta = { source: 'live', simulated: false, appliedLive: false };
      await saveWorkingModel(store, accountId, scan.model, origin, now());
      await store.set(storeKeys.liveSource(accountId), scan.source);
      await saveScanReport(accountId, scan);

      let enforcement: { savedProjects: string[]; reason?: string };
      if (!caller.isJiraAdmin) {
        enforcement = { savedProjects: [], reason: "Only a Jira administrator's scan becomes the enforced model." };
      } else if (!verification.complete || scan.model.inputGaps?.some((g) => g.blocksProof)) {
        enforcement = { savedProjects: [], reason: 'Parts of the settings could not be read, so the saved check was left unchanged.' };
      } else {
        enforcement = { savedProjects: await saveEnforcedModel(scan.model, verification) };
      }
      return {
        ok: true,
        origin,
        model: scan.model,
        verification,
        scan: { warnings: scan.warnings, excludedProjects: scan.excludedProjects, classifications: scan.classifications },
        enforcement,
      };
    }),

    runMilpRepair: signedIn(async (accountId) => {
      const { model } = await workingModel(accountId);
      const repair = repairWorking(model);
      const preview =
        repair.status === 'REPAIRED'
          ? await buildJiraPatchPreviewAndApply(model, repair.selectedKnobs, false, { source: await liveSourceFor(accountId, model) })
          : null;
      return { ok: true, origin: await metaOf(accountId, model), repair, preview };
    }),

    applyMilpRepair: signedIn(async (accountId, { payload }) => {
      const startedAt = performance.now();
      const applyLive = payload.applyLive === true;
      const current = (await workingModel(accountId)).model;
      const meta = await metaOf(accountId, current);
      // After a simulation the working model is already patched; the patch must be rebuilt from what came before.
      const base = (meta.simulated ? await store.get(storeKeys.repairBase(accountId)) : undefined) ?? current;
      if (applyLive) {
        if (base.framework !== 'CUSTOM_LIVE') return fail('Only a model from a live scan can be applied to Jira.', { appliedLive: false });
        await requireAdmin('Applying changes to Jira');
      }
      const repair = repairWorking(base);
      if (repair.status !== 'REPAIRED') {
        const why =
          repair.status === 'ALREADY_COMPLIANT' ? 'No problems were found, so there is nothing to apply.' : `No checked fix: ${repair.status}. ${repair.reason ?? ''}`.trim();
        return fail(why, { appliedLive: false, status: repair.status, blocking: repair.blocking });
      }
      const source = await liveSourceFor(accountId, base);
      const preview = await buildJiraPatchPreviewAndApply(base, repair.selectedKnobs, applyLive, { api: api(), source });
      const patched = repair.patchedModel!;

      const simulate = async () => {
        await store.set(storeKeys.repairBase(accountId), base);
        await saveWorkingModel(store, accountId, patched, { source: meta.source, simulated: true, appliedLive: false }, now());
      };
      if (!applyLive) {
        await simulate();
        return {
          ok: true,
          appliedLive: false,
          simulated: true,
          model: patched,
          verification: repair.finalVerification,
          preview,
          note: 'This was a test on a copy: nothing changed in Jira or in the saved check.',
        };
      }
      if (!preview.appliedLive) return fail(preview.reason ?? 'Nothing was applied.', { appliedLive: false, preview });

      // Enforce what Jira now holds, never the proposal: manual steps may still be outstanding.
      const actual = preview.rescanned;
      let live: VerificationResult | null = null;
      let enforcementUpdated = false;
      if (actual) {
        live = verify(actual.model, startedAt);
        await store.set(storeKeys.liveSource(accountId), actual.source);
        await saveScanReport(accountId, actual);
        if (live.complete && !actual.model.inputGaps?.some((g) => g.blocksProof)) {
          await saveEnforcedModel(actual.model, live);
          enforcementUpdated = true;
        }
      }
      const manualSteps = preview.operations.filter((o) => o.status === 'manual');
      const settled = actual !== undefined && live !== null && live.violations.length === 0 && manualSteps.length === 0;
      if (settled) await saveWorkingModel(store, accountId, actual.model, { source: 'live', simulated: false, appliedLive: true }, now());
      else {
        await store.set(storeKeys.repairBase(accountId), actual?.model ?? base);
        await saveWorkingModel(store, accountId, patched, { source: meta.source, simulated: true, appliedLive: true }, now());
      }
      return {
        ok: true,
        appliedLive: true,
        simulated: !settled,
        model: settled ? actual.model : patched,
        verification: settled ? live : repair.finalVerification,
        ...(actual ? { scan: { warnings: actual.warnings, excludedProjects: actual.excludedProjects, classifications: actual.classifications } } : {}),
        live: { verification: live, manualSteps, enforcementUpdated, note: preview.reason },
        preview,
      };
    }),

    seedDemoWorkflow: signedIn(async (_accountId, { payload }) => {
      const id = parseBlueprintId(String(payload.blueprintId ?? ''));
      return id ? seedDemoWorkflowToJira(id, api()) : fail(`Unknown blueprint. Use one of: ${BLUEPRINT_IDS.join(', ')}.`);
    }),

    setValidatorMode: signedIn(async (_accountId, { payload }) => {
      const projectKey = String(payload.projectKey ?? '').toUpperCase();
      const mode = payload.mode;
      if (!PROJECT_KEY.test(projectKey)) return fail('Invalid projectKey.');
      if (mode !== 'enforce-closed' && mode !== 'audit-open') return fail('mode must be enforce-closed or audit-open.');
      await requireAdmin('Changing enforcement');
      await store.set(storeKeys.validatorMode(projectKey), mode);
      return { ok: true, projectKey, mode };
    }),

    // Only ever the caller's own data: the account comes from the invocation context, not the request.
    deleteMyStoredData: signedIn(async (accountId) => {
      await eraseCallerData(store, accountId);
      await unregisterCaller(store, accountId);
      // Shown from memory. Saving it would store this account again.
      const model = loadBlueprint('sox');
      return { ok: true, origin: { source: 'sox', simulated: false, appliedLive: false }, model, verification: verify(model), scan: null };
    }),

    purgeProjectEnforcedModel: signedIn(async (_accountId, { payload }) => {
      const projectKey = String(payload.projectKey ?? '').toUpperCase();
      if (!PROJECT_KEY.test(projectKey)) return fail('Invalid projectKey.');
      await requireAdmin('Purging an enforced model');
      await store.delete(storeKeys.live(projectKey));
      await store.delete(storeKeys.liveMeta(projectKey));
      if (payload.includeValidatorMode === true) await store.delete(storeKeys.validatorMode(projectKey));
      await unregisterProject(store, projectKey);
      return { ok: true, projectKey, mode: await modeOf(projectKey), hasEnforcedModel: false };
    }),

    getIssueCompliancePanel: async ({ payload, accountId, context }) => {
      if (!accountId) return fail('A signed-in user is required.');
      try {
        return await issuePanel(store, api(), accountId, String(payload.issueKey ?? context?.extension?.issue?.key ?? ''), modeOf);
      } catch (error) {
        if (needsConsent(error)) throw error;
        return fail(message(error));
      }
    },
  };
  return handlers;
}

// ---------------------------------------------------------------------------------------------------
// Issue panel
// ---------------------------------------------------------------------------------------------------

export interface PanelPage {
  pageId: string;
  title: string;
  state: 'EXPOSED' | 'POSSIBLY_EXPOSED' | 'RESTRICTED_TO_CLEARED' | 'UNVERIFIED';
  exposedGroups: string[];
  /** Why nothing could be established; present only for an unverified page. */
  reason?: string;
}

const EXTERNAL_GROUP = /contractor|vendor|external|partner|outsourc|guest/i;

async function linkedPageExposure(api: ProductApi, issueKey: string, model: GovernanceModel | undefined) {
  const linked = await scanIssueConfluenceLinks(issueKey, api);
  const warnings = [...linked.warnings];
  const notChecked: PanelPage[] = linked.unchecked.map(({ key, title, reason }) => ({ pageId: key, title, state: 'UNVERIFIED', exposedGroups: [], reason }));
  if (linked.pageIds.length === 0) return { pages: notChecked, warnings };
  const exposure = await scanConfluencePagesExposure(linked.pageIds, api);
  warnings.push(...exposure.warnings);

  const verdicts = new Map<string, Promise<'uncleared' | 'cleared' | 'unknown'>>();
  const classify = (group: string) => {
    let verdict = verdicts.get(group);
    if (!verdict) {
      const known = model?.users.filter((u) => u.groups.includes(group)) ?? [];
      verdict = known.length
        ? Promise.resolve(known.some((u) => !u.clearedForPhiAndFinancials) ? 'uncleared' : 'cleared')
        : fetchGroupMembers(api, group, 2).then(({ members, status, truncated }) => {
            if (EXTERNAL_GROUP.test(group) && members.length) return 'uncleared';
            if (status || truncated) return 'unknown';
            return members.some((m) => m.accountType === 'customer') ? 'uncleared' : 'cleared';
          });
      verdicts.set(group, verdict);
    }
    return verdict;
  };

  const pages: PanelPage[] = [];
  for (const { pageId, title } of linked.links) {
    const link = exposure.links.find((l) => l.pageId === pageId);
    if (!link) {
      pages.push({ pageId, title, state: 'UNVERIFIED', exposedGroups: [], reason: 'The app could not read this page or who can open it.' });
      continue;
    }
    const results = await Promise.all(link.allowedGroups.map(async (g) => ({ g, verdict: await classify(g) })));
    const exposedGroups = results.filter((r) => r.verdict === 'uncleared').map((r) => r.g);
    const unjudged = results.filter((r) => r.verdict === 'unknown').length;
    const doubts = [
      exposure.unresolvedPageIds.includes(pageId) ? 'Some who can read it could not be identified.' : '',
      (exposure.userReaders[pageId]?.length ?? 0) > 0 ? 'People have access individually, and this panel does not check individual people.' : '',
      unjudged ? `The members of ${unjudged} group${unjudged === 1 ? '' : 's'} could not all be checked.` : '',
    ].filter(Boolean);
    const exposed = link.anonymousAccess || exposedGroups.length > 0;
    const state = exposed ? (link.viewersUpperBound ? 'POSSIBLY_EXPOSED' : 'EXPOSED') : doubts.length ? 'UNVERIFIED' : 'RESTRICTED_TO_CLEARED';
    pages.push({
      pageId,
      title: link.title,
      state,
      exposedGroups,
      ...(state === 'UNVERIFIED' ? { reason: doubts.join(' ') } : {}),
    });
  }
  return { pages: [...pages, ...notChecked], warnings };
}

const NOT_IN_SCAN =
  'Your account was not in the last scan, so this panel does not assess it. Where the Invariant approval gate is on a step, it checks your current access when you try it.';

async function issuePanel(
  store: ModelStore,
  api: ProductApi,
  accountId: string,
  issueKey: string,
  modeOf: (projectKey: string) => Promise<ValidatorMode>,
): Promise<unknown | Failure> {
  if (!ISSUE_KEY.test(issueKey)) return fail('Invalid work item key.');
  // Read as the user first: someone who cannot see the issue learns nothing about it.
  const issue = required(await jira(api, route`/rest/api/3/issue/${issueKey}?fields=status,security,assignee,reporter,creator,project`), `work item ${issueKey}`);
  const fields = issue.fields ?? {};
  const projectKey: string = fields.project?.key ?? issueKey.slice(0, issueKey.lastIndexOf('-'));
  const statusId = String(fields.status?.id ?? '');
  const model = await store.get(storeKeys.live(projectKey));
  const liveMeta = await store.get<{ scannedAt: string }>(storeKeys.liveMeta(projectKey));
  const verification = model ? verify(model) : null;
  const mode = await modeOf(projectKey);

  const violations = verification?.violations.filter((v) => v.projectKeys.length === 0 || v.projectKeys.includes(projectKey)) ?? [];
  const certificate = {
    status: !verification ? 'NO_LIVE_MODEL' : verification.certificate ? 'PROVEN' : violations.length ? 'VIOLATIONS' : 'INCOMPLETE',
    digest: verification?.certificate?.digest ?? null,
    soundness: verification?.certificate?.soundness ?? null,
    violationCount: violations.length,
    invariants: [...new Set(violations.map((v) => v.invariant))],
    emptyChecks: verification?.emptyChecks.map((e) => e.invariant) ?? [],
    assumedChecks: verification?.assumedChecks.map((e) => e.invariant) ?? [],
    scannedAt: liveMeta?.scannedAt ?? null,
    mode,
  };

  let history: IssueHistory | null = null;
  let historyError = '';
  try {
    history = await loadIssueHistory(issueKey, api);
  } catch (error) {
    historyError = message(error);
  }

  let sod: { canCurrentUserApprove: boolean | null; reason: string; priorSubmitters: Array<{ accountId: string; displayName: string; transitionName: string; at: string }> };
  if (!model || !verification) {
    sod = { canCurrentUserApprove: null, reason: 'There is no saved check for this project, so we cannot say whether you can approve.', priorSubmitters: [] };
  } else if (!history) {
    sod = { canCurrentUserApprove: null, reason: `The work item history could not be read: ${historyError}`, priorSubmitters: [] };
  } else {
    const authorship = analyzeAuthorship(history, model);
    const priorSubmitters = authorship.currentSubmitters.map(({ accountId: id, displayName, transitionName, at }) => ({ accountId: id, displayName, transitionName, at }));
    const approvals = model.transitions.filter((t) => t.type !== 'initial' && t.transitionClass === 'approve' && startsFrom(t, statusId));
    if (approvals.length === 0) {
      sod = { canCurrentUserApprove: null, reason: 'No approval is pending in the current status.', priorSubmitters };
    } else if (!model.users.some((u) => u.accountId === accountId && u.kind !== 'page-reader')) {
      // Only the validator looks a missed person up. This panel reads as the viewer, who usually may not.
      // What the history alone forbids holds for anybody, so that much can still be said. Never "eligible".
      const reason = await historyReason(model, async () => history!, issueKey, accountId);
      sod = { canCurrentUserApprove: reason ? false : null, reason: reason ?? NOT_IN_SCAN, priorSubmitters };
    } else {
      const user = model.users.find((u) => u.accountId === accountId);
      let allowed = false;
      let reason = '';
      for (const t of approvals) {
        // The same decision the validator makes, plus whether the configuration lets this user try.
        const gate = await decideTransition(
          store,
          { issueKey, projectKey, fromStatusId: statusId, toStatusId: t.toStatusId, actorAccountId: accountId },
          async () => history!,
          verification,
        );
        const permitted =
          user !== undefined &&
          [true, false].some(
            (isApprover) =>
              evalTransition(model, t, {
                user,
                projectKey,
                statusId,
                isAssignee: fields.assignee?.accountId === accountId,
                isApprover,
                isReporter: fields.reporter?.accountId === accountId,
                assigneeEmpty: !fields.assignee,
                approverEmpty: !isApprover,
                resolutionSet: false,
                securityActive: securityConfigured(model) && Boolean(fields.security),
              }) !== Tri.FALSE,
          );
        if (gate.result && permitted) {
          allowed = true;
          reason = `You may execute "${t.name}": this work item's history does not show it as your own work, and no other finding blocks it.`;
          break;
        }
        reason = gate.result
          ? `The verified configuration does not let you execute "${t.name}".`
          : (gate.errorMessage ?? '').replace(/^Invariant approval gate: /, '');
      }
      sod = { canCurrentUserApprove: allowed, reason, priorSubmitters };
    }
  }

  return {
    ok: true,
    issueKey,
    projectKey,
    status: { id: statusId, name: fields.status?.name ?? '', category: fields.status?.statusCategory?.key ?? '' },
    security: { secured: Boolean(fields.security), levelName: fields.security?.name ?? null },
    sod,
    confluence: await linkedPageExposure(api, issueKey, model),
    certificate,
  };
}
