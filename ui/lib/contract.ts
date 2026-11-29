import type { CallerPermissions } from '../../src/adapters/jiraCaller';
import type { PatchOperation, PatchResult } from '../../src/adapters/jiraPatch';
import type { SeedResult } from '../../src/adapters/jiraSeed';
import type { RepairResult } from '../../src/engine/cegarRepair';
import type { VerificationResult } from '../../src/engine/modelChecker';
import type { PanelPage, UiResolverKey } from '../../src/resolvers/uiResolver';
import type { ScanReport, ValidatorMode, WorkingMeta } from '../../src/services/actions';
import type { GovernanceModel } from '../../src/types/governance';

/** What src/resolvers/uiResolver.ts answers. Types only: nothing here reaches the bundle. */

export type { PatchOperation, PatchResult, PanelPage, RepairResult, ScanReport, SeedResult, UiResolverKey, ValidatorMode, WorkingMeta };

export interface BlueprintEntry {
  id: string;
  title: string;
  framework: string;
  projects: string[];
  users: number;
  statuses: number;
  transitions: number;
}

export interface ProjectEnforcement {
  projectKey: string;
  mode: ValidatorMode;
  hasEnforcedModel: boolean;
}

export interface BootstrapState {
  ok: true;
  caller: CallerPermissions & { warning?: string };
  origin: WorkingMeta;
  model: GovernanceModel;
  verification: VerificationResult;
  blueprints: BlueprintEntry[];
  enforcement: ProjectEnforcement[];
  /** The last live scan's report, while its model is loaded. */
  scan: ScanReport | null;
  notice?: string;
}

export interface SourceResult {
  ok: true;
  origin: WorkingMeta;
  model: GovernanceModel;
  verification: VerificationResult;
  scan?: ScanReport;
  enforcement?: { savedProjects: string[]; reason?: string };
}

export interface RepairResponse {
  ok: true;
  origin: WorkingMeta;
  repair: RepairResult;
  preview: PatchResult | null;
}

export interface LiveOutcome {
  verification: VerificationResult | null;
  manualSteps: PatchOperation[];
  enforcementUpdated: boolean;
  note: string | null;
}

export interface ApplyResponse {
  ok: true;
  appliedLive: boolean;
  simulated: boolean;
  model: GovernanceModel;
  verification: VerificationResult;
  preview: PatchResult;
  live?: LiveOutcome;
  /** Fresh report from the rescan after a live apply. */
  scan?: ScanReport;
  note?: string;
}

export type DeletedData = Pick<SourceResult, 'ok' | 'origin' | 'model' | 'verification'> & { scan: null };

export interface PurgeResult {
  ok: true;
  projectKey: string;
  mode: ValidatorMode;
  hasEnforcedModel: false;
}

export interface PanelCertificate {
  status: 'NO_LIVE_MODEL' | 'PROVEN' | 'VIOLATIONS' | 'INCOMPLETE';
  digest: string | null;
  soundness: 'exact' | 'modulo-opaque-rules' | null;
  violationCount: number;
  invariants: string[];
  /** Checks that had nothing to test in the saved model. */
  emptyChecks: string[];
  /** Checks whose clean result rests on something the scan assumed. */
  assumedChecks: string[];
  scannedAt: string | null;
  mode: ValidatorMode;
}

export interface PanelSod {
  canCurrentUserApprove: boolean | null;
  reason: string;
  priorSubmitters: Array<{ accountId: string; displayName: string; transitionName: string; at: string }>;
}

export interface PanelState {
  ok: true;
  issueKey: string;
  projectKey: string;
  status: { id: string; name: string; category: string };
  security: { secured: boolean; levelName: string | null };
  sod: PanelSod;
  confluence: { pages: PanelPage[]; warnings: string[] };
  certificate: PanelCertificate;
}
