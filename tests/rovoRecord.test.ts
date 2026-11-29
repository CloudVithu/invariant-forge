import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadBlueprint } from '../src/blueprints';
import { scanLiveJiraGovernance } from '../src/adapters/jiraScan';
import { verifyGovernanceModel, type Violation } from '../src/engine/modelChecker';
import { createUiHandlers } from '../src/resolvers/uiResolver';
import { loadBlueprintAction, NO_RECORD_CODE, repairAction, traceAction, verifyAction, type ModelStore } from '../src/services/actions';
import { STAND_IN_ACCOUNT_ID, type GovernanceModel, type PrincipalUser } from '../src/types/governance';
import { EGRESS_STATEMENT } from '../ui/lib/certificate';
import { exampleOfGroup } from '../ui/lib/explain';
import { byId, cleanModel, user, variant } from './fixtures';
import { mockSite } from './jiraFixtures';

function memoryStore(): ModelStore {
  const data = new Map<string, string>();
  return { get: async (k) => (data.has(k) ? JSON.parse(data.get(k)!) : undefined), set: async (k, v) => void data.set(k, JSON.stringify(v)), delete: async (k) => void data.delete(k) };
}
const working = (model: GovernanceModel): ModelStore => ({
  get: async (k) => (k.startsWith('working') ? (structuredClone(k.startsWith('working-meta') ? { source: 'live', simulated: false } : model) as any) : undefined),
  set: async () => {},
  delete: async () => {},
});
const CODE = /[0-9a-f]{64}/i;

/** Seen live: Rovo was sent no code for a result with problems, and wrote one of its own. */
describe('the record code Rovo and MCP clients are sent', () => {
  it('is the words "there is none" when problems were found, and no note says otherwise', async () => {
    const sent: any = await verifyAction(working(loadBlueprint('sox')), 'u1', {});
    expect(sent.certificate).toBeNull();
    expect(NO_RECORD_CODE).toBe('No record code exists for this result. Do not make one up. One is made only when a complete check finds no problems.');
    expect(sent.recordCode).toBe(NO_RECORD_CODE);
    expect(sent.scope).toContain(NO_RECORD_CODE);
    expect(sent.scope).not.toMatch(/no run of the modeled configuration breaks|is a record of/i);
    expect(sent.scope).toContain('not a finding of compliance');
    expect(JSON.stringify(sent)).not.toMatch(CODE);
  });
  it('says the same when something unread stopped certification', async () => {
    const model = variant((m) => void (m.inputGaps = [{ code: 'X', message: 'm', blocksProof: true }]));
    const sent: any = await verifyAction(working(model), 'u1', {});
    expect(sent.violations).toEqual([]);
    expect(sent.recordCode).toBe(NO_RECORD_CODE);
    expect(sent.scope).not.toMatch(/no run of the modeled configuration breaks/i);
  });
  it('is the certificate digest, character for character, when a record exists', async () => {
    const sent: any = await verifyAction(working(cleanModel()), 'u1', {});
    expect(sent.recordCode).toMatch(CODE);
    expect(sent.recordCode).toBe(sent.certificate.digest);
    expect(sent.scope).toMatch(/recordCode.*no run of the modeled configuration breaks a check/);
    expect(sent.scope).toContain('emptyChecks');
    expect(sent.scope).toContain('assumedChecks');
    expect(sent.scope).not.toContain(NO_RECORD_CODE);
  });
  it('belongs to the proposed fix after a repair, and is none where no fix was checked', async () => {
    const fixed: any = await repairAction(working(loadBlueprint('sox')), 'u1', {});
    expect(fixed.status).toBe('REPAIRED');
    expect(fixed.recordCode).toBe(fixed.certificate.digest);
    expect(fixed.scope).toContain('A record code in this result belongs to the proposed fix, which has not been applied.');
    const unread: any = await repairAction(working(variant((m) => void (m.inputGaps = [{ code: 'X', message: 'm', blocksProof: true }]))), 'u1', {});
    expect(unread.certificate).toBeNull();
    expect(unread.recordCode).toBe(NO_RECORD_CODE);
  });
  it('never appears in what loading or tracing returns', async () => {
    const store = memoryStore();
    for (const sent of [await loadBlueprintAction(store, 'u1', { framework: 'sox' }), await traceAction(store, 'u1', { invariant: 'INV-SOD-01' })])
      expect(JSON.stringify(sent)).not.toMatch(CODE);
  });
});

