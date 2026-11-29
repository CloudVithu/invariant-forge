import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadBlueprint, BLUEPRINT_IDS, type BlueprintId } from '../src/blueprints';
import { synthesizeRepair } from '../src/engine/cegarRepair';
import { CHECKED_INVARIANTS, verifyGovernanceModel, type VerificationResult, type Violation } from '../src/engine/modelChecker';
import { createUiHandlers } from '../src/resolvers/uiResolver';
import type { GovernanceModel, WorkflowTransitionSpec } from '../src/types/governance';
import { bezierPoint, layoutWorkflow, wrapLabel, type Box } from '../ui/lib/graphLayout';
import { followsOneActor, parseStateSummary, registerTimeline } from '../ui/lib/stateSummary';
import { replayPath } from '../ui/lib/trace';
import { masterVerdict, panelProof, sodBadge, pagePill } from '../ui/lib/verdict';
import { exitGates, whyMissed } from '../ui/lib/explain';
import { pathMatrix } from '../ui/lib/blastRadius';
import { certificateDocument, INVARIANTS } from '../ui/lib/certificate';
import { parseList, shortDigest } from '../ui/lib/format';
import { applyFailure } from '../ui/lib/applyFailure';

const overlaps = (a: Box, b: Box, slack = 0) => a.x + slack < b.x + b.w && b.x + slack < a.x + a.w && a.y + slack < b.y + b.h && b.y + slack < a.y + a.h;
const t = (id: string, from: string[], to: string, extra: Partial<WorkflowTransitionSpec> = {}): WorkflowTransitionSpec => ({
  id, name: id, fromStatusIds: from, toStatusId: to, type: 'directed', transitionClass: 'standard', postFunctions: [], ...extra,
});
const verified = Object.fromEntries(BLUEPRINT_IDS.map((id) => [id, verifyGovernanceModel(loadBlueprint(id))])) as Record<string, VerificationResult>;
const violation = (id: string, invariant: string, n = 0) => verified[id].violations.filter((v) => v.invariant === invariant)[n];

describe('parseStateSummary', () => {
  it('reads every variable the engine writes', () => {
    const last = violation('sox', 'INV-SOD-01').witness.at(-1)!;
    expect(parseStateSummary(last.stateSummary)).toEqual({
      kind: 'issue',
      values: { status: 'Approved for Release', assignee: 'self', approver: 'self', resolution: 'unset', confidential: 'off', submitted: 'true', approved: 'true' },
    });
  });
  it('is not confused by status or people names that contain the separators', () => {
    const s = 'status=A; assignee=B; assignee=other (X; approver=none); approver=none; resolution=set; confidential=on; submitted=false; approved=false';
    expect(parseStateSummary(s)).toMatchObject({ kind: 'issue', values: { resolution: 'set', confidential: 'on', submitted: 'false' } });
    expect(parseStateSummary('status=Wait; go=now; assignee=self; approver=none; resolution=set; confidential=on; submitted=false; approved=true')).toMatchObject({
      values: { status: 'Wait; go=now', assignee: 'self' },
    });
  });
  it('reads the Confluence form', () => {
    expect(parseStateSummary(violation('hipaa', 'INV-PHI-04').witness[0].stateSummary)).toEqual({
      kind: 'page', allowedGroups: ['clinicians', 'privacy-officers'], anonymousAccess: true,
    });
    expect(parseStateSummary('allowedGroups=[]; anonymousAccess=false')).toEqual({ kind: 'page', allowedGroups: [], anonymousAccess: false });
  });
  it('returns null for anything else', () => {
    expect(parseStateSummary('')).toBeNull();
    expect(parseStateSummary('status=A; assignee=none')).toBeNull();
  });
  it('parses every step of every blueprint witness', () => {
    for (const r of Object.values(verified)) for (const v of r.violations) for (const s of v.witness) expect(parseStateSummary(s.stateSummary), s.stateSummary).not.toBeNull();
  });
});

