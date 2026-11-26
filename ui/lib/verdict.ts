import type { VerificationResult } from '../../src/engine/modelChecker';
import type { PanelPage } from '../../src/resolvers/uiResolver';
import type { GovernanceModel } from '../../src/types/governance';
import type { PanelCertificate, PanelSod } from './contract';
import { plural } from './format';

/** Colour follows meaning: proven, proven wrong, not established, or nothing to say. */
export type Tone = 'proven' | 'violated' | 'withheld' | 'neutral';

export interface MasterVerdict {
  tone: Tone;
  headline: string;
  detail: string;
  digest: string | null;
  soundness: 'exact' | 'modulo-opaque-rules' | null;
  /** Counterexamples whose trace depends on something the engine could not decide or read. */
  conditional: number;
}

/** True when the checker could not show that every status, or issue creation, can always go ahead. */
export const progressUnproven = (result: VerificationResult): boolean => result.warnings.some((w) => w.code === 'PROGRESS_UNDECIDABLE');

export function masterVerdict(model: GovernanceModel, result: VerificationResult): MasterVerdict {
  const { violations, certificate } = result;
  if (violations.length > 0) {
    const conditional = violations.filter((v) => v.conditional).length;
    const certain = conditional < violations.length;
    return {
      tone: 'violated',
      headline: `VIOLATIONS ${certain ? 'PROVEN' : 'POSSIBLE'} (${violations.length} Counterexample${violations.length === 1 ? '' : 's'})`,
      detail: conditional
        ? `${conditional} of ${violations.length} depend on a rule or page this app could not fully read.`
        : 'The configuration allows every one of these runs.',
      digest: null,
      soundness: null,
      conditional,
    };
  }
  if (certificate && progressUnproven(result)) {
    return {
      tone: 'withheld',
      headline: 'SAFETY PROVEN — EXIT NOT GUARANTEED',
      detail: 'No violation found. That work can always move on is not proven: see the diagnostics.',
      digest: certificate.digest,
      soundness: certificate.soundness,
      conditional: 0,
    };
  }
  if (certificate) {
    return {
      tone: 'proven',
      headline: 'PROVEN COMPLIANT — SHA-256 UNSAT',
      detail: 'No run of this configuration breaks any of the five invariants.',
      digest: certificate.digest,
      soundness: certificate.soundness,
      conditional: 0,
    };
  }
  const blocking = model.inputGaps?.filter((g) => g.blocksProof).length ?? 0;
  return {
    tone: 'withheld',
    headline: blocking ? 'PROOF WITHHELD — INPUT GAPS' : 'PROOF WITHHELD — SEARCH INCOMPLETE',
    detail: blocking
      ? `${plural(blocking, 'part')} of the configuration could not be read, and could hide a violation.`
      : 'No violation was found, but the search stopped early, so nothing is certified.',
    digest: null,
    soundness: null,
    conditional: 0,
  };
}

export interface Badge {
  tone: Tone;
  label: string;
}

export function panelProof(c: PanelCertificate): Badge {
  switch (c.status) {
    case 'PROVEN':
      return { tone: 'proven', label: 'Proven compliant' };
    case 'VIOLATIONS':
      return { tone: 'violated', label: plural(c.violationCount, 'violation') };
    case 'NO_LIVE_MODEL':
      return { tone: 'neutral', label: 'Not scanned yet' };
    case 'INCOMPLETE':
      return { tone: 'withheld', label: 'Proof incomplete' };
  }
}

export function sodBadge(sod: PanelSod): Badge {
  if (sod.canCurrentUserApprove === true) return { tone: 'proven', label: 'Eligible to approve' };
  if (sod.canCurrentUserApprove === false) {
    return { tone: 'violated', label: sod.reason.includes('INV-SOD-01 (runtime changelog)') ? 'Blocked: prior submitter or creator' : 'Blocked: not permitted' };
  }
  return sod.reason.startsWith('No approval is pending') ? { tone: 'neutral', label: 'No approval pending' } : { tone: 'withheld', label: 'Not assessed' };
}

const PAGES: Record<PanelPage['state'], Badge> = {
  EXPOSED: { tone: 'violated', label: 'Exposed' },
  POSSIBLY_EXPOSED: { tone: 'withheld', label: 'Possibly exposed' },
  RESTRICTED_TO_CLEARED: { tone: 'proven', label: 'Cleared readers only' },
  UNVERIFIED: { tone: 'withheld', label: 'Unverified' },
};

export const pagePill = (state: PanelPage['state']): Badge => PAGES[state];
