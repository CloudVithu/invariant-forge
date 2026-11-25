/**
 * Exact 0-1 MILP solver for weighted covering problems with side constraints:
 *
 *     min  c^T z     s.t.  A_cov z >= b_cov,   A_pack z <= b_pack,   z in {0,1}^n
 *
 * with c >= 0, A_cov >= 0 and b_cov > 0. Packing rows may carry coefficients and bounds of any sign,
 * which lets callers state implications such as "z_i requires z_j" (z_i - z_j <= 0).
 *
 * Depth-first branch and bound. Every pruning rule is a proof that the subtree holds no strictly
 * better solution, so the returned objective is optimal, not heuristic.
 *
 * This module deliberately has no imports: the HiGHS parity harness runs it directly under Node.
 */

export interface LinearRow {
  coefficients: number[];
  bound: number;
}

export interface MilpProblem {
  costs: number[];
  /** Rows of A_cov z >= b_cov. */
  covering: LinearRow[];
  /** Rows of A_pack z <= b_pack. */
  packing: LinearRow[];
  /** Wall-clock budget; the search stops and reports timedOut when it is spent. */
  maxRuntimeMs?: number;
}

export interface MilpSolution {
  feasible: boolean;
  /** Infinity when infeasible. */
  optimalCost: number;
  /** Empty when infeasible. */
  solution: number[];
  nodesExplored: number;
  runtimeMs: number;
  /**
   * True when the budget ran out. Nothing is then proven: a returned solution satisfies every row but
   * may not be optimal, and feasible=false does not mean infeasible.
   */
  timedOut: boolean;
}

export const DEFAULT_MAX_RUNTIME_MS = 3500;

export interface GreedySolution {
  feasible: boolean;
  cost: number;
  solution: number[];
}

const EPS = 1e-9;

function validate({ costs, covering, packing }: MilpProblem): void {
  const n = costs.length;
  const fail = (why: string): never => {
    throw new Error(`Invalid MILP: ${why}`);
  };
  if (costs.some((c) => !Number.isFinite(c) || c < 0)) fail('costs must be finite and non-negative');
  for (const row of [...covering, ...packing]) {
    if (row.coefficients.length !== n) fail(`row has ${row.coefficients.length} coefficients, expected ${n}`);
    if (!Number.isFinite(row.bound) || row.coefficients.some((a) => !Number.isFinite(a)))
      fail('rows must be finite');
  }
  for (const row of covering) {
    if (row.bound <= 0) fail('covering bounds must be positive');
    if (row.coefficients.some((a) => a < 0)) fail('covering coefficients must be non-negative');
  }
}

/** Chvatal ratio: cost per unit of total covering contribution. */
function chvatalRatio(p: MilpProblem, j: number): number {
  let contribution = 0;
  for (const row of p.covering) contribution += row.coefficients[j];
  return p.costs[j] / Math.max(1, contribution);
}