describe('registerTimeline', () => {
  const changed = (v: Violation, m: GovernanceModel) => registerTimeline(v, m).map((cells) => cells.filter((c) => c.changed).map((c) => c.key));
  it('marks exactly the variables each step changed, starting from the state before creation', () => {
    expect(changed(violation('sox', 'INV-SOD-01'), loadBlueprint('sox'))).toEqual([['status'], ['approver'], ['status', 'assignee'], ['status', 'submitted'], ['status', 'approved']]);
  });
  it('treats confidential as already on when a security level is configured', () => {
    const drop = verified.hipaa.violations.find((v) => v.goal.kind === 'securityDrop')!;
    expect(changed(drop, loadBlueprint('hipaa'))).toEqual([['status'], ['status'], ['status', 'confidential']]);
  });
  it('compares with the recorded start when a trace does not begin with creation', () => {
    const v = structuredClone(violation('sox', 'INV-SOD-01'));
    v.witness = v.witness.slice(1);
    v.replay!.start = { ...v.replay!.start, statusId: 'backlog' };
    v.replay!.moves = v.replay!.moves.slice(1);
    expect(changed(v, loadBlueprint('sox'))[0]).toEqual(['approver']);
  });
  describe('in a finding that is about the issue rather than one person', () => {
    const at = (id: BlueprintId, invariant: string, step: number) =>
      Object.fromEntries(registerTimeline(violation(id, invariant), loadBlueprint(id))[step].map((c) => [c.key, c.value]));
    it('names people instead of saying self', () => {
      expect(at('sox', 'INV-DLK-03', 1)).toMatchObject({ assignee: 'Dana Petrov', approver: 'none' });
      for (const id of BLUEPRINT_IDS)
        for (const v of verified[id].violations.filter((x) => !followsOneActor(x)))
          for (const cell of registerTimeline(v, loadBlueprint(id)).flat()) expect(cell.value, `${v.key} ${cell.key}`).not.toMatch(/^self$|^other \(/);
    });
    it('says who submitted and who approved, not whether one arbitrary person did', () => {
      expect(at('sox', 'INV-INT-05', 2)).toMatchObject({ submitted: 'Dana Petrov', approved: 'nobody' });
      expect(at('sox', 'INV-INT-05', 5)).toMatchObject({ submitted: 'Dana Petrov', approved: 'Helen Marsh', resolution: 'set' });
      expect(changed(violation('sox', 'INV-INT-05'), loadBlueprint('sox'))[3]).toEqual(['status', 'approved']);
    });
    it('keeps self where one person is the point', () => {
      expect(violation('sox', 'INV-SOD-01') && followsOneActor(violation('sox', 'INV-SOD-01'))).toBe(true);
      expect(followsOneActor(violation('sox', 'INV-ESC-02'))).toBe(true);
      expect(followsOneActor(verified.hipaa.violations.find((v) => v.goal.kind === 'admit')!)).toBe(true);
      expect([violation('sox', 'INV-DLK-03'), violation('sox', 'INV-INT-05'), verified.hipaa.violations.find((v) => v.goal.kind === 'securityDrop')!].map(followsOneActor)).toEqual([false, false, false]);
      expect(at('sox', 'INV-SOD-01', 4)).toMatchObject({ assignee: 'self', submitted: 'true', approved: 'true' });
    });
  });
  it('has no register for a Confluence finding', () => {
    expect(registerTimeline(violation('hipaa', 'INV-PHI-04'), loadBlueprint('hipaa'))).toEqual([]);
  });
});

describe('replayPath', () => {
  it('gives status ids for each step, so that duplicate status names cannot mislead the drawing', () => {
    const model = loadBlueprint('sox');
    const v = violation('sox', 'INV-SOD-01');
    expect(replayPath(v, model).map((p) => [p.kind, p.fromId, p.toId])).toEqual([
      ['transition', '', 'backlog'], ['field', 'backlog', 'backlog'], ['transition', 'backlog', 'progress'], ['transition', 'progress', 'review'], ['transition', 'review', 'approved'],
    ]);
    model.statuses.find((s) => s.id === 'approved')!.name = 'Backlog';
    expect(replayPath(v, model).at(-1)!.toId).toBe('approved');
  });
  it('agrees with the names in every witness', () => {
    for (const id of BLUEPRINT_IDS) {
      const model = loadBlueprint(id);
      const name = (s: string) => model.statuses.find((x) => x.id === s)?.name ?? '(new)';
      for (const v of verified[id].violations.filter((x) => x.replay))
        expect(replayPath(v, model).map((p) => [name(p.fromId), name(p.toId)])).toEqual(v.witness.map((s) => [s.fromStatus, s.toStatus]));
    }
  });
  it('places a Confluence view on its page', () => {
    expect(replayPath(violation('hipaa', 'INV-PHI-04'), loadBlueprint('hipaa'))).toEqual([{ kind: 'page', fromId: '', toId: '', transitionId: null, pageId: 'phi-plans' }]);
  });
});

describe('layoutWorkflow', () => {
  it('puts the SOX spine left to right by category and depth, with the hold status below it', () => {
    const { nodes } = layoutWorkflow(loadBlueprint('sox'));
    const x = (id: string) => nodes.find((n) => n.id === id)!;
    expect(['backlog', 'progress', 'review', 'approved', 'deployed'].map((id) => x(id).cx)).toEqual([...['backlog', 'progress', 'review', 'approved', 'deployed'].map((id) => x(id).cx)].sort((a, b) => a - b));
    expect(new Set(['backlog', 'progress', 'review', 'approved', 'deployed'].map((id) => x(id).cy)).size).toBe(1);
    expect(x('hold').cy).toBeGreaterThan(x('review').cy + x('review').h);
    expect(x('hold').cx).toBeGreaterThan(x('review').cx);
    expect(x('hold').cx).toBeLessThan(x('approved').cx);
  });
  it('is deterministic and independent of object identity', () => {
    expect(layoutWorkflow(loadBlueprint('sox'))).toEqual(layoutWorkflow(structuredClone(loadBlueprint('sox'))));
  });

  const many: GovernanceModel = {
    ...loadBlueprint('clean'),
    statuses: [
      { id: 'a', name: 'Open', category: 'TODO', editable: true },
      { id: 'b', name: 'Selected for Development', category: 'TODO', editable: true },
      ...Array.from({ length: 9 }, (_, i) => ({ id: `m${i}`, name: `Very long intermediate status name ${i}`, category: 'INDETERMINATE' as const, editable: i % 2 === 0 })),
      { id: 'h1', name: 'Hold', category: 'INDETERMINATE', editable: false, transitionAllowedGroupsOverride: ['change-approvers', 'change-auditors'] },
      { id: 'h2', name: 'Quarantine', category: 'INDETERMINATE', editable: false },
      { id: 'orphan', name: 'Orphan', category: 'INDETERMINATE', editable: false },
      { id: 'd1', name: 'Done', category: 'DONE', editable: false },
      { id: 'd2', name: 'Rejected', category: 'DONE', editable: false },
    ],
    transitions: [
      t('create', [], 'a', { type: 'initial' }),
      t('sel', ['a'], 'b'), t('m0', ['b'], 'm0'), t('m1', ['b'], 'm1'), t('m2', ['b'], 'm2'),
      t('m3', ['m0', 'm1'], 'm3'), t('m4', ['m3'], 'm4'), t('m5', ['m3'], 'm5'), t('m6', ['m4'], 'm6'), t('m7', ['m5'], 'm7'), t('m8', ['m6', 'm7'], 'm8'),
      t('also', ['b'], 'm0'), t('loop', ['m3'], 'm3'),
      t('hold1', ['m3', 'm4'], 'h1', { transitionClass: 'hold' }), t('hold2', ['m4'], 'h2', { transitionClass: 'hold' }), t('un1', ['h1'], 'm3', { transitionClass: 'unhold' }),
      t('done', ['m8'], 'd1'), t('skip', ['a'], 'd1'), t('back', ['m8'], 'a', { transitionClass: 'reopen' }),
      t('cancel', [], 'd2', { type: 'global' }), t('void', [], 'd2', { type: 'global' }),
    ],
    confluenceLinks: Array.from({ length: 5 }, (_, i) => ({ pageId: `${i}`, title: `Page ${i}`, attachedToConfidentialFlow: i !== 1, allowedGroups: [], anonymousAccess: false })),
  };
  const cases: Array<[string, GovernanceModel]> = [...BLUEPRINT_IDS.map((id): [string, GovernanceModel] => [id, loadBlueprint(id)]), ['a tangled live workflow', many]];

  it.each(cases)('%s: draws every status once, without overlaps, inside the frame', (_n, model) => {
    const g = layoutWorkflow(model);
    expect(g.nodes.map((n) => n.id).sort()).toEqual(model.statuses.map((s) => s.id).sort());
    const boxes = [...g.nodes, ...g.pages].map((n) => ({ x: n.cx - n.w / 2, y: n.cy - n.h / 2, w: n.w, h: n.h }));
    boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => expect(overlaps(a, b), JSON.stringify([a, b])).toBe(false)));
    for (const b of boxes) {
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.y).toBeGreaterThanOrEqual(0);
      expect(b.x + b.w).toBeLessThanOrEqual(g.width);
      expect(b.y + b.h).toBeLessThanOrEqual(g.height);
    }
  });
  it.each(cases)('%s: draws one edge per transition and source status', (_n, model) => {
    const g = layoutWorkflow(model);
    const expected = model.transitions.flatMap((x) => (x.type === 'directed' ? x.fromStatusIds.map((f) => `${x.id}|${f}`) : [`${x.id}|`]));
    expect(g.edges.map((e) => e.key).sort()).toEqual(expected.sort());
  });
  it.each(cases)('%s: attaches every edge to the boundary of its nodes and keeps it finite', (_n, model) => {
    const g = layoutWorkflow(model);
    const onBorder = (p: { x: number; y: number }, id: string) => {
      const n = g.nodes.find((x) => x.id === id)!;
      const dx = Math.abs(Math.abs(p.x - n.cx) - n.w / 2);
      const dy = Math.abs(Math.abs(p.y - n.cy) - n.h / 2);
      return Math.min(dx, dy) < 0.01 && Math.abs(p.x - n.cx) <= n.w / 2 + 0.01 && Math.abs(p.y - n.cy) <= n.h / 2 + 0.01;
    };
    for (const e of g.edges) {
      expect(e.points.flatMap((p) => [p.x, p.y]).every(Number.isFinite), e.key).toBe(true);
      expect(onBorder(e.points[3], e.to), `${e.key} end`).toBe(true);
      if (e.from) expect(onBorder(e.points[0], e.from), `${e.key} start`).toBe(true);
    }
  });
  it.each(cases.slice(0, 4))('%s: no label covers another label or a status', (_n, model) => {
    const g = layoutWorkflow(model);
    const labels = g.edges.flatMap((e) => (e.label ? [{ key: e.key, ...e.label.box }] : []));
    expect(labels.length).toBeGreaterThan(0);
    const nodes = g.nodes.map((n) => ({ x: n.cx - n.w / 2, y: n.cy - n.h / 2, w: n.w, h: n.h }));
    labels.forEach((a, i) => {
      labels.slice(i + 1).forEach((b) => expect(overlaps(a, b, 1), `${a.key} / ${b.key}`).toBe(false));
      nodes.forEach((b) => expect(overlaps(a, b, 1), a.key).toBe(false));
      expect(a.x).toBeGreaterThanOrEqual(0);
      expect(a.y).toBeGreaterThanOrEqual(0);
      expect(a.x + a.w).toBeLessThanOrEqual(g.width);
      expect(a.y + a.h).toBeLessThanOrEqual(g.height);
    });
  });
  it.each(cases.slice(0, 4))('%s: labels every transition exactly once per target', (_n, model) => {
    const g = layoutWorkflow(model);
    for (const x of model.transitions) expect(g.edges.filter((e) => e.transitionId === x.id && e.label).length, x.id).toBe(1);
  });
  it('shows only pages attached to a confidential flow, and always the one asked for', () => {
    const shown = layoutWorkflow(many, { focusPageId: '4' });
    expect(shown.pages.map((p) => p.id)).toContain('4');
    expect(shown.pages.map((p) => p.id)).not.toContain('1');
    expect(shown.pages.length).toBeLessThanOrEqual(3);
    expect(shown.hiddenPages).toBe(4 - shown.pages.length);
  });
  it('shows blueprint page titles in full, inside their cards', () => {
    for (const id of BLUEPRINT_IDS) {
      const model = loadBlueprint(id);
      const g = layoutWorkflow(model);
      for (const p of g.pages) {
        expect(p.lines.join(' ')).toBe(model.confluenceLinks.find((l) => l.pageId === p.id)!.title);
        // 13px semibold averages under 7.4px per character.
        expect(Math.max(...p.lines.map((l) => l.length)) * 7.4).toBeLessThanOrEqual(p.w - 16);
        expect(p.h).toBeGreaterThanOrEqual(26 + p.lines.length * 17);
      }
    }
  });
  it('survives a workflow without an initial transition', () => {
    expect(layoutWorkflow({ ...many, transitions: many.transitions.filter((x) => x.type !== 'initial') }).nodes).toHaveLength(many.statuses.length);
    expect(layoutWorkflow({ ...many, transitions: [] }).nodes).toHaveLength(many.statuses.length);
  });
  it('evaluates a Bezier curve at its ends and middle', () => {
    const p = [{ x: 0, y: 0 }, { x: 0, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 0 }] as const;
    expect(bezierPoint([...p], 0)).toEqual({ x: 0, y: 0 });
    expect(bezierPoint([...p], 1)).toEqual({ x: 10, y: 0 });
    expect(bezierPoint([...p], 0.5)).toEqual({ x: 5, y: 7.5 });
  });
  it('wraps labels on words, splitting only a word that cannot fit', () => {
    expect(wrapLabel('Submit for SOX Approval', 13)).toEqual(['Submit for', 'SOX Approval']);
    expect(wrapLabel('Create', 13)).toEqual(['Create']);
    expect(wrapLabel('Supercalifragilistic', 10).every((l) => l.length <= 10)).toBe(true);
    expect(wrapLabel('a b c d e f g h i j k l m n o p', 3, 2)).toHaveLength(2);
    expect(wrapLabel('a b c d e f g h i j k l m n o p', 3, 2)[1]).toMatch(/\.\.\.$/);
  });
});

