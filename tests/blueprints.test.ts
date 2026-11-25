import { describe, expect, it } from 'vitest';
import { BLUEPRINT_IDS, loadBlueprint, parseBlueprintId } from '../src/blueprints';
import { synthesizeRepair } from '../src/engine/cegarRepair';
import { isPathAuthorized } from '../src/engine/knobs';
import { applyMutations } from '../src/engine/mutations';
import { verifyGovernanceModel } from '../src/engine/modelChecker';

const expected = {
  sox: ['INV-DLK-03', 'INV-ESC-02', 'INV-INT-05', 'INV-PHI-04', 'INV-SOD-01'],
  hipaa: ['INV-DLK-03', 'INV-PHI-04'],
  fda: ['INV-ESC-02', 'INV-INT-05', 'INV-SOD-01'],
} as const;

// The compliant 'clean' reference has its own suite in phase2Engine.test.ts.
describe.each(BLUEPRINT_IDS.filter((id) => id !== 'clean') as Array<keyof typeof expected>)('%s blueprint', (id) => {
  const model = loadBlueprint(id);
  const result = verifyGovernanceModel(model);

  it('contains exactly its advertised violation classes, all definite', () => {
    expect([...new Set(result.violations.map((v) => v.invariant))]).toEqual(expected[id]);
    expect(result.violations.every((v) => !v.conditional)).toBe(true);
    expect(result.warnings).toEqual([]);
  });
  it('declares only required paths that work today', () => {
    for (const p of model.projects)
      for (const path of p.requiredAuthorizedPaths)
        expect(isPathAuthorized(model, p.projectKey, path), `${p.projectKey} ${path.archetypeGroup} ${path.fromStatusId}>${path.toStatusId}`).toBe(true);
  });
  it('is repaired to a certified model that keeps every required path and beats naive revocation', () => {
    const r = synthesizeRepair(model);
    expect(r.status).toBe('REPAIRED');
    const patched = applyMutations(model, r.selectedKnobs.map((k) => k.mutation));
    const check = verifyGovernanceModel(patched);
    expect(check.violations).toEqual([]);
    expect(check.certificate!.soundness).toBe('exact');
    expect(r.comparison.optimal.disruption).toBe(0);
    expect(r.comparison.naive.cost).toBeGreaterThan(r.optimalCost);
    expect(r.comparison.naive.disruption).toBeGreaterThan(0);
    expect(r.comparison.naive.repairs).toBe(false);
  });
  it('fits a Forge KVS value (240 KiB) and returns a fresh copy', () => {
    expect(Buffer.byteLength(JSON.stringify(model))).toBeLessThan(200_000);
    loadBlueprint(id).users.length = 0;
    expect(loadBlueprint(id).users.length).toBeGreaterThan(0);
  });
});

describe('parseBlueprintId', () => {
  it.each([
    ['sox', 'sox'],
    ['SOX 404', 'sox'],
    ['HIPAA_PHI', 'hipaa'],
    ['FDA 21 CFR Part 11', 'fda'],
    ['gdpr', null],
    ['', null],
    [undefined, null],
  ])('%s -> %s', (input, id) => expect(parseBlueprintId(input)).toBe(id));
});