export function solveMilp(p: MilpProblem): MilpSolution {
  const startedAt = performance.now();
  validate(p);
  const total = p.costs.length;

  // A variable that helps no covering row and relaxes no packing row can only add cost: fix it to 0.
  // The rest are ordered by Chvatal ratio, which also decides the branching order inside a row.
  const order: number[] = [];
  for (let j = 0; j < total; j++) {
    const useful =
      p.covering.some((r) => r.coefficients[j] > 0) || p.packing.some((r) => r.coefficients[j] < 0);
    if (useful) order.push(j);
  }
  const ratio = new Map(order.map((j) => [j, chvatalRatio(p, j)]));
  order.sort((a, b) => ratio.get(a)! - ratio.get(b)! || a - b);

  const n = order.length;
  const cost = order.map((j) => p.costs[j]);
  const integralCosts = cost.every(Number.isInteger);

  // Uniform view of both row kinds. `need` is what must still be supplied by setting free variables to
  // 1, `net[k]` is what variable k supplies (negative when it consumes), and `help` is its positive part.
  // Covering rows have need = b; a packing row a^T z <= b has need = -b and net supply -a. A row is satisfied with every free variable at 0 exactly when need <= 0.
  const rows = [
    ...p.covering.map((r) => ({ need: r.bound, net: order.map((j) => r.coefficients[j]) })),
    ...p.packing.map((r) => ({ need: -r.bound, net: order.map((j) => 0 - r.coefficients[j]) })),
  ];
  const m = rows.length;
  const need = rows.map((r) => r.need);
  const net = rows.map((r) => r.net);
  const help = net.map((r) => r.map((a) => Math.max(0, a)));
  /** Most that the still-free variables can supply to each row. */
  const reach = help.map((r) => r.reduce((sum, a) => sum + a, 0));
  const byUnitCost = help.map((r) =>
    Array.from({ length: n }, (_, k) => k)
      .filter((k) => r[k] > 0)
      .sort((x, y) => cost[x] / r[x] - cost[y] / r[y]),
  );

  const free = new Uint8Array(n).fill(1);
  const current = new Array<number>(n).fill(0);
  const slack = new Array<number>(n).fill(0);
  let best: number[] | null = null;
  let bestCost = Infinity;
  let nodesExplored = 0;
  const deadline = startedAt + (p.maxRuntimeMs ?? DEFAULT_MAX_RUNTIME_MS);
  let timedOut = false;

  /**
   * Admissible lower bound on the cost still to be paid by free variables, from the unmet rows alone
   * (harm is ignored, which only weakens the bound). It is the larger of two bounds that hold for every
   * feasible completion:
   *  - dual packing: y >= 0 with A'^T y <= c gives y^T need <= c^T z by weak duality. A' caps each
   *    coefficient at the remaining need, which is valid for 0-1 variables;
   *  - single row: the fractional knapsack-cover optimum of any one row.
   */
  function lowerBound(): number {
    let dual = 0;
    let single = 0;
    for (let k = 0; k < n; k++) slack[k] = cost[k];
    for (let i = 0; i < m; i++) {
      const rem = need[i];
      if (rem <= EPS) continue;
      const row = help[i];
      let y = Infinity;
      for (const k of byUnitCost[i]) {
        if (!free[k]) continue;
        const candidate = slack[k] / Math.min(row[k], rem);
        if (candidate < y) y = candidate;
      }
      if (y > 0 && y < Infinity) {
        dual += y * rem;
        for (const k of byUnitCost[i]) if (free[k]) slack[k] = Math.max(0, slack[k] - y * Math.min(row[k], rem));
      }
      let left = rem;
      let paid = 0;
      for (const k of byUnitCost[i]) {
        if (!free[k]) continue;
        if (row[k] >= left) {
          paid += (cost[k] * left) / row[k];
          break;
        }
        paid += cost[k];
        left -= row[k];
      }
      if (paid > single) single = paid;
    }
    const bound = Math.max(dual, single);
    return integralCosts ? Math.ceil(bound - 1e-7) : bound;
  }

  function branch(spent: number): void {
    if (timedOut) return;
    // Reading the clock on every node would cost more than most nodes do.
    if (nodesExplored++ % 512 === 0 && performance.now() > deadline) {
      timedOut = true;
      return;
    }
    if (spent >= bestCost - EPS) return;

    // Unmet row with the fewest free helpers; some helper must be 1, so branching there is complete.
    let target = -1;
    let targetSize = Infinity;
    for (let i = 0; i < m; i++) {
      if (need[i] <= EPS) continue;
      if (reach[i] < need[i] - EPS) return;
      let size = 0;
      for (const k of byUnitCost[i]) size += free[k];
      if (size < targetSize) {
        target = i;
        targetSize = size;
      }
    }
    if (target < 0) {
      // Every row holds with the free variables at 0, and costs are non-negative: optimal here.
      bestCost = spent;
      best = current.slice();
      return;
    }
    if (spent + lowerBound() >= bestCost - EPS) return;

    let pick = -1;
    for (let k = 0; k < n; k++) {
      if (free[k] && help[target][k] > 0) {
        pick = k;
        break;
      }
    }
    free[pick] = 0;
    for (let i = 0; i < m; i++) reach[i] -= help[i][pick];

    current[pick] = 1;
    for (let i = 0; i < m; i++) need[i] -= net[i][pick];
    branch(spent + cost[pick]);
    current[pick] = 0;
    for (let i = 0; i < m; i++) need[i] += net[i][pick];

    branch(spent);

    free[pick] = 1;
    for (let i = 0; i < m; i++) reach[i] += help[i][pick];
  }

  branch(0);

  const found = best as number[] | null;
  const solution = found ? new Array<number>(total).fill(0) : [];
  if (found) order.forEach((j, k) => (solution[j] = found[k]));
  return {
    feasible: found !== null,
    // Re-summed from the solution so no accumulated branching error reaches the caller.
    optimalCost: found ? solution.reduce((sum, z, j) => sum + z * p.costs[j], 0) : Infinity,
    solution,
    nodesExplored,
    runtimeMs: performance.now() - startedAt,
    timedOut,
  };
}

/**
 * Chvatal's greedy covering heuristic, used only as a comparison baseline. It ignores packing rows
 * while choosing and reports whether its final selection happens to satisfy every row.
 */
export function chvatalGreedy(p: MilpProblem): GreedySolution {
  validate(p);
  const n = p.costs.length;
  const z = new Array<number>(n).fill(0);
  const rem = p.covering.map((r) => r.bound);
  while (rem.some((r) => r > EPS)) {
    let pick = -1;
    let pickRatio = Infinity;
    for (let j = 0; j < n; j++) {
      if (z[j]) continue;
      let gain = 0;
      p.covering.forEach((r, i) => (gain += Math.max(0, Math.min(r.coefficients[j], rem[i]))));
      if (gain > EPS && p.costs[j] / gain < pickRatio - EPS) {
        pick = j;
        pickRatio = p.costs[j] / gain;
      }
    }
    if (pick < 0) break;
    z[pick] = 1;
    p.covering.forEach((r, i) => (rem[i] -= r.coefficients[pick]));
  }
  const dot = (row: number[]) => row.reduce((sum, a, j) => sum + a * z[j], 0);
  const feasible =
    p.covering.every((r) => dot(r.coefficients) >= r.bound - EPS) &&
    p.packing.every((r) => dot(r.coefficients) <= r.bound + EPS);
  return { feasible, cost: dot(p.costs), solution: z };
}
