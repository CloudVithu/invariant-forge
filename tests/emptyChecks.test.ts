import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BLUEPRINT_IDS, loadBlueprint } from '../src/blueprints';
import { verifyGovernanceModel } from '../src/engine/modelChecker';
import { repairAction, verifyAction, type ModelStore } from '../src/services/actions';
import type { GovernanceModel } from '../src/types/governance';
import { certificateDocument, evidenceFor, evidenceNotShown } from '../ui/lib/certificate';
import { allClear, checkResult, masterVerdict, panelProof, scanSavedNotice } from '../ui/lib/verdict';
import { byId, cleanModel, inGroup, variant } from './fixtures';

/** A default board: every move is "standard", nobody is external and nothing is confidential. */
const plainBoard = () =>
  variant((m) => {
    for (const t of m.transitions) if (t.type !== 'initial') t.transitionClass = 'standard';
    m.users = m.users.filter((u) => !u.isExternalContractor);
  });
/**
 * The clean fixture has submit, approve, deploy and a contractor; this adds a confidential linked page.
 * A confidential level would hide the issue from some who must act, and leave steps nobody can take.
 */
const withConfidentialPage = (m: GovernanceModel) =>
  void (m.confluenceLinks = [{ ...loadBlueprint('hipaa').confluenceLinks[0], attachedToConfidentialFlow: true, allowedGroups: ['approvers'], anonymousAccess: false }]);
const everythingToCheck = () => variant(withConfidentialPage);
const emptyIds = (m: GovernanceModel) => verifyGovernanceModel(m).emptyChecks.map((e) => e.invariant);
const reasonFor = (m: GovernanceModel, id: string) => verifyGovernanceModel(m).emptyChecks.find((e) => e.invariant === id)?.reason;

describe('which checks had nothing to test', () => {
  it('lists the three on a board with only standard moves, and still issues the certificate', () => {
    const r = verifyGovernanceModel(plainBoard());
    expect(r.violations).toEqual([]);
    expect(r.certificate).not.toBeNull();
    expect(r.emptyChecks.map((e) => e.invariant)).toEqual(['INV-SOD-01', 'INV-ESC-02', 'INV-PHI-04']);
    expect(reasonFor(plainBoard(), 'INV-SOD-01')).toBe('No step the app recognises as a submission or as an approval can be taken.');
    expect(reasonFor(plainBoard(), 'INV-ESC-02')).toBe('No step the app recognises as an approval or deployment can be taken.');
    expect(reasonFor(plainBoard(), 'INV-PHI-04')).toBe('This model has no confidential security level and no confidential linked page.');
  });
  it('says which half of segregation of duties is missing', () => {
    const noApproval = variant((m) => void (byId(m.transitions, 'approve').transitionClass = 'standard'));
    expect(reasonFor(noApproval, 'INV-SOD-01')).toBe('No step the app recognises as an approval can be taken.');
    const noSubmission = variant((m) => void (byId(m.transitions, 'submit').transitionClass = 'standard'));
    expect(reasonFor(noSubmission, 'INV-SOD-01')).toBe('No step the app recognises as a submission can be taken.');
  });
  it('counts a step nobody can ever take as no step', () => {
    const unreachable = variant((m) => void (byId(m.transitions, 'approve').conditions = inGroup('nobody')));
    expect(emptyIds(unreachable)).toContain('INV-SOD-01');
  });
  it('has nothing to test about contractors when nobody is external', () => {
    const insiders = variant((m) => void (m.users = m.users.filter((u) => !u.isExternalContractor)));
    expect(reasonFor(insiders, 'INV-ESC-02')).toBe('Nobody read into this model is identified as external.');
    expect(emptyIds(insiders)).not.toContain('INV-SOD-01');
  });
  it('tests confidentiality for a confidential level, or for a confidential linked page alone', () => {
    expect(emptyIds(cleanModel())).toEqual(['INV-PHI-04']);
    expect(emptyIds(everythingToCheck())).toEqual([]);
    const level = variant((m) => void (m.confidentialSecurityHolders = [{ type: 'group', parameter: 'approvers' }]));
    expect(emptyIds(level)).not.toContain('INV-PHI-04');
  });
  it('says nothing when the search did not finish', () => {
    const r = verifyGovernanceModel(plainBoard(), { deadline: performance.now() - 1 });
    expect(r.complete).toBe(false);
    expect(r.emptyChecks).toEqual([]);
  });
  it.each(BLUEPRINT_IDS)('finds something to test for all five checks in the %s blueprint', (id) => {
    expect(emptyIds(loadBlueprint(id))).toEqual([]);
  });
});

