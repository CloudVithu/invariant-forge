import type { InvariantId, VerificationResult } from '../../src/engine/modelChecker';
import type { WorkingMeta } from '../../src/services/actions';
import type { GovernanceModel } from '../../src/types/governance';

export interface InvariantInfo {
  id: InvariantId;
  name: string;
  /** What the checker establishes, in CTL over the product automaton. */
  formulas: string[];
}

export const INVARIANTS: InvariantInfo[] = [
  { id: 'INV-SOD-01', name: 'Segregation of duties', formulas: ['for all users u: AG not (submitted(u) and approved(u))'] },
  { id: 'INV-ESC-02', name: 'No contractor escalation', formulas: ['for all contractors u: AG not (executes(u, approve) or executes(u, deploy))'] },
  { id: 'INV-DLK-03', name: 'Deadlock freedom', formulas: ['for all statuses s outside DONE: AG (at(s) implies EF not at(s))', 'for at least one user u: enabled(u, create)'] },
  {
    id: 'INV-PHI-04',
    name: 'Confidentiality',
    formulas: ['for all uncleared users u: AG (confidential implies not views(u))', 'AG (confidential implies AX confidential)', 'for all linked pages p: every viewer of p is cleared'],
  },
  { id: 'INV-INT-05', name: 'Resolution integrity', formulas: ['AG (status is DONE if and only if resolution is set)'] },
];

export const FRAMEWORK_MAP: Array<{ framework: string; control: string; invariants: InvariantId[] }> = [
  { framework: 'SOX 404 ITGC', control: 'Change management: segregation of duties', invariants: ['INV-SOD-01', 'INV-ESC-02', 'INV-INT-05'] },
  { framework: 'HIPAA section 164.312(a)(1)', control: 'Access control to ePHI', invariants: ['INV-PHI-04', 'INV-ESC-02'] },
  { framework: 'FDA 21 CFR Part 11, section 11.10', control: 'Operational sequencing (f) and authority checks (g)', invariants: ['INV-SOD-01', 'INV-DLK-03', 'INV-INT-05'] },
  { framework: 'ISO 27001 A.9', control: 'Access control (2013 numbering)', invariants: ['INV-ESC-02', 'INV-PHI-04'] },
];

/** The control table without the checks that had nothing to test: those are evidence of nothing. */
export function evidenceFor(result: VerificationResult): typeof FRAMEWORK_MAP {
  const empty = new Set(result.emptyChecks.map((e) => e.invariant));
  return FRAMEWORK_MAP.map((f) => ({ ...f, invariants: f.invariants.filter((i) => !empty.has(i)) })).filter((f) => f.invariants.length > 0);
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
      principals: model.users.length,
      statuses: model.statuses.length,
      transitions: model.transitions.length,
    },
    certificate: result.certificate,
    checked: INVARIANTS.filter((i) => result.certificate!.checkedInvariants.includes(i.id) && !result.emptyChecks.some((e) => e.invariant === i.id)),
    nothingToCheck: result.emptyChecks,
    warnings: result.warnings,
    supports: evidenceFor(result),
    egress: EGRESS_STATEMENT,
  };
}
