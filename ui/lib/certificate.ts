import type { InvariantId, VerificationResult } from '../../src/engine/modelChecker';
import type { WorkingMeta } from '../../src/services/actions';
import { STAND_IN_ACCOUNT_ID, type GovernanceModel } from '../../src/types/governance';

export interface InvariantInfo {
  id: InvariantId;
  name: string;
  /** What the check means, for a reader who does not know the notation. */
  plain: string;
  /** What the checker establishes, in CTL over the product automaton. */
  formulas: string[];
}

export const INVARIANTS: InvariantInfo[] = [
  { id: 'INV-SOD-01', name: 'Segregation of duties', plain: 'Nobody can both submit and approve the same item.', formulas: ['for all users u: AG not (submitted(u) and approved(u))'] },
  { id: 'INV-ESC-02', name: 'No contractor escalation', plain: 'Nobody identified as external can approve or deploy.', formulas: ['for all contractors u: AG not (executes(u, approve) or executes(u, deploy))'] },
  { id: 'INV-DLK-03', name: 'Deadlock freedom', plain: 'Work cannot get stuck, and somebody can create it.', formulas: ['for all statuses s outside DONE: AG (at(s) implies EF not at(s))', 'for at least one user u: enabled(u, create)'] },
  {
    id: 'INV-PHI-04',
    name: 'Confidentiality',
    plain: 'Confidential items and their linked pages stay with cleared people.',
    formulas: ['for all uncleared users u: AG (confidential implies not views(u))', 'AG (confidential implies AX confidential)', 'for all linked pages p: every viewer of p is cleared'],
  },
  { id: 'INV-INT-05', name: 'Resolution integrity', plain: 'Done items have a resolution, and unfinished items do not.', formulas: ['AG (status is DONE if and only if resolution is set)'] },
];

export const FRAMEWORK_MAP: Array<{ framework: string; control: string; invariants: InvariantId[] }> = [
  { framework: 'SOX 404 ITGC', control: 'Change management: segregation of duties', invariants: ['INV-SOD-01', 'INV-ESC-02', 'INV-INT-05'] },
  { framework: 'HIPAA section 164.312(a)(1)', control: 'Access control to ePHI', invariants: ['INV-PHI-04', 'INV-ESC-02'] },
  { framework: 'FDA 21 CFR Part 11, section 11.10', control: 'Operational sequencing (f) and authority checks (g)', invariants: ['INV-SOD-01', 'INV-DLK-03', 'INV-INT-05'] },
  { framework: 'ISO 27001 A.9', control: 'Access control (2013 numbering)', invariants: ['INV-ESC-02', 'INV-PHI-04'] },
];

/** Why each check that was not really tested was not. */
export function untestedChecks(result: VerificationResult): Map<InvariantId, 'nothing to check' | 'assumed'> {
  return new Map([
    ...result.emptyChecks.map((e) => [e.invariant, 'nothing to check'] as const),
    ...result.assumedChecks.map((e) => [e.invariant, 'assumed'] as const),
  ]);
}

export const MAPPING_NOTE = 'This is our own matching of checks to controls. No auditor has reviewed it, and it is not a finding of compliance.';

type Shortfall = 'found problems' | 'nothing to check' | 'assumed' | 'not established';

/** Why each check that was not both tested and passed falls short. */
function shortfalls(model: GovernanceModel, result: VerificationResult): Map<InvariantId, Shortfall> {
  const untested = untestedChecks(result);
  // A stopped search, or something unread that could hide a problem, leaves a clean row meaning nothing.
  const unfinished = !result.complete || model.inputGaps?.some((g) => g.blocksProof) === true;
  const exitUnproven = result.warnings.some((w) => w.code === 'PROGRESS_UNDECIDABLE');
  const short = new Map<InvariantId, Shortfall>();
  for (const { id } of INVARIANTS) {
    const reason = untested.get(id);
    if (result.violations.some((v) => v.invariant === id)) short.set(id, 'found problems');
    else if (reason) short.set(id, reason);
    else if (unfinished || (id === 'INV-DLK-03' && exitUnproven)) short.set(id, 'not established');
  }
  return short;
}

/** A control is listed only when every check named for it was tested and passed. */
export function evidenceFor(model: GovernanceModel, result: VerificationResult): typeof FRAMEWORK_MAP {
  const short = shortfalls(model, result);
  return FRAMEWORK_MAP.filter((f) => f.invariants.every((i) => !short.has(i)));
}

/** The controls left out, each with the checks that kept it out. */
export function evidenceNotShown(model: GovernanceModel, result: VerificationResult): Array<{ framework: string; control: string; because: string }> {
  const short = shortfalls(model, result);
  const name = (id: InvariantId) => INVARIANTS.find((i) => i.id === id)!.name;
  return FRAMEWORK_MAP.filter((f) => f.invariants.some((i) => short.has(i))).map(({ framework, control, invariants }) => ({
    framework,
    control,
    because: invariants.filter((i) => short.has(i)).map((i) => `${name(i)} (${short.get(i)})`).join(', '),
  }));
}

export const EGRESS_STATEMENT = '0 B external egress: the manifest declares no external hosts, and solving runs inside Forge.';

export type CertificateScope = 'blueprint' | 'live-scan' | 'simulated-repair';

export function certificateScope(origin: WorkingMeta): CertificateScope {
  return origin.simulated ? 'simulated-repair' : origin.source === 'live' ? 'live-scan' : 'blueprint';
}

/** The document behind "Copy certificate JSON"; null when nothing is certified. */
export function certificateDocument(model: GovernanceModel, result: VerificationResult, origin: WorkingMeta, exportedAt: string) {
  if (!result.certificate) return null;
  return {
    format: 'invariant-certificate/1',
    exportedAt,
    /** A simulated repair is not what Jira holds. */
    scope: certificateScope(origin),
    model: {
      id: model.modelId,
      title: model.title,
      framework: model.framework,
      projects: model.projects.map((p) => p.projectKey),
      principals: model.users.filter((u) => !u.kind && u.accountId !== STAND_IN_ACCOUNT_ID).length,
      includesStandInForOtherUsers: model.users.some((u) => u.accountId === STAND_IN_ACCOUNT_ID),
      apps: model.users.filter((u) => u.kind === 'app').length,
      pageReaders: model.users.filter((u) => u.kind === 'page-reader').length,
      statuses: model.statuses.length,
      transitions: model.transitions.length,
    },
    certificate: result.certificate,
    checked: INVARIANTS.filter((i) => result.certificate!.checkedInvariants.includes(i.id) && !untestedChecks(result).has(i.id)),
    nothingToCheck: result.emptyChecks,
    assumed: result.assumedChecks,
    warnings: result.warnings,
    relatedControls: evidenceFor(model, result),
    relatedControlsNote: MAPPING_NOTE,
    controlsNotShown: evidenceNotShown(model, result),
    egress: EGRESS_STATEMENT,
  };
}
