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
  { id: 'INV-SOD-01', name: 'Segregation of duties', formulas: ['∀u. AG ¬(submitted(u) ∧ approved(u))'] },
  { id: 'INV-ESC-02', name: 'No contractor escalation', formulas: ['∀u ∈ Contractors. AG ¬(executes(u, approve) ∨ executes(u, deploy))'] },
  { id: 'INV-DLK-03', name: 'Deadlock freedom', formulas: ['∀s ∉ DONE. AG (at(s) → EF ¬at(s))', '∃u. enabled(u, create)'] },
  {
    id: 'INV-PHI-04',
    name: 'Confidentiality',
    formulas: ['∀u ∉ Cleared. AG (confidential → ¬views(u))', 'AG (confidential → AX confidential)', '∀p ∈ LinkedPages. viewers(p) ⊆ Cleared'],
  },
  { id: 'INV-INT-05', name: 'Resolution integrity', formulas: ['AG (status ∈ DONE ↔ resolution set)'] },
];

export const FRAMEWORK_MAP: Array<{ framework: string; control: string; invariants: InvariantId[] }> = [
  { framework: 'SOX 404 ITGC', control: 'Change management: segregation of duties', invariants: ['INV-SOD-01', 'INV-ESC-02', 'INV-INT-05'] },
  { framework: 'HIPAA §164.312(a)(1)', control: 'Access control to ePHI', invariants: ['INV-PHI-04', 'INV-ESC-02'] },
  { framework: 'FDA 21 CFR Part 11 §11.10', control: 'Operational sequencing (f) and authority checks (g)', invariants: ['INV-SOD-01', 'INV-DLK-03', 'INV-INT-05'] },
  { framework: 'ISO 27001 A.9', control: 'Access control (2013 numbering)', invariants: ['INV-ESC-02', 'INV-PHI-04'] },
];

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
    checked: INVARIANTS.filter((i) => result.certificate!.checkedInvariants.includes(i.id)),
    warnings: result.warnings,
    supports: FRAMEWORK_MAP,
    egress: EGRESS_STATEMENT,
  };
}