describe('masterVerdict', () => {
  const gap = (blocksProof: boolean) => ({ code: 'X', message: 'm', blocksProof });
  it('reports counterexamples, and how many are conditional', () => {
    expect(masterVerdict(loadBlueprint('sox'), verified.sox)).toMatchObject({ tone: 'violated', headline: '6 problems found', conditional: 0 });
    const one = { ...verified.sox, violations: [{ ...verified.sox.violations[0], conditional: true }] };
    expect(masterVerdict(loadBlueprint('sox'), one)).toMatchObject({ tone: 'violated', headline: '1 possible problem', conditional: 1 });
  });
  it('reports a proof only when there is a certificate', () => {
    expect(masterVerdict(loadBlueprint('clean'), verified.clean)).toMatchObject({ tone: 'proven', headline: 'No problems found in 5 checks', soundness: 'exact', digest: verified.clean.certificate!.digest });
  });
  it('withholds a proof for blocking gaps and for an unfinished search', () => {
    const noCert = { ...verified.clean, certificate: null };
    expect(masterVerdict({ ...loadBlueprint('clean'), inputGaps: [gap(true)] }, noCert)).toMatchObject({ tone: 'withheld', headline: 'Not certified: parts of the settings could not be read' });
    expect(masterVerdict(loadBlueprint('clean'), { ...noCert, complete: false })).toMatchObject({ tone: 'withheld', headline: 'Not certified: the search did not finish' });
    expect(masterVerdict(loadBlueprint('clean'), noCert).tone).toBe('withheld');
  });
});

