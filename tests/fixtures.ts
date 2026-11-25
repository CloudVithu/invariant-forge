import type {
  ConditionNode,
  GovernanceModel,
  PermissionHolderSpec,
  PostFunctionAction,
  PrincipalUser,
  WorkflowStatusSpec,
  WorkflowTransitionSpec,
} from '../src/types/governance';

export const inGroup = (groupName: string): ConditionNode => ({
  kind: 'rule',
  ruleKey: 'system:user-in-group',
  parameters: { groupName },
});
export const inRole = (roleKey: string): ConditionNode => ({
  kind: 'rule',
  ruleKey: 'system:user-in-project-role',
  parameters: { roleKey },
});
export const isAssignee: ConditionNode = { kind: 'rule', ruleKey: 'system:user-is-assignee', parameters: {} };
export const isApproverField: ConditionNode = { kind: 'rule', ruleKey: 'system:user-custom-field', parameters: {} };
export const opaque: ConditionNode = { kind: 'rule', ruleKey: 'opaque:custom', parameters: { name: 'groovy' } };
export const any = (...children: ConditionNode[]): ConditionNode => ({ kind: 'group', operation: 'ANY', children });
export const all = (...children: ConditionNode[]): ConditionNode => ({ kind: 'group', operation: 'ALL', children });
export const group = (parameter: string): PermissionHolderSpec => ({ type: 'group', parameter });

export function user(accountId: string, groups: string[], extra: Partial<PrincipalUser> = {}): PrincipalUser {
  return { accountId, displayName: accountId, groups, projectRoles: {}, clearedForPhiAndFinancials: true, ...extra };
}

export function status(
  id: string,
  category: WorkflowStatusSpec['category'],
  extra: Partial<WorkflowStatusSpec> = {},
): WorkflowStatusSpec {
  return { id, name: id, category, editable: false, ...extra };
}

export function transition(
  id: string,
  from: string | string[] | 'INITIAL' | 'GLOBAL',
  to: string,
  transitionClass: WorkflowTransitionSpec['transitionClass'],
  conditions?: ConditionNode,
  postFunctions: PostFunctionAction[] = [],
  extra: Partial<WorkflowTransitionSpec> = {},
): WorkflowTransitionSpec {
  const type = from === 'INITIAL' ? 'initial' : from === 'GLOBAL' ? 'global' : 'directed';
  return {
    id,
    name: id,
    type,
    fromStatusIds: type === 'directed' ? [from].flat() : [],
    toStatusId: to,
    transitionClass,
    conditions,
    postFunctions,
    ...extra,
  };
}

/** Separated-duty change workflow with no violation of any invariant. */
export function cleanModel(): GovernanceModel {
  return {
    modelId: 'clean',
    title: 'Clean change workflow',
    framework: 'CUSTOM_LIVE',
    users: [
      user('dev-1', ['devs']),
      user('dev-2', ['devs']),
      user('con-1', ['devs', 'contractors'], { isExternalContractor: true, clearedForPhiAndFinancials: false }),
      user('app-1', ['approvers']),
      user('app-2', ['approvers']),
      user('rel-1', ['release']),
    ],
    permissionGrants: {
      BROWSE_PROJECTS: [{ type: 'anyone' }],
      EDIT_ISSUES: [group('devs')],
      TRANSITION_ISSUES: [group('devs'), group('approvers'), group('release')],
      ASSIGN_ISSUES: [group('devs')],
    },
    confidentialSecurityHolders: [],
    statuses: [
      status('todo', 'TODO', { editable: true }),
      status('review', 'INDETERMINATE', { editable: true }),
      status('approved', 'INDETERMINATE'),
      status('done', 'DONE'),
    ],
    transitions: [
      transition('create', 'INITIAL', 'todo', 'initiate', inGroup('devs')),
      transition('submit', 'todo', 'review', 'submit', inGroup('devs')),
      transition('approve', 'review', 'approved', 'approve', inGroup('approvers')),
      transition('reject', 'review', 'todo', 'standard', inGroup('approvers')),
      transition('deploy', 'approved', 'done', 'deploy', inGroup('release'), ['system:set-resolution']),
      transition('reopen', 'done', 'todo', 'reopen', inGroup('release'), ['system:clear-resolution']),
    ],
    projects: [
      {
        projectKey: 'CHG',
        projectName: 'Change',
        workflowId: 'wf',
        requiredAuthorizedPaths: [
          { archetypeGroup: 'devs', fromStatusId: 'todo', toStatusId: 'todo', weight: 4 },
          { archetypeGroup: 'devs', fromStatusId: 'todo', toStatusId: 'review', weight: 5 },
          { archetypeGroup: 'approvers', fromStatusId: 'review', toStatusId: 'approved', weight: 5 },
          { archetypeGroup: 'release', fromStatusId: 'approved', toStatusId: 'done', weight: 5 },
        ],
      },
    ],
    confluenceLinks: [],
  };
}

/** Clean model with a handful of edits applied. */
export function variant(edit: (m: GovernanceModel) => void): GovernanceModel {
  const m = cleanModel();
  edit(m);
  return m;
}

export const byId = <T extends { id: string }>(items: T[], id: string): T => {
  const found = items.find((x) => x.id === id);
  if (!found) throw new Error(`fixture has no ${id}`);
  return found;
};

