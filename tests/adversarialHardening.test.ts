import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadBlueprint } from '../src/blueprints';
import { synthesizeRepair, type RepairStatus } from '../src/engine/cegarRepair';
import { verifyGovernanceModel } from '../src/engine/modelChecker';
import { createUiHandlers } from '../src/resolvers/uiResolver';
import { repairAction, traceAction, verifyAction, type ModelStore } from '../src/services/actions';
import type { GovernanceModel } from '../src/types/governance';
import { exitGates, gatePatterns, whyMissed } from '../ui/lib/explain';
import { layoutWorkflow } from '../ui/lib/graphLayout';
import { registerTimeline } from '../ui/lib/stateSummary';
import { replayPath } from '../ui/lib/trace';
import { masterVerdict } from '../ui/lib/verdict';
import { inGroup, status, transition } from './fixtures';
import { mockSite } from './jiraFixtures';
import { tangle } from './pathological';

const timed = <T,>(work: () => T): { value: T; ms: number } => {
  const started = performance.now();
  const value = work();
  return { value, ms: performance.now() - started };
};
const until = (ms: number) => performance.now() + ms;
/** Room for a slow machine. Before the repair loop checked its clock, the overrun was over 4000 ms. */
const SLACK_MS = 1500;
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
const STATUSES: RepairStatus[] = ['ALREADY_COMPLIANT', 'REPAIRED', 'INFEASIBLE', 'ITERATION_LIMIT', 'INCONCLUSIVE'];

describe('cyclic 25-status, 80-transition workflows', () => {
  const build = (seed: number) => tangle(seed, { hardDeadlocks: seed % 3 === 0 ? 2 : 0 });

  it('really has the hostile features it claims', () => {
    const m = build(1);
    expect([m.statuses.length, m.transitions.length]).toEqual([25, 80]);
    expect(m.transitions.some((t) => t.type === 'global')).toBe(true);
    expect(m.transitions.filter((t) => t.type === 'directed' && t.fromStatusIds.includes(t.toStatusId)).length + build(2).transitions.filter((t) => t.type === 'directed' && t.fromStatusIds.includes(t.toStatusId)).length).toBeGreaterThan(0);
    expect(m.permissionGrants.BROWSE_PROJECTS).toEqual([{ type: 'anyone' }]);
    expect(m.users.some((u) => u.groups.some((g) => g.startsWith('empty')))).toBe(false);
    // The island leads only to itself, and nothing but a global transition could lead into it.
    const island = new Set(['s22', 's23', 's24']);
    const directed = m.transitions.filter((t) => t.type === 'directed');
    expect(directed.some((t) => t.fromStatusIds.every((f) => island.has(f)))).toBe(true);
    expect(directed.filter((t) => island.has(t.toStatusId) !== t.fromStatusIds.every((f) => island.has(f)))).toEqual([]);
    const trapped = build(3);
    for (const id of ['s1', 's2']) expect(trapped.transitions.some((t) => t.type === 'global' || t.fromStatusIds.includes(id)), id).toBe(false);
  });

  it.each(SEEDS)('seed %i: verification stops at its deadline and never certifies an unfinished search', (seed) => {
    const model = build(seed);
    const { value: r, ms } = timed(() => verifyGovernanceModel(model, { deadline: until(1500) }));
    expect(ms).toBeLessThan(1500 + SLACK_MS);
    if (!r.complete) {
      expect(r.certificate).toBeNull();
      expect(r.warnings.map((w) => w.code)).toContain('STATE_LIMIT');
    }
    if (r.certificate) expect(r.violations).toEqual([]);
    expect(masterVerdict(model, r).tone === 'proven').toBe(r.certificate !== null && r.emptyChecks.length === 0);
  });

  it.each(SEEDS)('seed %i: repair stops at its budget and claims nothing it did not prove', (seed) => {
    const { value: r, ms } = timed(() => synthesizeRepair(build(seed), { maxRuntimeMs: 1500 }));
    expect(ms).toBeLessThan(1500 + SLACK_MS);
    expect(STATUSES).toContain(r.status);
    if (r.status === 'REPAIRED') expect(r.finalVerification).toMatchObject({ complete: true, violations: [] });
    else if (r.status !== 'ALREADY_COMPLIANT') expect([r.patchedModel, r.finalVerification]).toEqual([null, null]);
    if (r.status === 'INCONCLUSIVE') expect(r.reason).toBeTruthy();
  });

  it.each(SEEDS)('seed %i: the interface helpers draw and explain it without throwing', (seed) => {
    const model = build(seed);
    const r = verifyGovernanceModel(model, { deadline: until(600) });
    const { value: g, ms } = timed(() => layoutWorkflow(model));
    expect(ms).toBeLessThan(1500);
    expect(g.nodes).toHaveLength(25);
    expect([g.width, g.height].every((n) => Number.isFinite(n) && n > 0)).toBe(true);
    for (const v of r.violations) {
      expect(replayPath(v, model)).toHaveLength(v.witness.length);
      if (v.replay) expect(registerTimeline(v, model)).toHaveLength(v.witness.length);
      expect(whyMissed(v, model).body.length).toBeGreaterThan(0);
    }
    for (const s of model.statuses) {
      const gates = exitGates(model, s.id, 'P0');
      if (gates) expect(gatePatterns(gates).reduce((n, p) => n + p.names.length, 0)).toBe(model.users.length);
    }
  });
});