const verified = (m: GovernanceModel) => ({ model: m, result: verifyGovernanceModel(m) });
const meta = { source: 'live' as const, simulated: false, appliedLive: false };

describe('what the interface says', () => {
  const full = verified(everythingToCheck());
  const plain = verified(plainBoard());

  it('headlines what was checked, never compliance', () => {
    expect(masterVerdict(full.model, full.result)).toMatchObject({ tone: 'proven', headline: 'No problems found in 5 checks' });
    expect(masterVerdict(full.model, full.result).detail).toContain('not a finding of compliance');
    const v = masterVerdict(plain.model, plain.result);
    expect(v).toMatchObject({ tone: 'withheld', headline: 'No problems found: 2 of 5 checks had something to test', digest: plain.result.certificate!.digest });
    expect(v.detail).toContain('Nothing to check: Segregation of duties, No contractor escalation, Confidentiality.');
    for (const verdict of [v, masterVerdict(full.model, full.result)]) expect(`${verdict.headline} ${verdict.detail}`).not.toMatch(/compliant/i);
  });
  it('marks each empty check, and keeps the others as they were', () => {
    expect(checkResult('INV-SOD-01', plain.result)).toEqual({ tone: 'neutral', label: 'Nothing to check', reason: 'No step the app recognises as a submission or as an approval can be taken.' });
    expect(checkResult('INV-DLK-03', plain.result)).toEqual({ tone: 'proven', label: 'Passed' });
    const sox = verifyGovernanceModel(loadBlueprint('sox'));
    expect(checkResult('INV-SOD-01', sox)).toEqual({ tone: 'violated', label: '2 problems' });
  });
  it('keeps saying an empty check is empty when another check found something', () => {
    const broken = verified(variant((m) => void (byId(m.transitions, 'deploy').postFunctions = [])));
    expect(broken.result.violations.length).toBeGreaterThan(0);
    expect(checkResult('INV-PHI-04', broken.result).label).toBe('Nothing to check');
  });
  it('words the all-clear card by what had something to test', () => {
    expect(allClear(full.result)).toEqual({ title: 'No problems found in all 5 checks', detail: 'No example in the settings checked breaks any of the five checks.' });
    expect(allClear(plain.result)).toEqual({ title: 'No problems found: 2 of 5 checks had something to test', detail: 'Nothing to check: Segregation of duties, No contractor escalation, Confidentiality.' });
  });
  it('shortens the same in the issue panel', () => {
    const base = { status: 'PROVEN' as const, digest: 'ab'.repeat(32), soundness: 'exact' as const, violationCount: 0, invariants: [], assumedChecks: [], scannedAt: null, mode: 'enforce-closed' as const };
    expect(panelProof({ ...base, emptyChecks: [] })).toEqual({ tone: 'proven', label: 'No problems found' });
    expect(panelProof({ ...base, emptyChecks: ['INV-SOD-01', 'INV-ESC-02', 'INV-PHI-04'] })).toEqual({ tone: 'withheld', label: 'No problems found (2 of 5 checks)' });
  });
  it('shows a control only when every check listed for it had something to test', () => {
    expect(evidenceFor(full.model, full.result)).toHaveLength(4);
    expect(evidenceNotShown(full.model, full.result)).toEqual([]);
    // The clean fixture tests everything but confidentiality.
    const noConfidential = verifyGovernanceModel(cleanModel());
    expect(evidenceFor(cleanModel(), noConfidential).map((f) => f.framework)).toEqual(['SOX 404 ITGC', 'FDA 21 CFR Part 11, section 11.10']);
    expect(evidenceFor(cleanModel(), noConfidential)[0].invariants).toEqual(['INV-SOD-01', 'INV-ESC-02', 'INV-INT-05']);
    expect(evidenceNotShown(cleanModel(), noConfidential)).toEqual([
      { framework: 'HIPAA section 164.312(a)(1)', control: 'Access control to ePHI', because: 'Confidentiality (nothing to check)' },
      { framework: 'ISO 27001 A.9', control: 'Access control (2013 numbering)', because: 'Confidentiality (nothing to check)' },
    ]);
    expect(evidenceFor(plain.model, plain.result)).toEqual([]);
    expect(evidenceNotShown(plain.model, plain.result)[0]).toMatchObject({ framework: 'SOX 404 ITGC', because: 'Segregation of duties (nothing to check), No contractor escalation (nothing to check)' });
  });
  it('says in the exported certificate which checks were empty, and does not list them as checked', () => {
    const doc = certificateDocument(plain.model, plain.result, meta, '2026-11-29T00:00:00.000Z')!;
    expect(doc.nothingToCheck.map((e) => e.invariant)).toEqual(['INV-SOD-01', 'INV-ESC-02', 'INV-PHI-04']);
    expect(doc.checked.map((i) => i.id)).toEqual(['INV-DLK-03', 'INV-INT-05']);
    expect(doc.relatedControls).toEqual(evidenceFor(plain.model, plain.result));
    expect(doc.controlsNotShown).toEqual(evidenceNotShown(plain.model, plain.result));
  });
  it('says the saved scan acts only where the validator is added', () => {
    expect(scanSavedNotice(['KAN', 'OPS'])).toBe('Saved this scan for KAN, OPS. The approval gate uses it only on transitions where you add it.');
  });
});

