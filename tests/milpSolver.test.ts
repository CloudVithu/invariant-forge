import { describe, expect, it } from 'vitest';
import { chvatalGreedy, solveMilp, type MilpProblem } from '../src/engine/milpSolver';

const problem = (p: Partial<MilpProblem> & Pick<MilpProblem, 'costs'>): MilpProblem => ({
  covering: [],
  packing: [],
  ...p,
});

/** Independent oracle: enumerates every 0-1 assignment. */
function bruteForce(p: MilpProblem): number | null {
  let best: number | null = null;
  for (let mask = 0; mask < 1 << p.costs.length; mask++) {
    const at = (j: number) => (mask >> j) & 1;
    const dot = (row: number[]) => row.reduce((sum, a, j) => sum + a * at(j), 0);
    if (p.covering.some((r) => dot(r.coefficients) < r.bound - 1e-9)) continue;
    if (p.packing.some((r) => dot(r.coefficients) > r.bound + 1e-9)) continue;
    const cost = dot(p.costs);
    if (best === null || cost < best) best = cost;
  }
  return best;
}

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('solveMilp', () => {
  it('returns the zero vector when nothing has to be covered', () => {
    const r = solveMilp(problem({ costs: [3, 1] }));
    expect(r).toMatchObject({ feasible: true, optimalCost: 0, solution: [0, 0] });
  });

  it('beats the Chvatal greedy trap', () => {
    // Greedy takes the 1/1 and 1/2 ... sets; the single big set at 1.05 is optimal.
    const p = problem({
      costs: [1, 1 / 2, 1 / 3, 1.05],
      covering: [
        { coefficients: [1, 0, 0, 1], bound: 1 },
        { coefficients: [0, 1, 0, 1], bound: 1 },
        { coefficients: [0, 0, 1, 1], bound: 1 },
      ],
    });
    expect(chvatalGreedy(p).cost).toBeGreaterThan(1.05);
    const r = solveMilp(p);
    expect(r.optimalCost).toBeCloseTo(1.05, 12);
    expect(r.solution).toEqual([0, 0, 0, 1]);
  });

  it('honours packing limits even when they force a dearer cover', () => {
    const r = solveMilp(
      problem({
        costs: [1, 1, 5],
        covering: [
          { coefficients: [1, 0, 1], bound: 1 },
          { coefficients: [0, 1, 1], bound: 1 },
        ],
        packing: [{ coefficients: [1, 1, 0], bound: 1 }],
      }),
    );
    expect(r).toMatchObject({ feasible: true, optimalCost: 5, solution: [0, 0, 1] });
  });

  it('supports packing rows with negative coefficients (z0 requires z1)', () => {
    const r = solveMilp(
      problem({
        costs: [1, 3, 9],
        covering: [{ coefficients: [1, 0, 1], bound: 1 }],
        packing: [{ coefficients: [1, -1, 0], bound: 0 }],
      }),
    );
    expect(r).toMatchObject({ feasible: true, optimalCost: 4, solution: [1, 1, 0] });
  });

  it('handles a negative packing bound that forces a selection', () => {
    const r = solveMilp(
      problem({ costs: [4, 2], packing: [{ coefficients: [-1, -1], bound: -1 }] }),
    );
    expect(r).toMatchObject({ feasible: true, optimalCost: 2, solution: [0, 1] });
  });

  it('reports infeasibility when no subset covers a row', () => {
    const r = solveMilp(problem({ costs: [1, 1], covering: [{ coefficients: [1, 1], bound: 3 }] }));
    expect(r.feasible).toBe(false);
    expect(r.optimalCost).toBe(Infinity);
    expect(r.solution).toEqual([]);
  });

  it('reports infeasibility caused by covering against packing', () => {
    const r = solveMilp(
      problem({
        costs: [1, 1],
        covering: [{ coefficients: [1, 1], bound: 2 }],
        packing: [{ coefficients: [1, 1], bound: 1 }],
      }),
    );
    expect(r.feasible).toBe(false);
  });

  it('handles the empty problem', () => {
    expect(solveMilp(problem({ costs: [] }))).toMatchObject({ feasible: true, optimalCost: 0 });
  });

  it.each([
    ['negative cost', { costs: [-1] }],
    ['NaN cost', { costs: [Number.NaN] }],
    ['negative covering coefficient', { costs: [1], covering: [{ coefficients: [-1], bound: 1 }] }],
    ['non-positive covering bound', { costs: [1], covering: [{ coefficients: [1], bound: 0 }] }],
    ['ragged row', { costs: [1, 2], packing: [{ coefficients: [1], bound: 1 }] }],
  ])('rejects malformed input: %s', (_name, p) => {
    expect(() => solveMilp(problem(p as MilpProblem))).toThrow(/MILP/);
  });

  it('matches exhaustive enumeration on 400 random mixed instances', () => {
    const rnd = lcg(20261125);
    let infeasible = 0;
    for (let k = 0; k < 400; k++) {
      const n = 4 + Math.floor(rnd() * 9);
      const row = (density: number, max: number, signed: boolean) =>
        Array.from({ length: n }, () => {
          if (rnd() > density) return 0;
          const v = 1 + Math.floor(rnd() * max);
          return signed && rnd() < 0.35 ? -v : v;
        });
      const p: MilpProblem = {
        costs: Array.from({ length: n }, () =>
          rnd() < 0.5 ? Math.floor(rnd() * 12) : Math.round(rnd() * 1000) / 100,
        ),
        covering: Array.from({ length: 2 + Math.floor(rnd() * 6) }, () => ({
          coefficients: row(0.4, 4, false),
          bound: 1 + Math.floor(rnd() * 5),
        })),
        packing: Array.from({ length: Math.floor(rnd() * 4) }, () => ({
          coefficients: row(0.5, 4, true),
          bound: Math.floor(rnd() * 7) - 1,
        })),
      };
      const expected = bruteForce(p);
      const actual = solveMilp(p);
      expect(actual.feasible, `instance ${k}`).toBe(expected !== null);
      if (expected === null) infeasible++;
      else {
        expect(actual.optimalCost, `instance ${k}`).toBeCloseTo(expected, 9);
        const cost = actual.solution.reduce((s, z, j) => s + z * p.costs[j], 0);
        expect(cost).toBeCloseTo(expected, 9);
        for (const r of p.covering)
          expect(r.coefficients.reduce((s, a, j) => s + a * actual.solution[j], 0)).toBeGreaterThanOrEqual(r.bound);
        for (const r of p.packing)
          expect(r.coefficients.reduce((s, a, j) => s + a * actual.solution[j], 0)).toBeLessThanOrEqual(r.bound);
      }
    }
    // Guards against a vacuous sample in either direction.
    expect(infeasible).toBeGreaterThan(20);
    expect(infeasible).toBeLessThan(380);
  });

  it('prunes far below the 2^40 tree on a structured 40-variable instance', () => {
    const n = 40;
    const rnd = lcg(7);
    const p: MilpProblem = {
      costs: Array.from({ length: n }, () => 1 + Math.floor(rnd() * 20)),
      covering: Array.from({ length: 14 }, (_, i) => ({
        coefficients: Array.from({ length: n }, (_, j) => (j % 14 === i || rnd() < 0.12 ? 1 : 0)),
        bound: 1,
      })),
      packing: [],
    };
    const r = solveMilp(p);
    expect(r.feasible).toBe(true);
    expect(r.nodesExplored).toBeLessThan(200_000);
  });
});