describe('budgets on large populations', () => {
  it.each([400, 1500])('%i users: repair stays within its budget', (users) => {
    const { value: r, ms } = timed(() => synthesizeRepair(tangle(10, { users }), { maxRuntimeMs: 1500 }));
    expect(ms).toBeLessThan(1500 + SLACK_MS);
    expect(STATUSES).toContain(r.status);
  });
  it('a budget of zero is refused at once', () => {
    const { value: r, ms } = timed(() => synthesizeRepair(tangle(10, { users: 1500 }), { maxRuntimeMs: 0 }));
    expect(r.status).toBe('INCONCLUSIVE');
    expect(ms).toBeLessThan(1000);
  });
  it('a repair proven just before the deadline survives it, without its baselines', () => {
    // Every look at the clock advances it by one, so a budget is an exact number of looks.
    const at = (maxRuntimeMs: number) => {
      let now = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now++);
      try {
        return synthesizeRepair(loadBlueprint('sox'), { maxRuntimeMs });
      } finally {
        clock.mockRestore();
      }
    };
    const smallest = (holds: (r: ReturnType<typeof at>) => boolean) => {
      let [no, yes] = [0, 200_000];
      expect(holds(at(yes))).toBe(true);
      while (yes - no > 1) {
        const mid = (no + yes) >> 1;
        if (holds(at(mid))) yes = mid;
        else no = mid;
      }
      return yes;
    };
    const proven = smallest((r) => r.status === 'REPAIRED');
    const compared = smallest((r) => r.status === 'REPAIRED' && !r.comparison.baselinesSkipped);
    expect(at(proven - 1)).toMatchObject({ status: 'INCONCLUSIVE', patchedModel: null });
    expect(compared).toBeGreaterThan(proven + 10);
    for (const share of [0, 0.25, 0.5, 0.75]) {
      const r = at(Math.floor(proven + (compared - proven) * share));
      expect(r).toMatchObject({ status: 'REPAIRED', optimalCost: 4, comparison: { baselinesSkipped: true, optimal: { repairs: true, residualViolations: 0 }, naive: { residualViolations: null } } });
    }
  });
});

describe('unresolvable hard deadlocks', () => {
  /** A compliant model plus statuses that can be entered and have no exit for any change to open. */
  const trapped = (n: number): GovernanceModel => {
    const m = loadBlueprint('clean');
    for (let i = 0; i < n; i++) {
      m.statuses.push(status(`void${i}`, 'INDETERMINATE'));
      m.transitions.push(transition(`fall${i}`, 'progress', `void${i}`, 'standard', inGroup('change-authors')));
    }
    return m;
  };
  it('finds each one', () => {
    const keys = verifyGovernanceModel(trapped(3)).violations.map((v) => v.key);
    expect(keys).toEqual(['INV-DLK-03|void0', 'INV-DLK-03|void1', 'INV-DLK-03|void2']);
  });
  it('a status with no exit at all is not blamed on the linter', () => {
    const v = verifyGovernanceModel(trapped(1)).violations[0];
    expect(v).toMatchObject({ outDegree: 0, missedBySyntacticLinter: false });
    expect(whyMissed(v, trapped(1)).headline).not.toMatch(/passes WL008/);
    expect(exitGates(trapped(1), 'void0', 'CLN1')).toBeNull();
  });
  it('cutting off the way in would stop all work, so it is reported infeasible or repaired honestly', () => {
    const { value: r, ms } = timed(() => synthesizeRepair(trapped(2), { maxRuntimeMs: 8000 }));
    expect(ms).toBeLessThan(8000 + SLACK_MS);
    if (r.status === 'REPAIRED') expect(verifyGovernanceModel(r.patchedModel!)).toMatchObject({ violations: [], complete: true });
    else expect(['INFEASIBLE', 'INCONCLUSIVE', 'ITERATION_LIMIT']).toContain(r.status);
  });
  it('is never called repaired when every route leads into the trap', () => {
    const m = loadBlueprint('clean');
    m.statuses = [status('in', 'TODO'), status('void', 'INDETERMINATE')];
    m.transitions = [transition('create', 'INITIAL', 'in', 'initiate'), transition('fall', 'in', 'void', 'standard')];
    m.projects = [{ ...m.projects[0], requiredAuthorizedPaths: [] }];
    m.confluenceLinks = [];
    const r = synthesizeRepair(m, { maxRuntimeMs: 8000 });
    expect(['INFEASIBLE', 'ITERATION_LIMIT']).toContain(r.status);
    expect([r.patchedModel, r.finalVerification, r.selectedKnobs]).toEqual([null, null, []]);
  });
});

