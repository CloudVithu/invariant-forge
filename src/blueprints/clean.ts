import type { GovernanceModel } from '../types/governance';
import { contractor, groups, inGroup, path, person } from './build';

/**
 * Reference design: three projects sharing one change-control workflow that satisfies all five
 * invariants. Authors, approvers and releasers are disjoint; contractors can read nothing secured and
 * execute nothing privileged; the emergency hold lets out exactly the people its exit guard names;
 * resolution follows the DONE category; and attached workpapers are limited to cleared groups.
 */
export function cleanBlueprint(): GovernanceModel {
  const requiredAuthorizedPaths = [
    path('change-authors', 'backlog', 'backlog', 6),
    path('change-authors', 'backlog', 'progress', 7),
    path('change-authors', 'progress', 'progress', 6),
    path('change-authors', 'progress', 'review', 8),
    path('change-approvers', 'review', 'approved', 9),
    path('change-approvers', 'review', 'hold', 4),
    path('change-approvers', 'hold', 'review', 4),
    path('change-releasers', 'approved', 'released', 9),
    path('change-releasers', 'released', 'progress', 3),
  ];
  const project = (projectKey: string, projectName: string) => ({
    projectKey,
    projectName,
    workflowId: 'clean-change-control',
    requiredAuthorizedPaths: requiredAuthorizedPaths.map((p) => ({ ...p })),
  });
  const staff = ['change-authors', 'change-approvers', 'change-releasers', 'change-auditors'];
  return {
    modelId: 'blueprint-clean',
    title: 'Reference Change Control (no planted mistakes)',
    framework: 'SOX_404',
    users: [
      person('cln-aut-1', 'Aiko Mori', ['change-authors']),
      person('cln-aut-2', 'Daniel Okafor', ['change-authors']),
      person('cln-aut-3', 'Freya Nilsen', ['change-authors']),
      person('cln-apr-1', 'Gustav Lind', ['change-approvers']),
      person('cln-apr-2', 'Rana Aziz', ['change-approvers']),
      person('cln-rel-1', 'Marta Kowal', ['change-releasers']),
      person('cln-rel-2', 'Iker Soto', ['change-releasers']),
      person('cln-aud-1', 'Noor Farah', ['change-auditors']),
      person('cln-ven-1', 'Sam Rivera', ['change-vendors'], contractor),
    ],
    permissionGrants: {
      BROWSE_PROJECTS: groups(...staff, 'change-vendors'),
      EDIT_ISSUES: groups('change-authors'),
      TRANSITION_ISSUES: groups('change-authors', 'change-approvers', 'change-releasers'),
      ASSIGN_ISSUES: groups('change-authors'),
    },
    confidentialSecurityHolders: groups(...staff),
    statuses: [
      { id: 'backlog', name: 'Backlog', category: 'TODO', editable: true },
      { id: 'progress', name: 'In Progress', category: 'INDETERMINATE', editable: true },
      { id: 'review', name: 'Awaiting Approval', category: 'INDETERMINATE', editable: false },
      { id: 'hold', name: 'Emergency Hold', category: 'INDETERMINATE', editable: false, transitionAllowedGroupsOverride: ['change-approvers'] },
      { id: 'approved', name: 'Approved', category: 'INDETERMINATE', editable: false },
      { id: 'released', name: 'Released', category: 'DONE', editable: false },
    ],
    transitions: [
      { id: 'create', name: 'Create', fromStatusIds: [], toStatusId: 'backlog', type: 'initial', transitionClass: 'initiate', conditions: inGroup('change-authors'), postFunctions: ['system:set-security-level'] },
      { id: 'start', name: 'Start Work', fromStatusIds: ['backlog'], toStatusId: 'progress', type: 'directed', transitionClass: 'triage', conditions: inGroup('change-authors'), postFunctions: ['system:assign-to-current-user'] },
      { id: 'submit', name: 'Submit for Approval', fromStatusIds: ['progress'], toStatusId: 'review', type: 'directed', transitionClass: 'submit', conditions: inGroup('change-authors'), postFunctions: [] },
      { id: 'approve', name: 'Approve Change', fromStatusIds: ['review'], toStatusId: 'approved', type: 'directed', transitionClass: 'approve', conditions: inGroup('change-approvers'), postFunctions: [] },
      { id: 'reject', name: 'Reject', fromStatusIds: ['review'], toStatusId: 'progress', type: 'directed', transitionClass: 'standard', conditions: inGroup('change-approvers'), postFunctions: [] },
      { id: 'place-hold', name: 'Place Emergency Hold', fromStatusIds: ['review', 'approved'], toStatusId: 'hold', type: 'directed', transitionClass: 'hold', conditions: inGroup('change-approvers'), postFunctions: [] },
      { id: 'lift-hold', name: 'Lift Hold', fromStatusIds: ['hold'], toStatusId: 'review', type: 'directed', transitionClass: 'unhold', conditions: inGroup('change-approvers'), postFunctions: [] },
      { id: 'release', name: 'Release to Production', fromStatusIds: ['approved'], toStatusId: 'released', type: 'directed', transitionClass: 'deploy', conditions: inGroup('change-releasers'), postFunctions: ['system:set-resolution'] },
      { id: 'reopen', name: 'Reopen', fromStatusIds: ['released'], toStatusId: 'progress', type: 'directed', transitionClass: 'reopen', conditions: inGroup('change-releasers'), postFunctions: ['system:clear-resolution'] },
    ],
    projects: [project('CLN1', 'Treasury Platform'), project('CLN2', 'Billing Platform'), project('CLN3', 'Reporting Platform')],
    confluenceLinks: [
      { pageId: 'cln-workpapers', title: 'Control Workpapers', attachedToConfidentialFlow: true, allowedGroups: ['change-approvers', 'change-auditors'], anonymousAccess: false },
    ],
  };
}
