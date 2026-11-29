import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { scanConfluencePagesExposure } from '../src/adapters/confluenceAdapter';
import { describeRule } from '../src/engine/guardEval';
import { loadBlueprint } from '../src/blueprints';
import { verifyGovernanceModel } from '../src/engine/modelChecker';
import { synthesizeRepair } from '../src/engine/cegarRepair';
import { applyMutations } from '../src/engine/mutations';
import { decideTransition, type ModelStore } from '../src/services/actions';
import { STAND_IN_ACCOUNT_ID, type GovernanceModel } from '../src/types/governance';
import { certificateDocument, evidenceFor, evidenceNotShown, INVARIANTS, MAPPING_NOTE } from '../ui/lib/certificate';
import { peopleSummary } from '../ui/lib/format';
import { checkResult, masterVerdict, panelProof, warningLabel } from '../ui/lib/verdict';
import { byId, cleanModel, user, variant } from './fixtures';
import { mockSite } from './jiraFixtures';

const read = (path: string) => readFileSync(path, 'utf8');
const flat = (text: string) => text.replace(/\s+/g, ' ');
const manifest = flat(read('manifest.yml'));
const of = (id: 'sox' | 'clean') => {
  const model = loadBlueprint(id);
  return { model, result: verifyGovernanceModel(model) };
};
const repaired = (() => {
  const model = loadBlueprint('sox');
  const patched = applyMutations(model, synthesizeRepair(model, { maxRuntimeMs: 30_000 }).selectedKnobs.map((k) => k.mutation));
  return { model: patched, result: verifyGovernanceModel(patched) };
})();
const withPage = (m: GovernanceModel) =>
  void (m.confluenceLinks = [{ ...loadBlueprint('hipaa').confluenceLinks[0], attachedToConfidentialFlow: true, allowedGroups: ['approvers'], anonymousAccess: false }]);

describe('titles and descriptions', () => {
  it('uses the new titles', () => {
    expect(manifest).toContain('title: "Invariant workflow checker"');
    expect(manifest).toContain('name: "Invariant approval gate"');
    expect(manifest).toContain('title: "Invariant approval check"');
    expect(manifest).toContain('name: "Invariant checker MCP server"');
    expect(manifest.match(/Invariant workflow checker/g)!.length).toBeGreaterThanOrEqual(3);
    for (const old of ['Compliance Prover', 'Compliance Gate', 'Proof MCP Server', 'Governance Proof']) expect(manifest).not.toContain(old);
  });
  it('keeps the module keys the workflow rules and scans rely on', () => {
    for (const key of ['invariant-transition-validator', 'invariant-admin-room', 'invariant-project-audit', 'invariant-issue-proof', 'invariant-prover-agent', 'invariant-mcp-server'])
      expect(manifest).toContain(`key: ${key}`);
  });
  it('describes checks, and claims nothing about a law', () => {
    const descriptions = [...read('manifest.yml').matchAll(/^\s*description:\s*"((?:[^"]|\n)*?)"|^\s*description:\s*([^"\n][^\n]*(?:\n {4,}[^\n:]+)*)/gm)].map((m) => flat(m[1] ?? m[2]));
    expect(descriptions.length).toBeGreaterThanOrEqual(7);
    for (const text of descriptions) {
      expect(text).not.toMatch(/\bprov(e|es|ing|en)\b|complian|violate verified|certif/i);
      if (/SOX|HIPAA|FDA/.test(text)) expect(text).toMatch(/example/i);
    }
  });
  it('tells Rovo to answer in plain words and never to announce a proof', () => {
    expect(manifest).toContain('Answer in plain words first.');
    expect(manifest).toContain('Never tell the user that anything is proven.');
    expect(manifest).not.toMatch(/proof actions|call a patch proven|UNSAT certificate|the proof does not cover/);
  });
  it('titles the two screens the same way', () => {
    expect(read('ui/admin/index.html')).toContain('<title>Invariant workflow checker</title>');
    expect(read('ui/panel/index.html')).toContain('<title>Invariant approval check</title>');
  });
});