describe('degenerate models', () => {
  const base = () => loadBlueprint('clean');
  const cases: Array<[string, (m: GovernanceModel) => void]> = [
    ['no transitions', (m) => (m.transitions = [])],
    ['no projects', (m) => (m.projects = [])],
    ['no permissions at all', (m) => (m.permissionGrants = { BROWSE_PROJECTS: [], EDIT_ISSUES: [], TRANSITION_ISSUES: [], ASSIGN_ISSUES: [] })],
    ['everything granted to anyone', (m) => (m.permissionGrants = { BROWSE_PROJECTS: [{ type: 'anyone' }], EDIT_ISSUES: [{ type: 'anyone' }], TRANSITION_ISSUES: [{ type: 'anyone' }], ASSIGN_ISSUES: [{ type: 'anyone' }] })],
    ['only empty groups', (m) => m.users.forEach((u) => (u.groups = []))],
    ['one user in every group', (m) => (m.users = [{ ...m.users[0], groups: [...new Set(m.users.flatMap((u) => u.groups))] }])],
    ['one status that loops on itself globally', (m) => {
      m.statuses = [status('only', 'INDETERMINATE')];
      m.transitions = [transition('create', 'INITIAL', 'only', 'initiate'), transition('spin', 'GLOBAL', 'only', 'standard')];
      m.projects.forEach((p) => (p.requiredAuthorizedPaths = []));
    }],
    ['no done status', (m) => m.statuses.forEach((s) => (s.category = 'INDETERMINATE'))],
    ['awkward names', (m) => {
      m.statuses[0].name = '</script>; assignee=self; approver=none';
      m.users[0].displayName = 'other (x); resolution=set';
      m.transitions[1].name = '𝕏'.repeat(300);
    }],
  ];
  it.each(cases)('%s: verifies, repairs and draws without throwing', (_n, change) => {
    const m = base();
    change(m);
    const r = verifyGovernanceModel(m, { deadline: until(2000) });
    expect(STATUSES).toContain(synthesizeRepair(m, { maxRuntimeMs: 2000 }).status);
    expect(layoutWorkflow(m).nodes).toHaveLength(m.statuses.length);
    for (const v of r.violations) {
      expect(whyMissed(v, m).body).not.toBe('');
      for (const cell of registerTimeline(v, m).flat()) expect(cell.value).toBeTruthy();
    }
  });
});

describe('service entry points under load', () => {
  const heavy = tangle(3);
  const memory = (): ModelStore & { data: Map<string, string> } => {
    const data = new Map<string, string>([['working-model:u', JSON.stringify(heavy)]]);
    return { data, get: async (k) => (data.has(k) ? JSON.parse(data.get(k)!) : undefined), set: async (k, v) => void data.set(k, JSON.stringify(v)), delete: async (k) => void data.delete(k) };
  };
  const clocked = async (work: () => Promise<any>) => {
    const started = performance.now();
    const value = await work();
    return { value, ms: performance.now() - started };
  };
  // Forge stops an action after 55 s. Each stays far inside that; without deadlines verification alone takes about 20 s.
  it('Rovo actions answer in time and claim no compliance from an unfinished search', async () => {
    const v = await clocked(() => verifyAction(memory(), 'u', {}));
    expect(v.ms).toBeLessThan(15_000);
    expect(v.value).toMatchObject({ ok: true, certified: false });
    expect((await clocked(() => traceAction(memory(), 'u', {}))).ms).toBeLessThan(15_000);
    expect((await clocked(() => repairAction(memory(), 'u', {}))).ms).toBeLessThan(12_000 + SLACK_MS);
  });
  it('the repair resolver spends its time solving, not re-verifying', async () => {
    const h = createUiHandlers({ store: memory(), api: () => mockSite() });
    const r = await clocked(() => h.runMilpRepair({ payload: {}, accountId: 'u', context: {} }));
    expect(r.value).toMatchObject({ ok: true, repair: { status: expect.any(String) } });
    expect(r.ms).toBeLessThan(8000 + 2500);
  });
  it('the bootstrap resolver answers in time', async () => {
    const h = createUiHandlers({ store: memory(), api: () => mockSite() });
    expect((await clocked(() => h.getBootstrapState({ payload: {}, accountId: 'u', context: {} }))).ms).toBeLessThan(15_000);
  });
});