describe('issue panel badges', () => {
  it('names each proof status', () => {
    const base = { digest: null, soundness: null, violationCount: 0, invariants: [], emptyChecks: [], assumedChecks: [], scannedAt: null, mode: 'enforce-closed' as const };
    expect(panelProof({ ...base, status: 'PROVEN', digest: 'ab'.repeat(32), soundness: 'exact' })).toMatchObject({ tone: 'proven', label: 'No problems found' });
    expect(panelProof({ ...base, status: 'VIOLATIONS', violationCount: 2 })).toMatchObject({ tone: 'violated', label: '2 problems' });
    expect(panelProof({ ...base, status: 'VIOLATIONS', violationCount: 1 }).label).toBe('1 problem');
    expect(panelProof({ ...base, status: 'NO_LIVE_MODEL' })).toMatchObject({ tone: 'neutral', label: 'Not scanned yet' });
    expect(panelProof({ ...base, status: 'INCOMPLETE' }).tone).toBe('withheld');
  });
  it('names each segregation of duties outcome', () => {
    const sod = (canCurrentUserApprove: boolean | null, reason: string) => sodBadge({ canCurrentUserApprove, reason, priorSubmitters: [] });
    expect(sod(true, 'You may')).toMatchObject({ tone: 'proven', label: 'Eligible to approve' });
    expect(sod(false, 'INV-SOD-01 (runtime changelog): you created X-1')).toMatchObject({ tone: 'violated', label: 'Blocked: prior submitter or creator' });
    expect(sod(false, 'Invariant Compliance Gate: INV-SOD-01 (runtime changelog): on X-1 you performed')).toMatchObject({ label: 'Blocked: prior submitter or creator' });
    expect(sod(false, 'The verified configuration does not let you execute "Approve".')).toMatchObject({ tone: 'violated', label: 'Blocked: not permitted' });
    expect(sod(null, 'No approval is pending in the current status.')).toMatchObject({ tone: 'neutral', label: 'No approval pending' });
    expect(sod(null, 'The issue history could not be read: x')).toMatchObject({ tone: 'withheld', label: 'Not assessed' });
  });
  it('never colours an unverified page as safe', () => {
    expect(['EXPOSED', 'POSSIBLY_EXPOSED', 'RESTRICTED_TO_CLEARED', 'UNVERIFIED'].map((s) => pagePill(s as any).tone)).toEqual(['violated', 'withheld', 'proven', 'withheld']);
  });
});

