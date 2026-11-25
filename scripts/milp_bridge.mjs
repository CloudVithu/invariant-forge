// Reads a JSON array of MilpProblem on stdin, solves each with the shipped TypeScript solver
// (Node >= 22.18 strips types natively, so no build step or extra dependency), writes JSON to stdout.
import { readFileSync } from 'node:fs';
import { solveMilp } from '../src/engine/milpSolver.ts';

const problems = JSON.parse(readFileSync(0, 'utf8'));
const results = problems.map((p) => {
  const r = solveMilp(p);
  return { ...r, optimalCost: r.feasible ? r.optimalCost : null };
});
process.stdout.write(JSON.stringify(results));