/** What the compiler records when it had to assume how a team-managed workflow sets resolution. */
const assumption = { code: 'TEAM_MANAGED_RESOLUTION', message: 'Team-managed workflow: resolution is assumed.', blocksProof: false };
const assumedResolution = () => variant((m) => { withConfidentialPage(m); m.inputGaps = [assumption]; });
const assumedPlainBoard = () => ({ ...plainBoard(), inputGaps: [assumption] });
const WHY_ASSUMED = 'The app did not read how this team-managed workflow sets resolution. It assumes it is set on entering a Done status and cleared on leaving it.';

describe('a resolution result that rests on an assumption', () => {
  const only = verified(assumedResolution());
  const plainAssumed = verified(assumedPlainBoard());

  it('is listed as assumed, apart from the empty checks', () => {
    expect(only.result.assumedChecks).toEqual([{ invariant: 'INV-INT-05', reason: WHY_ASSUMED }]);
    expect(only.result.emptyChecks).toEqual([]);
    expect(verifyGovernanceModel(everythingToCheck()).assumedChecks).toEqual([]);
  });
  it('is not called assumed when the resolution check found something, or the search did not finish', () => {
    const broken = variant((m) => { withConfidentialPage(m); m.inputGaps = [assumption]; byId(m.transitions, 'deploy').postFunctions = []; });
    expect(verifyGovernanceModel(broken).violations.map((v) => v.invariant)).toContain('INV-INT-05');
    expect(verifyGovernanceModel(broken).assumedChecks).toEqual([]);
    expect(verifyGovernanceModel(assumedResolution(), { deadline: performance.now() - 1 }).assumedChecks).toEqual([]);
  });
  it('is shown as assumed, not proven', () => {
    expect(checkResult('INV-INT-05', only.result)).toEqual({ tone: 'withheld', label: 'Assumed, not tested', reason: WHY_ASSUMED });
  });
  it('does not count as tested in any headline', () => {
    const v = masterVerdict(only.model, only.result);
    expect(v).toMatchObject({ tone: 'withheld', headline: 'No problems found: 4 of 5 checks had something to test' });
    expect(v.detail).toContain('Assumed, not tested: Resolution integrity.');
    expect(v.detail).not.toContain('Nothing to check');
    expect(allClear(plainAssumed.result)).toEqual({
      title: 'No problems found: 1 of 5 checks had something to test',
      detail: 'Nothing to check: Segregation of duties, No contractor escalation, Confidentiality. Assumed, not tested: Resolution integrity.',
    });
  });
  it('does not count in the issue panel', () => {
    const base = { status: 'PROVEN' as const, digest: 'ab'.repeat(32), soundness: 'exact' as const, violationCount: 0, invariants: [], scannedAt: null, mode: 'enforce-closed' as const };
    expect(panelProof({ ...base, emptyChecks: [], assumedChecks: ['INV-INT-05'] })).toEqual({ tone: 'withheld', label: 'No problems found (4 of 5 checks)' });
  });
  it('is not evidence for a control, and the export says so', () => {
    expect(evidenceFor(only.model, only.result).map((f) => f.framework)).toEqual(['HIPAA section 164.312(a)(1)', 'ISO 27001 A.9']);
    expect(evidenceNotShown(only.model, only.result).map((f) => f.because)).toEqual(['Resolution integrity (assumed)', 'Resolution integrity (assumed)']);
    const doc = certificateDocument(only.model, only.result, meta, '2026-11-29T00:00:00.000Z')!;
    expect(doc.assumed).toEqual(only.result.assumedChecks);
    expect(doc.checked.map((i) => i.id)).toEqual(['INV-SOD-01', 'INV-ESC-02', 'INV-DLK-03', 'INV-PHI-04']);
    expect(evidenceFor(plainAssumed.model, plainAssumed.result)).toEqual([]);
    expect(evidenceNotShown(plainAssumed.model, plainAssumed.result)).toHaveLength(4);
  });
  it('is told to Rovo and MCP clients', async () => {
    const s: ModelStore = { get: async (k) => (k.startsWith('working') ? (structuredClone(k.startsWith('working-meta') ? { source: 'live', simulated: false } : assumedResolution()) as any) : undefined), set: async () => {}, delete: async () => {} };
    const sent: any = await verifyAction(s, 'u1', {});
    expect(sent.assumedChecks).toEqual([{ invariant: 'INV-INT-05', reason: WHY_ASSUMED }]);
    expect(sent.scope).toContain('assumedChecks');
    const repaired: any = await repairAction(s, 'u1', {});
    expect(repaired.assumedChecks).toHaveLength(1);
    expect(repaired.scope).toContain('assumedChecks');
    expect(readFileSync('manifest.yml', 'utf8').replace(/\s+/g, ' ')).toContain('Report every entry of assumedChecks as "assumed, not tested" with its reason.');
  });
});