describe('exitGates', () => {
  it('shows that each lock opens for somebody and no user opens all three', () => {
    const g = exitGates(loadBlueprint('sox'), 'hold', 'FINX')!;
    expect(g.exits.map((e) => e.name)).toEqual(['Lift Hold']);
    const who = (k: 'override' | 'guard' | 'permission') => g.users.filter((u) => u[k]).map((u) => u.displayName);
    expect(who('override')).toEqual(['Priya Raman']);
    expect(who('guard')).toEqual(['Helen Marsh', 'Omar Haddad']);
    expect(who('permission')).toHaveLength(11);
    expect(g.users.filter((u) => u.all)).toEqual([]);
    expect(g.empty).toBe(true);
  });
  it('finds the users who can leave once the defect is repaired', () => {
    const patched = synthesizeRepair(loadBlueprint('sox')).patchedModel!;
    expect(exitGates(patched, 'hold', 'FINX')!.users.filter((u) => u.all).map((u) => u.displayName)).toEqual(['Helen Marsh', 'Omar Haddad']);
  });
  it('does not combine gates that different exits open', () => {
    const m = loadBlueprint('sox');
    m.transitions.push({ ...m.transitions.find((x) => x.id === 'lift-hold')!, id: 'other', name: 'Other', conditions: { kind: 'rule', ruleKey: 'system:user-in-group', parameters: { groupName: 'release-managers' } } });
    const g = exitGates(m, 'hold', 'FINX')!;
    expect(g.exits).toHaveLength(2);
    expect(g.users.filter((u) => u.guard)).toHaveLength(4);
    expect(g.empty).toBe(true);
  });
  it('is null for a status without exits', () => {
    const m = loadBlueprint('sox');
    m.transitions = m.transitions.filter((x) => x.id !== 'lift-hold');
    expect(exitGates(m, 'hold', 'FINX')).toBeNull();
  });
});