export function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** 5,000 users over ten distinct (groups, flags) profiles, plus unreferenced groups as noise. */
export function largePopulation(size = 5000): PrincipalUser[] {
  const rnd = seededRandom(42);
  const profiles: Array<[string[], boolean, boolean]> = [
    [['devs'], false, true],
    [['devs', 'contractors'], true, false],
    [['approvers'], false, true],
    [['release'], false, true],
    [['contractors'], true, false],
    [[], false, true],
    [[], false, false],
    [['devs', 'release'], false, true],
    [['approvers', 'release'], false, true],
    [['devs'], false, false],
  ];
  return Array.from({ length: size }, (_, i) => {
    const [groups, contractor, cleared] = profiles[i < 10 ? i : Math.floor(rnd() * profiles.length)];
    return {
      accountId: `u-${i}`,
      displayName: `User ${i}`,
      groups: [...groups, `team-${i % 97}`, 'everyone'],
      projectRoles: { CHG: [`role-${i % 13}`] },
      isExternalContractor: contractor,
      clearedForPhiAndFinancials: cleared,
    };
  });
}

/** Random model small enough to enumerate with every user concrete. */
export function randomModel(seed: number): GovernanceModel {
  const rnd = seededRandom(seed * 7919 + 13);
  const pick = <T,>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
  const some = <T,>(xs: T[], p: number) => xs.filter(() => rnd() < p);
  const groups = ['g1', 'g2', 'g3'];

  const profiles = Array.from({ length: 2 }, () => ({
    groups: some(groups, 0.5),
    contractor: rnd() < 0.4,
    cleared: rnd() < 0.6,
    role: rnd() < 0.4,
  }));
  const users: PrincipalUser[] = Array.from({ length: 2 + Math.floor(rnd() * 3) }, (_, i) => {
    const p = pick(profiles);
    return user(`u${i}`, [...p.groups, `noise${i}`], {
      isExternalContractor: p.contractor,
      clearedForPhiAndFinancials: p.cleared,
      projectRoles: p.role ? { P: ['lead'] } : {},
    });
  });

  const holder = (): PermissionHolderSpec => {
    const r = rnd();
    if (r < 0.5) return group(pick(groups));
    if (r < 0.62) return { type: 'assignee' };
    if (r < 0.72) return { type: 'userCustomField' };
    if (r < 0.82) return { type: 'reporter' };
    if (r < 0.9) return { type: 'projectRole', parameter: 'lead' };
    return { type: 'user', parameter: pick(users).accountId };
  };
  const holders = (n: number) => Array.from({ length: 1 + Math.floor(rnd() * n) }, holder);
  const leaf = (): ConditionNode => {
    const r = rnd();
    if (r < 0.45) return inGroup(pick(groups));
    if (r < 0.62) return isAssignee;
    if (r < 0.78) return isApproverField;
    if (r < 0.86) return inRole('lead');
    if (r < 0.95) return { kind: 'rule', ruleKey: 'system:value-field-condition', parameters: { field: pick(['assignee', 'approver', 'resolution', 'security']), value: 'EMPTY', comparator: pick(['=', '!=']) } };
    return opaque;
  };
  const guard = (): ConditionNode | undefined => {
    const r = rnd();
    if (r < 0.25) return undefined;
    if (r < 0.6) return leaf();
    return (r < 0.8 ? any : all)(leaf(), leaf());
  };
  const posts = (): PostFunctionAction[] =>
    some<PostFunctionAction>(
      ['system:assign-to-current-user', 'system:clear-assignee', 'system:set-resolution', 'system:clear-resolution', 'system:clear-security-level', 'system:set-security-level'],
      0.15,
    );

  const names = ['a', 'b', 'c', 'd'];
  const classes = ['submit', 'approve', 'deploy', 'standard'] as const;
  const transitions = [transition('t-create', 'INITIAL', 'a', 'initiate', rnd() < 0.5 ? guard() : undefined, posts())];
  const count = 4 + Math.floor(rnd() * 3);
  for (let i = 0; i < count; i++) {
    const from = rnd() < 0.12 ? 'GLOBAL' : pick(names);
    transitions.push(transition(`t${i}`, from, pick(names), pick([...classes]), guard(), posts()));
  }
  return {
    modelId: `random-${seed}`,
    title: 'random',
    framework: 'CUSTOM_LIVE',
    users,
    permissionGrants: {
      BROWSE_PROJECTS: rnd() < 0.6 ? [{ type: 'anyone' }] : holders(3),
      EDIT_ISSUES: holders(2),
      TRANSITION_ISSUES: rnd() < 0.4 ? [{ type: 'anyone' }] : holders(3),
      ASSIGN_ISSUES: holders(2),
    },
    confidentialSecurityHolders: rnd() < 0.5 ? holders(3) : [],
    statuses: names.map((n, i) =>
      status(n, i === 3 ? 'DONE' : i === 0 ? 'TODO' : 'INDETERMINATE', {
        editable: rnd() < 0.5,
        transitionAllowedGroupsOverride: rnd() < 0.15 ? some(groups, 0.5) : undefined,
      }),
    ),
    transitions,
    projects: [{ projectKey: 'P', projectName: 'P', workflowId: 'w', requiredAuthorizedPaths: [] }],
    confluenceLinks: [],
  };
}
