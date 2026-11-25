import type { GovernanceModel, PostFunctionAction, TransitionClass, WorkflowTransitionSpec } from '../src/types/governance';
import { all, any, group, inGroup, inRole, isApproverField, isAssignee, opaque, status, transition, user } from './fixtures';

/** Deterministic pseudo-random numbers, so that a failure can be replayed from its seed. */
export function random(seed: number) {
  let n = (seed * 2654435761) >>> 0 || 1;
  const next = () => ((n = (Math.imul(n ^ (n >>> 15), 1 | n) + 0x6d2b79f5) >>> 0) / 2 ** 32);
  return { next, int: (max: number) => Math.floor(next() * max), pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] };
}

export interface TangleOptions {
  statuses?: number;
  transitions?: number;
  users?: number;
  projects?: number;
  /** Add statuses that can be entered but have no exit drawn at all. */
  hardDeadlocks?: number;
}

/**
 * A hostile live workflow: cycles everywhere, global self-loops, a component nothing leads to, grants to
 * anyone, groups without members, guards that can never hold, and every kind of rule.
 */
export function tangle(seed: number, o: TangleOptions = {}): GovernanceModel {
  const r = random(seed);
  const S = o.statuses ?? 25;
  const T = o.transitions ?? 80;
  const hard = o.hardDeadlocks ?? 0;
  const groups = ['dev', 'qa', 'ops', 'audit', 'vendor-x', 'empty-a', 'empty-b'];
  const staffed = groups.slice(0, 5);
  const statuses = Array.from({ length: S }, (_, i) =>
    status(`s${i}`, i === 0 ? 'TODO' : i % 8 === 7 ? 'DONE' : 'INDETERMINATE', {
      editable: r.next() < 0.5,
      ...(r.next() < 0.2 ? { transitionAllowedGroupsOverride: r.next() < 0.3 ? ['empty-a'] : [r.pick(groups)] } : {}),
    }),
  );
  // The last three form an island: they only lead to one another.
  const island = S - 3;
  const traps = new Set(Array.from({ length: hard }, (_, i) => `s${1 + i}`));
  for (const s of statuses) if (traps.has(s.id)) s.category = 'INDETERMINATE';
  const guard = () => {
    switch (r.int(9)) {
      case 0:
        return undefined;
      case 1:
        return any(inGroup(r.pick(groups)), isApproverField);
      case 2:
        return all(inGroup(r.pick(staffed)), isAssignee);
      case 3:
        return any(inGroup(r.pick(groups)), inRole('lead'));
      case 4:
        return inGroup('empty-b');
      case 5:
        return r.next() < 0.3 ? opaque : inGroup(r.pick(staffed));
      case 6:
        return any();
      default:
        return inGroup(r.pick(groups));
    }
  };
  const classes: TransitionClass[] = ['standard', 'triage', 'submit', 'approve', 'deploy', 'hold', 'unhold', 'reopen', 'edit_metadata'];
  const actions: PostFunctionAction[] = ['system:assign-to-current-user', 'system:clear-assignee', 'system:set-resolution', 'system:clear-resolution', 'system:clear-security-level', 'system:set-security-level'];
  const transitions: WorkflowTransitionSpec[] = [{ ...transition('create', 's0', 's0', 'initiate'), type: 'initial', fromStatusIds: [] }];
  while (transitions.length < T) {
    const i = transitions.length;
    const global = i <= 4;
    const inIsland = i > 4 && i <= 8;
    const from = inIsland ? island + (i % 3) : r.int(island);
    const to = inIsland ? island + ((i + 1) % 3) : i <= 4 + island ? (i - 8 + island) % island : r.int(island);
    if (!global && traps.has(`s${from}`)) {
      // A trap has no way out, not even a loop.
      transitions.push({ ...transition(`t${i}`, 's0', `s${[...traps][i % traps.size].slice(1)}`, 'standard'), fromStatusIds: ['s0'] });
      continue;
    }
    const t = transition(`t${i}`, `s${from}`, `s${to}`, r.pick(classes), guard());
    t.postFunctions = r.next() < 0.3 ? [r.pick(actions)] : [];
    if (global) {
      // With traps a global transition would be an exit, so it becomes a plain self-loop instead.
      if (hard) Object.assign(t, { fromStatusIds: ['s0'], toStatusId: 's0' });
      else Object.assign(t, { type: 'global', fromStatusIds: [], toStatusId: i % 2 ? `s${from}` : 's0' });
    }
    transitions.push(t);
  }
  return {
    modelId: `tangle-${seed}`,
    title: `Tangle ${seed}`,
    framework: 'SOX_404',
    users: Array.from({ length: o.users ?? 40 }, (_, i) =>
      user(`u${i}`, [staffed[i % 5], ...(r.next() < 0.25 ? [r.pick(staffed)] : [])].filter((g, j, l) => l.indexOf(g) === j), {
        isExternalContractor: i % 5 === 4,
        clearedForPhiAndFinancials: i % 5 !== 4,
        projectRoles: r.next() < 0.1 ? { P0: ['lead'] } : {},
      }),
    ),
    permissionGrants: {
      BROWSE_PROJECTS: [{ type: 'anyone' }],
      EDIT_ISSUES: [group('dev'), group('vendor-x'), group('empty-a')],
      TRANSITION_ISSUES: r.next() < 0.5 ? [{ type: 'anyone' }] : [...staffed.map(group), group('empty-b')],
      ASSIGN_ISSUES: [group('dev'), { type: 'assignee' }],
    },
    confidentialSecurityHolders: r.next() < 0.5 ? [] : [group('dev'), group('qa'), { type: 'assignee' }],
    statuses,
    transitions,
    projects: Array.from({ length: o.projects ?? 3 }, (_, i) => ({
      projectKey: `P${i}`,
      projectName: `Project ${i}`,
      workflowId: 'tangle',
      requiredAuthorizedPaths: Array.from({ length: 6 }, () => ({ archetypeGroup: r.pick(groups), fromStatusId: `s${r.int(S)}`, toStatusId: `s${r.int(S)}`, weight: 1 + r.int(9) })),
    })),
    confluenceLinks: [
      { pageId: 'p1', title: 'Open page', attachedToConfidentialFlow: true, allowedGroups: ['vendor-x'], anonymousAccess: true },
      { pageId: 'p2', title: 'Nobody', attachedToConfidentialFlow: true, allowedGroups: [], anonymousAccess: false },
      { pageId: 'p3', title: 'Empty group', attachedToConfidentialFlow: true, allowedGroups: ['empty-a'], anonymousAccess: false },
    ],
  };
}
