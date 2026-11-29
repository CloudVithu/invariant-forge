import type { InvariantId, VerificationResult, WarningCode } from '../../src/engine/modelChecker';
import type { PanelPage } from '../../src/resolvers/uiResolver';
import type { GovernanceModel } from '../../src/types/governance';
import { INVARIANTS, untestedChecks } from './certificate';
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

/** "Nothing to check: A, B. Assumed, not tested: C." for whatever was not tested, or an empty string. */
function untestedList(result: VerificationResult): string {
  const part = (label: string, list: VerificationResult['emptyChecks']) => {
    const names = INVARIANTS.filter((i) => list.some((e) => e.invariant === i.id)).map((i) => i.name);
    return names.length ? `${label}: ${names.join(', ')}.` : '';
  };
  return [part('Nothing to check', result.emptyChecks), part('Assumed, not tested', result.assumedChecks)].filter(Boolean).join(' ');
}

export const testedCount = (result: VerificationResult): number => TOTAL - untestedChecks(result).size;

export function masterVerdict(model: GovernanceModel, result: VerificationResult): MasterVerdict {
  const { violations, certificate } = result;
  if (violations.length > 0) {
    const conditional = violations.filter((v) => v.conditional).length;
    const certain = conditional < violations.length;
    return {
      tone: 'violated',
      headline: certain ? `${plural(violations.length, 'problem')} found` : plural(violations.length, 'possible problem'),
      detail: conditional
        ? `${conditional} of ${violations.length} ${conditional === 1 ? 'depends' : 'depend'} on a rule or page the app could not fully read.`
        : 'The settings allow every one of these examples.',
      digest: null,
      soundness: null,
      conditional,
    };
  }
  if (certificate && progressUnproven(result)) {
    return {
      tone: 'withheld',
      headline: 'No problems found, but we could not show work can always move on',
      detail: ['The notes about this check say which step depends on something undecided.', untestedList(result), NOT_COMPLIANCE].filter(Boolean).join(' '),
      digest: certificate.digest,
      soundness: certificate.soundness,
      conditional: 0,
    };
  }
  if (certificate) {
    const tested = testedCount(result);
    const partial = tested < TOTAL;
    return {
      tone: partial ? 'withheld' : 'proven',
      headline: partial ? `No problems found: ${tested} of ${TOTAL} checks had something to test` : `No problems found in ${TOTAL} checks`,
      detail: `${partial ? `${untestedList(result)} Certificate and controls says why.` : 'No example in the settings checked breaks any of the five checks.'} ${NOT_COMPLIANCE}`,
      digest: certificate.digest,
      soundness: certificate.soundness,
      conditional: 0,
    };
  }
  const blocking = model.inputGaps?.filter((g) => g.blocksProof).length ?? 0;
  return {
    tone: 'withheld',
    headline: blocking ? 'Not certified: parts of the settings could not be read' : 'Not certified: the search did not finish',
    detail: blocking
      ? `${plural(blocking, 'part')} of the settings could not be read, and could hide a problem.`
      : 'No problem was found before the search stopped, so nothing is certified.',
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
  if (found) return { tone: 'violated', label: plural(found, 'problem') };
  const empty = result.emptyChecks.find((e) => e.invariant === id);
  if (empty) return { tone: 'neutral', label: 'Nothing to check', reason: empty.reason };
  const assumed = result.assumedChecks.find((e) => e.invariant === id);
  if (assumed) return { tone: 'withheld', label: 'Assumed, not tested', reason: assumed.reason };
  // Deadlock freedom is the one property a certificate can be issued without establishing.
  if (id === 'INV-DLK-03' && result.certificate && progressUnproven(result)) return { tone: 'withheld', label: 'Not established' };
  if (result.certificate) return { tone: 'proven', label: 'Passed' };
  if (!result.complete) return { tone: 'withheld', label: 'Not finished' };
  return { tone: result.violations.length ? 'neutral' : 'withheld', label: 'None found' };
}

/** The card shown where there is no counterexample to play. */
export function allClear(result: VerificationResult): { title: string; detail: string } {
  const tested = testedCount(result);
  return tested === TOTAL
    ? { title: `No problems found in all ${TOTAL} checks`, detail: 'No example in the settings checked breaks any of the five checks.' }
    : { title: `No problems found: ${tested} of ${TOTAL} checks had something to test`, detail: untestedList(result) };
}

const WARNING_LABELS: Record<WarningCode, string> = {
  RUNTIME_GATE: 'Approval gate',
  APPS_NOT_REPORTED: 'Apps',
  UNDECIDABLE_RULE: 'Rule not understood',
  PROGRESS_UNDECIDABLE: 'Way out not shown',
  VACUOUS_APPROVAL: 'Approval never reached',
  UNLISTED_CONFLUENCE_VIEWERS: 'Page viewers',
  MULTIPLE_WORKFLOWS: 'Several workflows',
  STATE_LIMIT: 'Search stopped',
  INPUT_GAP: 'Not read',
};
export const warningLabel = (code: WarningCode): string => WARNING_LABELS[code];

/** "exact" means every rule in the settings was decided; anything else leaves part of the result conditional. */
export const soundnessLabel = (soundness: string): string => (soundness === 'exact' ? 'Every rule decided' : 'Partly conditional');

export const scanSavedNotice = (projectKeys: string[]): string =>
  `Saved this scan for ${projectKeys.join(', ')}. The approval gate uses it only on transitions where you add it.`;

export function panelProof(c: PanelCertificate): Badge {
  switch (c.status) {
    case 'PROVEN':
      return c.emptyChecks.length + c.assumedChecks.length
        ? { tone: 'withheld', label: `No problems found (${TOTAL - c.emptyChecks.length - c.assumedChecks.length} of ${TOTAL} checks)` }
        : { tone: 'proven', label: 'No problems found' };
    case 'VIOLATIONS':
      return { tone: 'violated', label: plural(c.violationCount, 'problem') };
    case 'NO_LIVE_MODEL':
      return { tone: 'neutral', label: 'Not scanned yet' };
    case 'INCOMPLETE':
      return { tone: 'withheld', label: 'Check incomplete' };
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
