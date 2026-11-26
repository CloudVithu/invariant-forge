import { existsSync, readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { loadBlueprint } from '../src/blueprints';
import { synthesizeRepair, type RepairResult } from '../src/engine/cegarRepair';
import { repairAction, type ModelStore, type RepairSummary } from '../src/services/actions';

const store: ModelStore = { get: async () => undefined, set: async () => {}, delete: async () => {} };

/** Runs `work` on a clock that advances `step` milliseconds each time it is read, so speed is exact. */
function onClock<T>(step: number, work: () => T): T {
  let now = 0;
  const spy = vi.spyOn(performance, 'now').mockImplementation(() => (now += step));
  const restore = () => spy.mockRestore();
  let result: T;
  try {
    result = work();
  } catch (error) {
    restore();
    throw error;
  }
  if (result instanceof Promise) return result.finally(restore) as T;
  restore();
  return result;
}

describe('the repair action under Forge’s slower processors', () => {
  /** How many clock readings the SOX repair needs to be proven, and to also finish its comparisons. */
  let proven = 0;
  let compared = 0;
  beforeAll(() => {
    const fewest = (done: (r: RepairResult) => boolean) => {
      let [no, yes] = [0, 400_000];
      while (yes - no > 1) {
        const mid = (no + yes) >> 1;
        if (done(onClock(1, () => synthesizeRepair(loadBlueprint('sox'), { maxRuntimeMs: mid })))) yes = mid;
        else no = mid;
      }
      return yes;
    };
    proven = fewest((r) => r.status === 'REPAIRED');
    compared = fewest((r) => r.status === 'REPAIRED' && !r.comparison.baselinesSkipped);
  }, 60_000);

  const run = async (milliseconds: number, readings: number) =>
    (await onClock(milliseconds / readings, () => repairAction(store, null, { model: 'sox' }))) as RepairSummary;

  it('has a real gap between proving a repair and comparing it', () => {
    expect(compared).toBeGreaterThan(proven + 10);
  });

  // On a Forge server the comparisons of the SOX example did not fit in 3.5 seconds.
  it.each([4_000, 6_000, 10_000])('finishes the comparisons when the whole repair takes %i ms', async (milliseconds) => {
    const r = await run(milliseconds, compared);
    expect(r).toMatchObject({ ok: true, status: 'REPAIRED', optimalCost: 4 });
    expect(r.comparison).toMatchObject({ baselinesSkipped: false, naive: { cost: 54, repairs: false, residualViolations: 3 }, greedy: { cost: 6, repairs: true } });
  });

  it('still stops within the 55 seconds Forge allows an action', async () => {
    const r = await run(300_000, compared);
    expect(r.status).toBe('INCONCLUSIVE');
  });

  it('sends no figures at all for comparisons it did not finish', async () => {
    // Long enough in all to prove the repair, too short to compare it, on whatever budget the action has.
    let skipped: RepairSummary | undefined;
    for (let milliseconds = 12_000; milliseconds <= 60_000 && !skipped; milliseconds += 250) {
      const r = await run(milliseconds, Math.floor((proven + compared) / 2));
      if (r.status === 'REPAIRED' && (r.comparison as any)?.baselinesSkipped) skipped = r;
    }
    expect(skipped).toBeDefined();
    expect(skipped!.optimalCost).toBe(4);
    expect(Object.keys(skipped!.comparison!).sort()).toEqual(['baselinesSkipped', 'note']);
    expect((skipped!.comparison as any).note).toMatch(/not computed/i);
    expect(JSON.stringify(skipped!.comparison)).not.toMatch(/\d/);
  }, 60_000);

  it('states the limits of its claim in every answer, for clients that have no agent instructions', async () => {
    const r = (await repairAction(store, null, { model: 'fda' })) as RepairSummary;
    expect(r.scope).toMatch(/among the changes the solver offers/);
    expect(r.scope).toMatch(/not a finding of compliance with any law/);
    expect(r.scope).toMatch(/nothing was changed/i);
  });
});

const manifest = readFileSync('manifest.yml', 'utf8');
const section = (from: string, to: string) => manifest.slice(manifest.indexOf(from), manifest.indexOf(to));
const prompt = section('      prompt: |', '      conversationStarters:').replace(/\s+/g, ' ');
const starters = [...section('      conversationStarters:', '      actions:').matchAll(/- "([^"]+)"/g)].map((m) => m[1]);

describe('what the Rovo agent is told', () => {
  it('does not offer to check live workflows, which no action can do', () => {
    expect(starters).toHaveLength(3);
    for (const s of starters) expect(s).not.toMatch(/active|live|your (workflows|site)/i);
    expect(starters[0]).toMatch(/SOX blueprint/);
  });
  it.each([
    ['report comparisons that were not computed as exactly that', /baselinesSkipped.*not computed.*no figures/i],
    ['bound the minimum to what the solver offers', /among the changes the solver offers.*never.*least possible disruption/i],
    ['never claim legal compliance', /never say.*compliance with SOX, HIPAA, FDA 21 CFR Part 11 or any other law/i],
    ['fetch the trace instead of offering it', /call trace-escalation-witness.*before you answer/i],
    ['quote each enabling clause whole', /enabling clause in full/i],
  ])('to %s', (_rule, wording) => {
    expect(prompt).toMatch(wording);
  });
  it('and the action descriptions say that comparisons can be missing', () => {
    expect(manifest.replace(/\s+/g, ' ')).toMatch(/key: synthesize-milp-patch.*comparisons when time allows/);
  });
});

describe('module icons', () => {
  const resources = Object.fromEntries([...manifest.matchAll(/ {2}- key: (\S+)\n {4}path: (\S+)/g)].map((m) => [m[1], m[2]]));
  const modules = [...manifest.matchAll(/- key: invariant-[\w-]+\n {6}resource: (\S+)[\s\S]*?\n {6}icon: (\S+)/g)];
  it('covers the three modules that have one', () => {
    expect(modules).toHaveLength(3);
    expect([...manifest.matchAll(/^ {6}icon:/gm)]).toHaveLength(3);
  });
  it('uses the documented resource form, naming the module’s own bundle and a file the build ships', () => {
    for (const [, resource, icon] of modules) {
      expect(icon).toBe(`resource:${resource};icon.svg`);
      expect(resources[resource]).toBeDefined();
    }
    expect(existsSync('ui/public/icon.svg')).toBe(true);
    for (const config of ['vite.admin.config.ts', 'vite.panel.config.ts']) expect(readFileSync(config, 'utf8')).toContain("publicDir: '../public'");
  });
});