describe('whyMissed', () => {
  const text = (id: BlueprintId, v: Violation) => {
    const w = whyMissed(v, loadBlueprint(id));
    return `${w.headline} ${w.body}`;
  };
  it('explains a deadlock with the real counts', () => {
    const s = text('sox', violation('sox', 'INV-DLK-03'));
    expect(s).toContain('The diagram shows a way out, but nobody can use it');
    expect(s).toContain('a check that only counts arrows passes it (out-degree 1)');
    expect(s).toContain('Status Override, Transition Guard and Permission Scheme');
    expect(s).toContain('no one person can open them together: 0 of 12 users can leave');
  });
  it('does not claim an empty intersection or a passing lint when that is not the cause', () => {
    const v = violation('sox', 'INV-DLK-03');
    expect(text('sox', { ...v, outDegree: 0, missedBySyntacticLinter: false })).not.toMatch(/counts arrows|users can leave/);
    const m = loadBlueprint('sox');
    m.statuses.find((s) => s.id === 'hold')!.transitionAllowedGroupsOverride = undefined;
    const w = whyMissed(v, m);
    expect(`${w.headline} ${w.body}`).not.toContain('Status Override');
  });
  it('names the field write for a composed attack, and group overlap for a direct one', () => {
    expect(text('sox', violation('sox', 'INV-SOD-01'))).toMatch(/Step 2/);
    expect(text('fda', violation('fda', 'INV-SOD-01'))).not.toMatch(/Step 2 writes/);
    expect(text('fda', violation('fda', 'INV-SOD-01'))).toMatch(/lab-analysts/);
  });
  it('has something to say about every blueprint violation', () => {
    for (const id of BLUEPRINT_IDS) for (const v of verified[id].violations) expect(text(id, v).length, v.key).toBeGreaterThan(60);
  });
});

describe('pathMatrix', () => {
  it.each(['sox', 'hipaa', 'fda'] as const)('%s: agrees with the repair engine about every broken path', (id) => {
    const model = loadBlueprint(id);
    const repair = synthesizeRepair(model);
    const m = pathMatrix(model, repair);
    for (const s of ['naive', 'greedy', 'optimal'] as const) {
      const cells = m.rows.flatMap((r) => r.cells.map((c) => c[s]));
      expect(cells.filter((c) => c === 'broken').length, s).toBe(repair.comparison[s].brokenPaths);
      expect(m.summary[s]!.broken).toBe(repair.comparison[s].brokenPaths);
      expect(m.summary[s]!.preserved + m.summary[s]!.broken).toBe(cells.filter((c) => c !== 'absent').length);
    }
    expect(m.projects).toEqual(model.projects.map((p) => p.projectKey));
    expect(m.rows).toHaveLength(new Set(model.projects.flatMap((p) => p.requiredAuthorizedPaths.map((r) => `${r.archetypeGroup}|${r.fromStatusId}|${r.toStatusId}`))).size);
  });
  it('marks a path a project does not require, and one nobody could walk to begin with', () => {
    const model = loadBlueprint('sox');
    model.projects[1].requiredAuthorizedPaths = model.projects[1].requiredAuthorizedPaths.slice(1);
    model.projects[2].requiredAuthorizedPaths.push({ archetypeGroup: 'internal-audit', fromStatusId: 'review', toStatusId: 'approved', weight: 1 });
    const m = pathMatrix(model, synthesizeRepair(model));
    expect(m.rows[0].cells[1].optimal).toBe('absent');
    expect(m.rows.find((r) => r.group === 'internal-audit')!.cells[2].optimal).toBe('unavailable');
  });
  it('omits a baseline that was not computed', () => {
    const model = loadBlueprint('sox');
    const repair = synthesizeRepair(model);
    const m = pathMatrix(model, { ...repair, comparison: { ...repair.comparison, baselinesSkipped: true } });
    expect(m.summary.naive).toBeNull();
    expect(m.summary.greedy).toBeNull();
    expect(m.summary.optimal).not.toBeNull();
  });
});

describe('certificate', () => {
  it('documents every checked invariant', () => {
    expect(INVARIANTS.map((i) => i.id)).toEqual(CHECKED_INVARIANTS);
    for (const i of INVARIANTS) expect(i.formulas.length).toBeGreaterThan(0);
  });
  it('carries the digest verbatim and says when the model is a simulation', () => {
    const doc = (simulated: boolean) => certificateDocument(loadBlueprint('clean'), verified.clean, { source: 'clean', simulated, appliedLive: false }, '2026-01-01T00:00:00Z');
    expect(doc(false)).toMatchObject({ certificate: verified.clean.certificate, scope: 'blueprint', model: { id: 'blueprint-clean', projects: ['CLN1', 'CLN2', 'CLN3'] } });
    expect(doc(true)!.scope).toBe('simulated-repair');
    expect(JSON.parse(JSON.stringify(doc(false)))).toEqual(doc(false));
  });
  it('lists the opaque rules a limited proof does not cover', () => {
    const r = { ...verified.clean, warnings: [{ code: 'INPUT_GAP' as const, message: 'not read' }] };
    expect(certificateDocument(loadBlueprint('clean'), r, { source: 'live', simulated: false, appliedLive: false }, 'x')!.warnings).toEqual([{ code: 'INPUT_GAP', message: 'not read' }]);
  });
  it('is null without a certificate', () => {
    expect(certificateDocument(loadBlueprint('sox'), verified.sox, { source: 'sox', simulated: false, appliedLive: false }, 'x')).toBeNull();
  });
});

