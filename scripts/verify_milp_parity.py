"""Parity gate: the shipped TypeScript 0-1 MILP solver against scipy.optimize.milp (HiGHS).

Generates 100 seeded covering+packing instances (18-24 binaries), solves each with both engines, and
requires identical feasibility and objectives within 1e-6. The TypeScript solution vector is also
checked against every constraint here, so a matching objective cannot hide an invalid assignment.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import numpy as np
from scipy.optimize import Bounds, LinearConstraint, milp

ROOT = Path(__file__).resolve().parent.parent
INSTANCES = 100
TOLERANCE = 1e-6


def chvatal_trap(rng: np.random.Generator, n: int) -> tuple[list[float], list[list[float]], list[float]]:
    """k disjoint singletons priced 1/1..1/k against one set covering all k rows at 1+eps.

    Chvatal's greedy buys every singleton (cost H_k); the optimum is the single large set.
    """
    k = int(rng.integers(6, 10))
    costs = [round(1.0 / (i + 1), 6) for i in range(k)] + [round(1.0 + float(rng.uniform(0.01, 0.2)), 6)]
    costs += [round(float(c), 2) for c in rng.uniform(0.2, 3.0, n - len(costs))]
    rows = []
    for i in range(k):
        row = [0.0] * n
        row[i] = 1.0
        row[k] = 1.0
        for j in range(k + 1, n):
            if rng.random() < 0.18:
                row[j] = 1.0
        rows.append(row)
    return costs, rows, [1.0] * k


def random_cover(rng: np.random.Generator, n: int) -> tuple[list[float], list[list[float]], list[float]]:
    integral = rng.random() < 0.5
    costs = [float(c) for c in rng.integers(1, 20, n)] if integral else [round(float(c), 3) for c in rng.uniform(0.1, 12, n)]
    rows, bounds = [], []
    for _ in range(int(rng.integers(7, 14))):
        row = [float(rng.integers(1, 6)) if rng.random() < 0.35 else 0.0 for _ in range(n)]
        if not any(row):
            row[int(rng.integers(0, n))] = 1.0
        rows.append(row)
        bounds.append(float(rng.integers(1, max(2, int(sum(row) * 0.45) + 1))))
    return costs, rows, bounds


def make_instance(rng: np.random.Generator, index: int) -> dict:
    n = int(rng.integers(18, 25))
    costs, cov, cov_b = chvatal_trap(rng, n) if index % 3 == 0 else random_cover(rng, n)
    packing = []
    for _ in range(int(rng.integers(2, 6))):
        # Cardinality caps, weighted budgets, and signed implication rows as emitted by the CEGAR loop.
        kind = rng.integers(0, 3)
        if kind == 0:
            row = [1.0 if rng.random() < 0.4 else 0.0 for _ in range(n)]
            bound = float(rng.integers(1, 5))
        elif kind == 1:
            row = [float(rng.integers(1, 5)) if rng.random() < 0.4 else 0.0 for _ in range(n)]
            bound = float(rng.integers(3, 14))
        else:
            row = [0.0] * n
            for j in rng.choice(n, size=4, replace=False):
                row[int(j)] = -1.0 if rng.random() < 0.5 else 1.0
            bound = float(rng.integers(-1, 2))
        packing.append({"coefficients": row, "bound": bound})
    return {
        "costs": costs,
        "covering": [{"coefficients": r, "bound": b} for r, b in zip(cov, cov_b)],
        "packing": packing,
    }


def solve_highs(p: dict) -> tuple[bool, float | None]:
    cov = np.array([r["coefficients"] for r in p["covering"]])
    cov_b = np.array([r["bound"] for r in p["covering"]])
    pack = np.array([r["coefficients"] for r in p["packing"]])
    pack_b = np.array([r["bound"] for r in p["packing"]])
    n = len(p["costs"])
    result = milp(
        c=np.array(p["costs"]),
        integrality=np.ones(n),
        bounds=Bounds(0, 1),
        constraints=[LinearConstraint(cov, lb=cov_b), LinearConstraint(pack, ub=pack_b)],
        # The HiGHS default gap is 1e-4, which would let it stop short of a proven optimum.
        options={"mip_rel_gap": 0.0},
    )
    if result.status == 0:
        return True, float(result.fun)
    if result.status == 2:
        return False, None
    raise RuntimeError(f"HiGHS returned status {result.status}: {result.message}")


def constraint_errors(p: dict, z: list[int]) -> list[str]:
    errors = []
    if len(z) != len(p["costs"]) or any(v not in (0, 1) for v in z):
        return ["solution is not a 0-1 vector of the right length"]
    dot = lambda row: sum(a * v for a, v in zip(row, z))
    errors += [f"covering row {i}" for i, r in enumerate(p["covering"]) if dot(r["coefficients"]) < r["bound"] - TOLERANCE]
    errors += [f"packing row {i}" for i, r in enumerate(p["packing"]) if dot(r["coefficients"]) > r["bound"] + TOLERANCE]
    return errors


def main() -> int:
    rng = np.random.default_rng(20261125)
    problems = [make_instance(rng, i) for i in range(INSTANCES)]
    bridge = subprocess.run(
        ["node", "--disable-warning=ExperimentalWarning", str(ROOT / "scripts" / "milp_bridge.mjs")],
        input=json.dumps(problems),
        capture_output=True,
        text=True,
        cwd=ROOT,
        timeout=300,
    )
    if bridge.returncode != 0:
        print(bridge.stderr, file=sys.stderr)
        return 1
    ours = json.loads(bridge.stdout)
    if len(ours) != INSTANCES:
        print(f"bridge returned {len(ours)} results for {INSTANCES} instances", file=sys.stderr)
        return 1

    mismatches, feasible_count, max_gap = 0, 0, 0.0
    for i, (p, ts) in enumerate(zip(problems, ours)):
        feasible, objective = solve_highs(p)
        problem_errors = []
        if feasible != ts["feasible"]:
            problem_errors.append(f"feasibility HiGHS={feasible} TS={ts['feasible']}")
        elif feasible:
            feasible_count += 1
            gap = abs(objective - ts["optimalCost"])
            max_gap = max(max_gap, gap)
            if gap >= TOLERANCE:
                problem_errors.append(f"objective HiGHS={objective} TS={ts['optimalCost']}")
            problem_errors += constraint_errors(p, ts["solution"])
        if problem_errors:
            mismatches += 1
            print(f"instance {i}: {'; '.join(problem_errors)}", file=sys.stderr)

    if not 20 <= feasible_count <= INSTANCES - 5:
        print(f"unbalanced sample: {feasible_count} feasible of {INSTANCES}", file=sys.stderr)
        return 1
    nodes = [r["nodesExplored"] for r in ours]
    times = [r["runtimeMs"] for r in ours]
    print(
        f"MILP parity: {mismatches}/{INSTANCES} mismatches | feasible {feasible_count}, "
        f"infeasible {INSTANCES - feasible_count} | max gap {max_gap:.2e} | "
        f"TS nodes median {int(np.median(nodes))}, max {max(nodes)} | TS max {max(times):.1f} ms"
    )
    return 1 if mismatches else 0


if __name__ == "__main__":
    sys.exit(main())