describe('what the Rovo agent is told about answers', () => {
  const prompt = readFileSync('manifest.yml', 'utf8').replace(/\s+/g, ' ');
  it.each([
    'A record code exists only when the recordCode field of a verify or patch result is a 64-character code.',
    'Copy it exactly, character for character.',
    'In every other case say that there is no record code. Never write a code that is not in an action result.',
    'When violations is empty and certificate is not null, report the record code',
    'When violations exist, first say how many problems the result lists',
    'Never shorten a trace, and never describe one by comparing it with another.',
  ])('includes: %s', (sentence) => {
    expect(prompt).toContain(sentence);
  });
});

describe('notes in plain words', () => {
  it('writes the scan notes without check codes or patterns', async () => {
    const { warnings } = await scanLiveJiraGovernance({ projectKeys: ['FIN'] }, mockSite());
    expect(warnings).toContain(
      'Who counts as external, and so not cleared for confidential data, is guessed from group names containing "contractor", "vendor", "external", "partner", "outsourc" or "guest", and from portal-only accounts. Please check this before relying on the external-person and confidentiality checks.',
    );
    expect(warnings).toContain('What each transition does (submit, approve, deploy and so on) is guessed from its name. Please review the list below.');
    expect(warnings).toContain(
      'Needed work is taken from what groups can do today: transitions limited to a group, and editing. A fix tries to keep it. Editing, approving and deploying by groups with external-looking names is not counted as needed.',
    );
    expect(warnings.join('\n')).not.toMatch(/INV-|\/contractor\||privileged|access paths|analyzed groups/);
  });
  it('says what the approval gate note means', () => {
    const model = variant((m) => void (byId(m.transitions, 'approve').validators = [{ kind: 'rule', ruleKey: 'invariant:self-validator', parameters: {} }]));
    const note = verifyGovernanceModel(model).warnings.find((w) => w.code === 'RUNTIME_GATE')!.message;
    expect(note.startsWith('The Invariant approval gate is on "')).toBe(true);
    expect(note).toContain('The search for problems does not count on the gate to stop anything. The check that work can always move on does not count on the gate to let anybody through.');
    expect(JSON.stringify(verifyGovernanceModel(model))).not.toMatch(/the Invariant gate\b/);
  });
  it('describes the single workflow update', async () => {
    const handlers = createUiHandlers({ store: memoryStore(), api: () => mockSite(), now: () => new Date('2026-11-29T00:00:00Z') });
    const call = (name: string, payload: Record<string, unknown> = {}) => (handlers as any)[name]({ payload, accountId: 'u1', context: {} });
    await call('selectModelSource', { source: 'sox' });
    const run = await call('runMilpRepair');
    const notes = run.preview.operations.filter((o: any) => o.channel === 'workflow').map((o: any) => o.note);
    expect(notes.length).toBeGreaterThan(0);
    for (const note of notes) expect(note).toBe('All the workflow changes in this fix are sent to Jira together, as one update.');
  });
  it('says plainly that nothing outside is declared', () => {
    expect(EGRESS_STATEMENT).toBe('The app declares no outside addresses, and the checking runs inside Atlassian Forge.');
  });
});

describe('the name shown beside a problem about a group of people', () => {
  const about = (users: PrincipalUser[], who = users[0].accountId) => {
    const model = variant((m) => void (m.users = users));
    return exampleOfGroup(model, { subject: { archetypeId: 'set below' }, replay: { candidate: who } } as unknown as Violation);
  };
  const same = (id: string) => user(id, ['devs'], { displayName: id });
  const standIn = user(STAND_IN_ACCOUNT_ID, ['devs'], { displayName: 'Any other licensed user' });

  it('is only the name when nobody else has the same access', () => {
    expect(about([same('dana'), user('someone-else', ['approvers'])])).toBe('dana');
  });
  it('says it is an example when others have the same access', () => {
    expect(about([same('field-demo-bot'), same('b')])).toBe('Example: field-demo-bot. 1 other has the same access.');
    expect(about([same('alice'), same('b'), same('c'), same('d')])).toBe('Example: alice. 3 others have the same access.');
  });
  it('does not count the stand-in as one of the others', () => {
    expect(about([same('alice'), standIn])).toBe('Example: alice. Other licensed users have the same access.');
    expect(about([same('alice'), same('b'), same('c'), standIn])).toBe('Example: alice. 2 others and other licensed users have the same access.');
    expect(about([standIn, same('b')], STAND_IN_ACCOUNT_ID)).toBe('Example: Any other licensed user. 1 other has the same access.');
  });
  it('is nothing for a problem that is not about a person', () => {
    expect(exampleOfGroup(cleanModel(), { subject: {} } as unknown as Violation)).toBeNull();
  });
  it('is what the problem list shows', () => {
    expect(readFileSync('ui/admin/Animator.tsx', 'utf8')).toContain('exampleOfGroup(model, v)');
  });
});
