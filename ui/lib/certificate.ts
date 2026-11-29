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

/** Why each check that was not really tested was not. */
export function untestedChecks(result: VerificationResult): Map<InvariantId, 'nothing to check' | 'assumed'> {
  return new Map([
    ...result.emptyChecks.map((e) => [e.invariant, 'nothing to check'] as const),
    ...result.assumedChecks.map((e) => [e.invariant, 'assumed'] as const),
  ]);
}

/** A control is offered as evidence only when every check listed for it was tested: part of one proves a different thing. */
export function evidenceFor(result: VerificationResult): typeof FRAMEWORK_MAP {
  const untested = untestedChecks(result);
  return FRAMEWORK_MAP.filter((f) => f.invariants.every((i) => !untested.has(i)));
}

/** The controls left out, each with the checks that kept it out. */
export function evidenceNotShown(result: VerificationResult): Array<{ framework: string; control: string; because: string }> {
  const untested = untestedChecks(result);
  const name = (id: InvariantId) => INVARIANTS.find((i) => i.id === id)!.name;
  return FRAMEWORK_MAP.filter((f) => f.invariants.some((i) => untested.has(i))).map(({ framework, control, invariants }) => ({
    framework,
    control,
    because: invariants.filter((i) => untested.has(i)).map((i) => `${name(i)} (${untested.get(i)})`).join(', '),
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
      principals: model.users.filter((u) => !u.kind).length,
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
    supports: evidenceFor(result),
    controlsNotShown: evidenceNotShown(result),
    egress: EGRESS_STATEMENT,
  };
}