describe('implication-heavy instances, as produced by the repair loop', () => {
  it('stays small when most rows are signed packing rows', () => {
    let worst = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const rnd = lcg(seed);
      const n = 40;
      const pick = (k: number) => Array.from({ length: k }, () => Math.floor(rnd() * n));
      const row = (plus: number[], minus: number[]) => {
        const r = new Array<number>(n).fill(0);
        minus.forEach((j) => (r[j] = -1));
        plus.forEach((j) => (r[j] = 1));
        return r;
      };
      const p: MilpProblem = {
        costs: Array.from({ length: n }, () => 1 + Math.floor(rnd() * 6)),
        covering: Array.from({ length: 4 }, () => ({ coefficients: row(pick(5), []), bound: 1 })),
        packing: Array.from({ length: 45 }, () => {
          const requires = [...new Set(pick(1 + Math.floor(rnd() * 2)))];
          return { coefficients: row(requires, pick(3)), bound: requires.length - 1 };
        }),
      };
      worst = Math.max(worst, solveMilp(p).nodesExplored);
    }
    expect(worst).toBeLessThan(20_000);
  }, 120_000);
});

describe('chvatalGreedy', () => {
  it('reports infeasible instead of returning a partial cover', () => {
    const r = chvatalGreedy(problem({ costs: [1], covering: [{ coefficients: [1], bound: 2 }] }));
    expect(r.feasible).toBe(false);
  });
});
