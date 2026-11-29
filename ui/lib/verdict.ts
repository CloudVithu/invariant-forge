import type { InvariantId, VerificationResult } from '../../src/engine/modelChecker';
import type { PanelPage } from '../../src/resolvers/uiResolver';
import type { GovernanceModel } from '../../src/types/governance';
import { INVARIANTS } from './certificate';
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

const NOT_COMPLIANCE = 'This is not a finding of compliance with any law or standard.';
const TOTAL = INVARIANTS.length;

/** "Nothing to check: A, B." for the checks that had nothing to test, or nothing at all. */
function emptyList(result: VerificationResult): string {
  const names = INVARIANTS.filter((i) => result.emptyChecks.some((e) => e.invariant === i.id)).map((i) => i.name);
  return names.length ? `Nothing to check: ${names.join(', ')}.` : '';
}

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
      headline: 'NO VIOLATIONS FOUND: EXIT NOT GUARANTEED',
      detail: ['No violation found. That work can always move on is not proven: see the diagnostics.', emptyList(result)].filter(Boolean).join(' '),
      digest: certificate.digest,
      soundness: certificate.soundness,
      conditional: 0,
    };
  }
  if (certificate) {
    const tested = TOTAL - result.emptyChecks.length;
    const partial = tested < TOTAL;
    return {
      tone: partial ? 'withheld' : 'proven',
      headline: partial ? `NO VIOLATIONS FOUND: ${tested} OF ${TOTAL} CHECKS HAD SOMETHING TO TEST` : `NO VIOLATIONS FOUND IN ${TOTAL} CHECKS`,
      detail: `${partial ? `${emptyList(result)} The certificate tab says why.` : 'No run of this model breaks any of the five checks.'} ${NOT_COMPLIANCE}`,
      digest: certificate.digest,
      soundness: certificate.soundness,
      conditional: 0,
    };
  }
  const blocking = model.inputGaps?.filter((g) => g.blocksProof).length ?? 0;
  return {
    tone: 'withheld',
    headline: blocking ? 'PROOF WITHHELD: INPUT GAPS' : 'PROOF WITHHELD: SEARCH INCOMPLETE',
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

/** One row of the certificate table. */
export function checkResult(id: InvariantId, result: VerificationResult): Badge & { reason?: string } {
  const found = result.violations.filter((v) => v.invariant === id).length;
  if (found) return { tone: 'violated', label: `${found} found` };
  const empty = result.emptyChecks.find((e) => e.invariant === id);
  if (empty) return { tone: 'neutral', label: 'Nothing to check', reason: empty.reason };
  // Deadlock freedom is the one property a certificate can be issued without establishing.
  if (id === 'INV-DLK-03' && result.certificate && progressUnproven(result)) return { tone: 'withheld', label: 'Not proven' };
  if (result.certificate) return { tone: 'proven', label: 'Proven' };
  if (!result.complete) return { tone: 'withheld', label: 'Not finished' };
  return { tone: result.violations.length ? 'neutral' : 'withheld', label: 'None found' };
}

/** The card shown where there is no counterexample to play. */
export function allClear(result: VerificationResult): { title: string; detail: string } {
  const tested = TOTAL - result.emptyChecks.length;
  return tested === TOTAL
    ? { title: `No violations found in all ${TOTAL} checks`, detail: 'No run of this model breaks any of the five checks.' }
    : { title: `No violations found: ${tested} of ${TOTAL} checks had something to test`, detail: emptyList(result) };
}

export const scanSavedNotice = (projectKeys: string[]): string =>
  `Saved this scan for ${projectKeys.join(', ')}. The validator uses it only on transitions where you add it.`;

export function panelProof(c: PanelCertificate): Badge {
  switch (c.status) {
    case 'PROVEN':
      return c.emptyChecks.length
        ? { tone: 'withheld', label: `No violations found (${TOTAL - c.emptyChecks.length} of ${TOTAL} checks)` }
        : { tone: 'proven', label: 'No violations found' };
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