describe('format', () => {
  it('splits scan inputs, dropping blanks and duplicates', () => {
    expect(parseList(' finx, GLED;;payr\nFINX ', 'upper')).toEqual(['FINX', 'GLED', 'PAYR']);
    expect(parseList('  ')).toBeUndefined();
    expect(parseList('12, 34 12')).toEqual(['12', '34']);
  });
  it('shortens a digest without hiding that it is shortened', () => {
    expect(shortDigest('0123456789abcdef'.repeat(4))).toBe('01234567...89abcdef');
  });
});

describe('applyFailure', () => {
  it('says Jira is unchanged only when the backend said so', () => {
    expect(applyFailure(true, { appliedLive: false }, 'Drift.')).toBe('Jira was not changed. Drift.');
    for (const response of [null, {}, { appliedLive: true }]) expect(applyFailure(true, response, 'Timed out.')).toMatch(/may or may not have reached Jira.*Scan again.*Timed out\./);
  });
  it('adds nothing to a failed simulation, which never touches Jira', () => {
    expect(applyFailure(false, null, 'Timed out.')).toBe('Timed out.');
  });
});

describe('backend contract', () => {
  const memory = () => {
    const kv = new Map<string, unknown>();
    return { get: async (k: string) => structuredClone(kv.get(k)) as any, set: async (k: string, v: unknown) => void kv.set(k, structuredClone(v)), delete: async (k: string) => void kv.delete(k) };
  };
  it('what the resolvers return drives every helper, end to end', async () => {
    const h = createUiHandlers({ store: memory(), api: () => ({ requestJira: async () => { throw new Error('offline'); }, requestConfluence: async () => { throw new Error('offline'); } }) as any });
    // Forge serialises results to JSON, so nothing may depend on more than that.
    const call = async (key: keyof typeof h, payload = {}) => JSON.parse(JSON.stringify(await h[key]({ payload, accountId: 'u', context: {} })));
    const boot = await call('getBootstrapState');
    expect(boot).toMatchObject({ ok: true, origin: { source: 'sox', simulated: false } });
    expect(masterVerdict(boot.model, boot.verification).tone).toBe('violated');
    expect(layoutWorkflow(boot.model).nodes).toHaveLength(6);
    for (const v of boot.verification.violations) {
      expect(replayPath(v, boot.model)).toHaveLength(v.witness.length);
      expect(whyMissed(v, boot.model).body).not.toBe('');
    }
    const { repair, preview } = await call('runMilpRepair');
    expect(pathMatrix(boot.model, repair).summary.optimal!.broken).toBe(0);
    expect(preview.operations.map((o: any) => o.channel).sort()).toEqual(['confluence', 'workflow', 'workflow', 'workflow']);
    const applied = await call('applyMilpRepair', { applyLive: false });
    expect(masterVerdict(applied.model, applied.verification)).toMatchObject({ tone: 'proven', soundness: 'exact' });
    expect(layoutWorkflow(applied.model).nodes.map((n) => n.id)).toEqual(layoutWorkflow(boot.model).nodes.map((n) => n.id));
    const reset = await call('selectModelSource', { source: 'sox' });
    expect(reset.verification.violations).toHaveLength(6);
  });
});