describe('what Rovo and MCP clients are sent', () => {
  const store = (m: GovernanceModel): ModelStore => ({ get: async (k) => (k.startsWith('working') ? (structuredClone(k.startsWith('working-meta') ? { source: 'live', simulated: false } : m) as any) : undefined), set: async () => {}, delete: async () => {} });

  it('names the empty checks and never calls the model compliant', async () => {
    const sent: any = await verifyAction(store(plainBoard()), 'u1', {});
    expect(sent).not.toHaveProperty('compliant');
    expect(sent).toMatchObject({ ok: true, certified: true });
    expect(sent.emptyChecks.map((e: any) => e.invariant)).toEqual(['INV-SOD-01', 'INV-ESC-02', 'INV-PHI-04']);
    expect(sent.scope).toContain('not a finding of compliance');
    expect(sent.scope).toContain('emptyChecks');
  });
  it('names them after a repair too', async () => {
    const sent: any = await repairAction(store(plainBoard()), 'u1', {});
    expect(sent.status).toBe('ALREADY_COMPLIANT');
    expect(sent.emptyChecks.map((e: any) => e.invariant)).toEqual(['INV-SOD-01', 'INV-ESC-02', 'INV-PHI-04']);
  });
  it('tells the agent not to report an empty check as passed', () => {
    const manifest = readFileSync('manifest.yml', 'utf8').replace(/\s+/g, ' ');
    expect(manifest).toContain('Report every entry of emptyChecks as "nothing to check" with its reason, never as passed or proven.');
  });
});