describe('where the interface sends people', () => {
  const PATH = 'in Jira settings, open Marketplace apps, then Invariant workflow checker under Apps';
  const empty: ModelStore = { get: async () => undefined, set: async () => {}, delete: async () => {} };
  it('gives that path when there is no saved check', async () => {
    const decision = await decideTransition(empty, { issueKey: 'CHG-1', projectKey: 'CHG', fromStatusId: 'a', toStatusId: 'b', actorAccountId: 'x' });
    expect(decision.errorMessage).toMatch(/^Invariant approval gate: there is no saved check for project CHG\./);
    expect(decision.errorMessage).toContain(PATH);
  });
  it('gives it in the issue panel too', () => {
    expect(flat(read('ui/panel/Panel.tsx'))).toContain(PATH);
  });
});

describe('headlines and labels in plain English', () => {
  it('counts problems', () => {
    const { model, result } = of('sox');
    expect(masterVerdict(model, result)).toMatchObject({ headline: '6 problems found', detail: 'The settings allow every one of these examples.' });
    const one = { ...result, violations: [{ ...result.violations[0], conditional: true }] };
    expect(masterVerdict(model, one)).toMatchObject({ headline: '1 possible problem', detail: '1 of 1 depends on a rule or page the app could not fully read.' });
  });
  it('says what was tested when nothing is wrong', () => {
    expect(masterVerdict(repaired.model, repaired.result).headline).toBe('No problems found in 5 checks');
    const { model, result } = { model: cleanModel(), result: verifyGovernanceModel(cleanModel()) };
    expect(masterVerdict(model, result).headline).toBe('No problems found: 4 of 5 checks had something to test');
    expect(masterVerdict(model, { ...result, certificate: null, complete: false }).headline).toBe('Not certified: the search did not finish');
    const gapped = { ...model, inputGaps: [{ code: 'X', message: 'm', blocksProof: true }] };
    expect(masterVerdict(gapped, { ...result, certificate: null }).headline).toBe('Not certified: parts of the settings could not be read');
  });
  it('labels each check row', () => {
    expect(checkResult('INV-SOD-01', of('sox').result)).toMatchObject({ label: '2 problems' });
    expect(checkResult('INV-SOD-01', repaired.result)).toMatchObject({ label: 'Passed' });
  });
  it('shortens the same in the panel', () => {
    const base = { digest: null, soundness: null, violationCount: 3, invariants: [], emptyChecks: [], assumedChecks: [], scannedAt: null, mode: 'enforce-closed' as const };
    expect(panelProof({ ...base, status: 'VIOLATIONS' }).label).toBe('3 problems');
    expect(panelProof({ ...base, status: 'PROVEN', violationCount: 0 }).label).toBe('No problems found');
  });
  it('explains every check in a sentence', () => {
    expect(INVARIANTS.map((i) => i.plain)).toEqual([
      'Nobody can both submit and approve the same item.',
      'Nobody identified as external can approve or deploy.',
      'Work cannot get stuck, and somebody can create it.',
      'Confidential items and their linked pages stay with cleared people.',
      'Done items have a resolution, and unfinished items do not.',
    ]);
  });
  it('gives warning codes plain names', () => {
    const named = ['RUNTIME_GATE', 'APPS_NOT_REPORTED', 'UNDECIDABLE_RULE', 'PROGRESS_UNDECIDABLE', 'VACUOUS_APPROVAL', 'UNLISTED_CONFLUENCE_VIEWERS', 'MULTIPLE_WORKFLOWS', 'STATE_LIMIT', 'INPUT_GAP'] as const;
    expect(named.map(warningLabel)).toEqual(['Approval gate', 'Apps', 'Rule not understood', 'Way out not shown', 'Approval never reached', 'Page viewers', 'Several workflows', 'Search stopped', 'Not read']);
  });
});