describe('theme', () => {
  const css = readFileSync(path.resolve(import.meta.dirname, '..', 'ui', 'shared', 'base.css'), 'utf8');
  const block = (selector: string) => {
    const at = css.indexOf(`${selector} {`);
    expect(at, selector).toBeGreaterThanOrEqual(0);
    const body = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at));
    // Host tokens win at run time; their fallbacks are what can be checked here.
    return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(?:var\(--ds-[\w-]+,\s*)?(#[0-9a-f]{6})\)?;/g)].map((m) => [m[1], m[2]]));
  };
  const light = block(':root');
  const dark = { ...light, ...block("html[data-color-mode='dark']") };
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  const text: Array<[string, string]> = [
    ...['canvas', 'card', 'sunken', 'track'].flatMap((s): Array<[string, string]> => [['ink', s], ['ink-2', s]]),
    ...['emerald', 'crimson', 'cobalt', 'amber'].flatMap((c): Array<[string, string]> => [[`${c}-ink`, `${c}-bg`], ['ink', `${c}-bg`], ['ink-2', `${c}-bg`], [`${c}-ink`, 'card'], [`${c}-ink`, 'tint-chip']]),
    ['on-bold', 'cobalt'], ['on-bold', 'cobalt-ink'], ['on-bold', 'crimson'], ['ink', 'tint-chip'], ['ink-3', 'card'], ['ink-3', 'sunken'], ['cobalt-ink', 'canvas'], ['cobalt-ink', 'card'],
  ];
  const graphic: Array<[string, string]> = ['edge', 'cobalt', 'crimson', 'amber-line', 'violet', 'teal', 'emerald'].map((c): [string, string] => [c, 'card']).concat([['crimson', 'crimson-bg'], ['cobalt', 'crimson-bg']]);
  const themes: Array<[string, Record<string, string>]> = [['light', light], ['dark', dark]];
  it.each(themes)('%s: text meets WCAG AA and graphics meet 3:1', (_n, t) => {
    for (const [fg, bg] of text) expect(contrast(t[fg], t[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    for (const [fg, bg] of graphic) expect(contrast(t[fg], t[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(3);
  });
  it('overrides every colour token in dark mode', () => {
    expect(Object.keys(block("html[data-color-mode='dark']")).sort()).toEqual(Object.keys(light).sort());
  });
  it('follows the system only when the host says auto', () => {
    const auto = css.slice(css.indexOf('@media (prefers-color-scheme: dark)'));
    expect(auto).toMatch(/html\[data-color-mode='auto'\]/);
    const inAuto = block("html[data-color-mode='auto']");
    expect(inAuto).toEqual(block("html[data-color-mode='dark']"));
  });
  it('keeps every other colour in the token block, so that nothing stays light', () => {
    for (const file of ['shared/base.css', 'admin/admin.css', 'panel/panel.css']) {
      const sheet = readFileSync(path.resolve(import.meta.dirname, '..', 'ui', file), 'utf8');
      const rules = sheet.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[\w-]+:[^;]*;/g, '');
      expect([...rules.matchAll(/#[0-9a-f]{3,8}\b|\brgba?\(|\b(?:white|black)\b(?!-)/gi)].map((m) => m[0]), file).toEqual([]);
    }
  });
  it('asks the host for its theme in both entry points', () => {
    for (const app of ['admin', 'panel']) expect(readFileSync(path.resolve(import.meta.dirname, '..', 'ui', app, 'main.tsx'), 'utf8')).toMatch(/followHostTheme\(\)/);
  });
});

describe('plain characters', () => {
  const repo = path.resolve(import.meta.dirname, '..');
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  /** Comments never reach a screen. */
  const shown = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  /** Anything outside printable ASCII, including characters written as escapes or HTML entities. */
  const odd = (text: string) => [...shown(text).matchAll(/[^\x09\x0a\x0d\x20-\x7e]|\\u[0-9a-fA-F{]|&(?:#\d+|#x[0-9a-f]+|mdash|ndash|hellip|rarr|sect|[lr][sd]quo);/g)].map((m) => m[0]);

  it('would notice the characters it exists to keep out', () => {
    for (const sample of ['a \u2014 b', 'x \u2192 y', '\u2200u', '\u00a7 11', 'wait\u2026', '\u201cself\u201d']) expect(odd(sample), sample).not.toEqual([]);
    expect(odd("const a = '\\u2014'; <p>&mdash;</p>")).toHaveLength(2);
    expect(odd('plain text -> (a) 1/2 ...')).toEqual([]);
  });
  it('are the only ones in anything the app can show', () => {
    const files = [...walk(path.join(repo, 'src')), ...walk(path.join(repo, 'ui')), path.join(repo, 'manifest.yml')];
    expect(files.length).toBeGreaterThan(45);
    expect(files.flatMap((f) => odd(readFileSync(f, 'utf8')).map((c) => `${path.relative(repo, f)}: ${c}`))).toEqual([]);
  });
});

describe('UI bundle hygiene', () => {
  const root = path.resolve(import.meta.dirname, '..', 'ui');
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const sources = files(root).map((f) => ({ file: path.relative(root, f), text: readFileSync(f, 'utf8') }));
  it('contains no external address, inline script or inline stylesheet', () => {
    expect(sources.length).toBeGreaterThan(8);
    for (const { file, text } of sources) {
      const external = [...text.matchAll(/(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}/gi)].map((m) => m[0]).filter((u) => !u.includes('www.w3.org'));
      expect(external, file).toEqual([]);
      if (file.endsWith('.html')) expect(text).not.toMatch(/<style|style=|<script(?![^>]*src=)/);
      if (file.endsWith('.css')) expect(text).not.toMatch(/@import|url\(/);
    }
  });
  it('never bundles backend-only code', () => {
    // A value import of these would pull Node or Forge server modules into the browser.
    const banned = /^import (?!type)[^;]*from '[^']*src\/(adapters|resolvers|services|blueprints|engine\/(modelChecker|cegarRepair|milpSolver))/m;
    expect(sources.filter((s) => banned.test(s.text)).map((s) => s.file)).toEqual([]);
  });
  it('does not size anything by the viewport height, which loops inside an auto-resized iframe', () => {
    expect(sources.filter((s) => s.file.endsWith('.css') && /\d[dsl]?vh\b/.test(s.text)).map((s) => s.file)).toEqual([]);
  });
});
