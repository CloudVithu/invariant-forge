import { describe, expect, it, vi } from 'vitest';
import { loadBlueprint } from '../src/blueprints';
import { synthesizeRepair } from '../src/engine/cegarRepair';

const solver = vi.hoisted(() => ({ feasible: true }));
vi.mock('../src/engine/milpSolver', async (original) => {
  const real = await original<typeof import('../src/engine/milpSolver')>();
  return {
    ...real,
    // A solve that ran out of time: whatever it holds is unproven, in either direction.
    solveMilp: (p: Parameters<typeof real.solveMilp>[0]) => {
      const r = real.solveMilp({ ...p, maxRuntimeMs: 60_000 });
      return solver.feasible ? { ...r, timedOut: true } : { ...r, feasible: false, solution: [], optimalCost: Infinity, timedOut: true };
    },
  };
});

describe('a timed-out solve proves nothing', () => {
  it.each([
    ['a feasible incumbent is not called optimal', true],
    ['an unfinished search is not called infeasible', false],
  ])('%s', (_name, feasible) => {
    solver.feasible = feasible;
    const r = synthesizeRepair(loadBlueprint('sox'), { maxRuntimeMs: 60_000 });
    expect(r).toMatchObject({ status: 'INCONCLUSIVE', patchedModel: null, selectedKnobs: [], finalVerification: null });
  });
});