// ---------------------------------------------------------------------------------------------------
// Static scan of everything that ships
// ---------------------------------------------------------------------------------------------------

const repo = path.resolve(import.meta.dirname, '..');
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const read = (dir: string) => walk(path.join(repo, dir)).map((f) => ({ file: path.relative(repo, f), text: readFileSync(f, 'utf8') }));
/** Comments are prose; what matters is what runs. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('static scan of src/ and ui/', () => {
  const src = read('src');
  const all = [...src, ...read('ui')];
  const offenders = (files: typeof all, pattern: RegExp) => files.flatMap(({ file, text }) => [...code(text).matchAll(pattern)].map((m) => `${file}: ${m[0]}`));

  it('scans a plausible number of files', () => {
    expect(src.length).toBeGreaterThan(25);
    expect(all.length).toBeGreaterThan(45);
  });
  it('catches what it is looking for', () => {
    const planted = [{ file: 'x.ts', text: "const a = 'https://evil.example/x'; fetch(a); new WebSocket(b); navigator.sendBeacon(c); @import 'y'; <script src=\"//cdn.example/z.js\">" }];
    for (const p of [EXTERNAL_URL, NETWORK_CALL, CSS_IMPORT]) expect(offenders(planted, p).length).toBeGreaterThan(0);
  });
  it('names no external address', () => {
    // The SVG namespace is an identifier, not an address that anything requests.
    expect(offenders(all, EXTERNAL_URL).filter((o) => !o.includes('www.w3.org/2000/svg'))).toEqual([]);
  });
  it('makes no network call of its own', () => {
    expect(offenders(all, NETWORK_CALL)).toEqual([]);
  });
  it('loads no external font, stylesheet or script', () => {
    expect(offenders(all, CSS_IMPORT)).toEqual([]);
    for (const { file, text } of all.filter((f) => f.file.endsWith('.html')))
      for (const m of text.matchAll(/(?:src|href)="([^"]+)"/g)) expect(m[1], file).toMatch(/^\.\//);
  });
  it('declares no external permission in the manifest', () => {
    const manifest = readFileSync(path.join(repo, 'manifest.yml'), 'utf8');
    expect(manifest).not.toMatch(/^\s+(?:external|content|fetch):/m);
    expect(manifest).toContain('ari:cloud:ecosystem::app/cb47c25c-5876-42a2-a8a4-a34347f3e9c2');
  });
  it.each(['/rest/api/3/applicationrole', '/rest/api/3/workflow/search', '/rest/api/3/search'])('never names %s', (forbidden) => {
    expect(all.filter((f) => code(f.text).includes(forbidden)).map((f) => f.file)).toEqual([]);
  });
  it('builds every REST path in src/adapters/ with the route template', () => {
    const adapters = src.filter((f) => f.file.startsWith('src/adapters/'));
    const paths = adapters.flatMap(({ file, text }) => [...code(text).matchAll(/(.{0,5}.)\/(?:rest|wiki)\//g)].map((m) => ({ file, before: m[1] })));
    expect(paths.length).toBeGreaterThan(25);
    expect(paths.filter((p) => !p.before.endsWith('route`')).map((p) => `${p.file}: ${p.before}`)).toEqual([]);
    expect(adapters.filter((f) => /assumeTrustedRoute|routeFromAbsolute/.test(f.text)).map((f) => f.file)).toEqual([]);
    for (const { file, text } of adapters)
      if (/route`/.test(code(text)) && !file.endsWith('productApi.ts')) expect(text, file).toMatch(/import \{[^}]*\broute\b[^}]*\} from '\.\/productApi'/);
    expect(adapters.find((f) => f.file.endsWith('productApi.ts'))!.text).toMatch(/import api, \{ route,[^}]*\} from '@forge\/api'/);
  });
  it('acts as the app in exactly one place, the workflow validator', () => {
    const uses = src.flatMap(({ file, text }) => [...code(text).matchAll(/asAppApi\(\)(?!: ProductApi)|\.asApp\(\)/g)].map((m) => `${file} ${m[0]}`));
    expect(uses.sort()).toEqual(['src/adapters/productApi.ts .asApp()', 'src/adapters/productApi.ts .asApp()', 'src/index.ts asAppApi()']);
  });
});

const EXTERNAL_URL = /(?:https?:|wss?:)\/\/[^\s'"`)]+|["'`(]\/\/[a-z0-9-]+\.[a-z]{2,}[^\s'"`)]*/gi;
const NETWORK_CALL = /(?<![.\w])fetch\(|window\.fetch|globalThis\.fetch|XMLHttpRequest|new WebSocket|EventSource\(|sendBeacon|importScripts|requestRemote|invokeRemote/g;
/** url(#id) points inside the same drawing. */
const CSS_IMPORT = /@import|url\((?!#)|@font-face/g;