describe('related controls', () => {
  const ids = (list: Array<{ framework: string }>) => list.map((f) => f.framework);
  it('shows none while the example has problems in each', () => {
    const { model, result } = of('sox');
    expect(evidenceFor(model, result)).toEqual([]);
    expect(evidenceNotShown(model, result)).toHaveLength(4);
    expect(evidenceNotShown(model, result)[0].because).toContain('Segregation of duties (found problems)');
  });
  it('shows all four once every check was tested and passed', () => {
    expect(evidenceFor(repaired.model, repaired.result)).toHaveLength(4);
    expect(evidenceNotShown(repaired.model, repaired.result)).toEqual([]);
  });
  it('keeps those whose own checks passed when another check found something', () => {
    const model = variant((m) => { withPage(m); byId(m.transitions, 'deploy').postFunctions = []; });
    const result = verifyGovernanceModel(model);
    expect(result.violations.map((v) => v.invariant)).toContain('INV-INT-05');
    expect(ids(evidenceFor(model, result))).toEqual(['HIPAA section 164.312(a)(1)', 'ISO 27001 A.9']);
    expect(evidenceNotShown(model, result).map((f) => f.because)).toEqual(['Resolution integrity (found problems)', 'Resolution integrity (found problems)']);
  });
  it('drops a control whose deadlock check could not be established', () => {
    const model = variant(withPage);
    const result = verifyGovernanceModel(model);
    const unsure = { ...result, warnings: [...result.warnings, { code: 'PROGRESS_UNDECIDABLE' as const, message: 'm' }] };
    expect(ids(evidenceFor(model, unsure))).not.toContain('FDA 21 CFR Part 11, section 11.10');
    expect(evidenceNotShown(model, unsure)[0].because).toBe('Deadlock freedom (not established)');
  });
  it('shows none when the search stopped or something unread could hide a problem', () => {
    const model = variant(withPage);
    const result = verifyGovernanceModel(model);
    expect(evidenceFor(model, { ...result, complete: false, certificate: null })).toEqual([]);
    expect(evidenceFor({ ...model, inputGaps: [{ code: 'X', message: 'm', blocksProof: true }] }, { ...result, certificate: null })).toEqual([]);
  });
  it('says in the export whose matching it is', () => {
    const doc = certificateDocument(repaired.model, repaired.result, { source: 'sox', simulated: true, appliedLive: false }, '2026-11-29T00:00:00.000Z')!;
    expect(MAPPING_NOTE).toBe('This is our own matching of checks to controls. No auditor has reviewed it, and it is not a finding of compliance.');
    expect(doc.relatedControls).toEqual(evidenceFor(repaired.model, repaired.result));
    expect(doc.relatedControlsNote).toBe(MAPPING_NOTE);
    expect(doc).not.toHaveProperty('supports');
  });
});

describe('counting people', () => {
  const standIn = user(STAND_IN_ACCOUNT_ID, [], { displayName: 'Any other licensed user' });
  it('does not count the stand-in as a person', () => {
    expect(peopleSummary([user('a', []), user('b', []), standIn, user('c', [], { kind: 'app' })])).toEqual({ count: 2, noun: 'people', aside: 'plus a stand-in for other licensed users and 1 app listed apart' });
    expect(peopleSummary([user('a', []), standIn])).toEqual({ count: 1, noun: 'person', aside: 'plus a stand-in for other licensed users' });
  });
  it('says people, and nothing more, when everybody listed is one', () => {
    expect(peopleSummary(cleanModel().users)).toEqual({ count: 6, noun: 'people', aside: '' });
  });
  it('counts the same way in the export', () => {
    const model = variant((m) => void m.users.push(standIn));
    const doc = certificateDocument(model, verifyGovernanceModel(model), { source: 'live', simulated: false, appliedLive: false }, '2026-11-29T00:00:00.000Z')!;
    expect(doc.model).toMatchObject({ principals: 6, includesStandInForOtherUsers: true });
  });
});

/** A guard against the old wording coming back to a screen. */
describe('words no screen shows any more', () => {
  const SCREENS = ['ui/admin/App.tsx', 'ui/admin/Header.tsx', 'ui/admin/Animator.tsx', 'ui/admin/RepairTab.tsx', 'ui/admin/CertificateTab.tsx', 'ui/panel/Panel.tsx', 'ui/lib/explain.ts', 'ui/lib/verdict.ts'];
  const text = SCREENS.map((p) => flat(read(p))).join('\n');
  it.each([
    'Mathematical proof certificate', 'Synthesize optimal 0-1 MILP repair', 'digital twin and re-verify', 'in digital twin', 'blast-radius cost', 'Control evidence', 'Compliance Gate', 'Compliance Prover',
    'Apps, Invariant', '>Bisimulation quotient<', '>Product automaton<', 'Exploit and deadlock animator', 'Project proof (', 'Your segregation of duties', 'Syntactic out-degree',
    'syntactic linters', 'Inspect the certificate', 'Simulate patch', 'VIOLATIONS PROVEN', 'PROOF WITHHELD', 'Invariant Proof MCP', 'then prove segregation',
  ])('%s', (old) => {
    expect(text).not.toContain(old);
  });
  it('says so when the option it compares costs with does not fix everything', () => {
    expect(flat(read('ui/admin/RepairTab.tsx'))).toContain("{c.naive.repairs ? '.' : `, which does not fix everything.`}");
    expect(synthesizeRepair(loadBlueprint('sox'), { maxRuntimeMs: 30_000 }).comparison.naive.repairs).toBe(false);
  });
  it('says why there is no record code when problems were found', () => {
    expect(flat(read('ui/admin/CertificateTab.tsx'))).toContain('<strong>No record code.</strong> One is made only when a complete check finds no problems.');
  });
  it('keeps the four names the published privacy page uses', () => {
    for (const name of ['Certificate and controls', 'Data and privacy', 'Delete my stored working data', 'Purge enforced model']) expect(text).toContain(name);
  });
});

/** Missed once: the name was checked on screens and in the settings file, not in the engine, which writes screen text too. */
describe('old names, anywhere the app writes text', () => {
  const files = ['src', 'ui'].flatMap((root) => readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(ts|tsx|html)$/.test(f)).map((f) => `${root}/${f}`));
  it('are gone from every source file and the settings file', () => {
    expect(files.length).toBeGreaterThan(40);
    const found = [...files, 'manifest.yml'].filter((f) => /Formal Compliance|Compliance (Gate|Prover)|Proof MCP|Governance Proof/i.test(read(f)));
    expect(found).toEqual([]);
  });
  it.each([
    [{}, 'carries the Invariant approval gate (enforced at runtime)'],
    [{ disabled: 'true' }, 'carries the Invariant approval gate (reported disabled by Jira)'],
  ])('is not written beside a step that has the gate (%j)', (parameters, clause) => {
    expect(describeRule({ kind: 'rule', ruleKey: 'invariant:self-validator', parameters })).toBe(clause);
  });
});

describe('Confluence notes in plain words', () => {
  const site = (extra: Record<string, { status?: number; body?: unknown }> = {}) =>
    mockSite({
      overrides: {
        'GET /wiki/api/v2/pages/111': { body: { id: '111', title: 'Ledger', spaceId: '900' } },
        'GET /wiki/api/v2/pages/111/restriction-state': { body: { state: 'OPEN' } },
        'GET /wiki/api/v2/spaces/900/permissions': { body: { results: [] } },
        ...extra,
      },
    });
  const ANONYMOUS = 'The app may not be able to tell whether people who are not signed in can read linked pages. Please check the anonymous access settings of the space and the site.';
  it('asks for anonymous access to be checked', async () => {
    const { warnings } = await scanConfluencePagesExposure(['111'], site());
    expect(warnings).toEqual([ANONYMOUS]);
  });
  it('says who is counted when a page has viewing restrictions', async () => {
    const { warnings, links } = await scanConfluencePagesExposure(['111'], site({ 'GET /wiki/api/v2/pages/111/restriction-state': { body: { state: 'VIEW_RESTRICTED' } } }));
    expect(links[0].viewersUpperBound).toBe(true);
    expect(warnings).toEqual([
      'Confluence page 111 has viewing restrictions, or the app could not check for them. The app cannot list who is still allowed, so it counts everyone who can read the space. That may be more people than can open the page.',
      ANONYMOUS,
    ]);
  });
});
