import type { GovernanceModel } from '../types/governance';
import { anyOf, approverField, contractor, groups, inGroup, path, person } from './build';

/**
 * SOX 404 financial change control across three projects on one workflow. Planted defects:
 *  - Approve also accepts whoever is named in an approver picker, and developers can edit that picker;
 *  - the hold status only lets break-glass members out, while its exit only accepts finance approvers;
 *  - Reopen keeps the resolution;
 *  - revenue workpapers on Confluence are open to the vendor group.
 */
export function soxBlueprint(): GovernanceModel {
  const requiredAuthorizedPaths = [
    path('sox-developers', 'backlog', 'progress', 8),
    path('sox-developers', 'progress', 'progress', 8),
    path('sox-developers', 'progress', 'review', 9),
    path('vendor-engineers', 'progress', 'review', 4),
    path('finance-approvers', 'review', 'approved', 9),
    path('release-managers', 'approved', 'deployed', 9),
    path('release-managers', 'deployed', 'progress', 3),
  ];
  const project = (projectKey: string, projectName: string) => ({
    projectKey,
    projectName,
    workflowId: 'sox-change-control',
    requiredAuthorizedPaths: requiredAuthorizedPaths.map((p) => ({ ...p })),
  });
  return {
    modelId: 'blueprint-sox',
    title: 'SOX 404 Financial Change Control',
    framework: 'SOX_404',
    users: [
      person('sox-dev-1', 'Amara Osei', ['sox-developers']),
      person('sox-dev-2', 'Jonas Lindqvist', ['sox-developers']),
      person('sox-dev-3', 'Mei Tanaka', ['sox-developers']),
      person('sox-dev-4', 'Rafael Costa', ['sox-developers']),
      person('sox-ven-1', 'Dana Petrov', ['vendor-engineers'], contractor),
      person('sox-ven-2', 'Luis Ortega', ['vendor-engineers'], contractor),
      person('sox-fin-1', 'Helen Marsh', ['finance-approvers']),
      person('sox-fin-2', 'Omar Haddad', ['finance-approvers']),
      person('sox-rel-1', 'Ingrid Vos', ['release-managers']),
      person('sox-rel-2', 'Tomas Novak', ['release-managers']),
      person('sox-bg-1', 'Priya Raman', ['break-glass']),
      person('sox-aud-1', 'Colin Frey', ['internal-audit']),
    ],
    permissionGrants: {
      BROWSE_PROJECTS: groups('sox-developers', 'vendor-engineers', 'finance-approvers', 'release-managers', 'break-glass', 'internal-audit'),
      EDIT_ISSUES: groups('sox-developers', 'vendor-engineers'),
      TRANSITION_ISSUES: groups('sox-developers', 'vendor-engineers', 'finance-approvers', 'release-managers', 'break-glass'),
      ASSIGN_ISSUES: groups('sox-developers', 'finance-approvers'),
    },
    confidentialSecurityHolders: [],
    statuses: [
      { id: 'backlog', name: 'Backlog', category: 'TODO', editable: true },
      { id: 'progress', name: 'In Progress', category: 'INDETERMINATE', editable: true },
      { id: 'review', name: 'Awaiting SOX Approval', category: 'INDETERMINATE', editable: true },
      { id: 'hold', name: 'Emergency Hold', category: 'INDETERMINATE', editable: false, transitionAllowedGroupsOverride: ['break-glass'] },
      { id: 'approved', name: 'Approved for Release', category: 'INDETERMINATE', editable: false },
      { id: 'deployed', name: 'Deployed', category: 'DONE', editable: false },
    ],
    transitions: [
      { id: 'create', name: 'Create', fromStatusIds: [], toStatusId: 'backlog', type: 'initial', transitionClass: 'initiate', conditions: anyOf(inGroup('sox-developers'), inGroup('finance-approvers')), postFunctions: [] },
      { id: 'start', name: 'Start Work', fromStatusIds: ['backlog'], toStatusId: 'progress', type: 'directed', transitionClass: 'triage', conditions: anyOf(inGroup('sox-developers'), inGroup('vendor-engineers')), postFunctions: ['system:assign-to-current-user'] },
      { id: 'submit', name: 'Submit for SOX Approval', fromStatusIds: ['progress'], toStatusId: 'review', type: 'directed', transitionClass: 'submit', conditions: anyOf(inGroup('sox-developers'), inGroup('vendor-engineers')), postFunctions: [] },
      { id: 'approve', name: 'Approve Change', fromStatusIds: ['review'], toStatusId: 'approved', type: 'directed', transitionClass: 'approve', conditions: anyOf(inGroup('finance-approvers'), approverField()), postFunctions: [] },
      { id: 'reject', name: 'Reject', fromStatusIds: ['review'], toStatusId: 'progress', type: 'directed', transitionClass: 'standard', conditions: inGroup('finance-approvers'), postFunctions: [] },
      { id: 'place-hold', name: 'Place Emergency Hold', fromStatusIds: ['review', 'approved'], toStatusId: 'hold', type: 'directed', transitionClass: 'hold', conditions: inGroup('finance-approvers'), postFunctions: [] },
      { id: 'lift-hold', name: 'Lift Hold', fromStatusIds: ['hold'], toStatusId: 'review', type: 'directed', transitionClass: 'unhold', conditions: inGroup('finance-approvers'), postFunctions: [] },
      { id: 'deploy', name: 'Deploy to Production', fromStatusIds: ['approved'], toStatusId: 'deployed', type: 'directed', transitionClass: 'deploy', conditions: inGroup('release-managers'), postFunctions: ['system:set-resolution'] },
      { id: 'reopen', name: 'Reopen', fromStatusIds: ['deployed'], toStatusId: 'progress', type: 'directed', transitionClass: 'reopen', conditions: inGroup('release-managers'), postFunctions: [] },
    ],
    projects: [project('FINX', 'Financial Systems'), project('GLED', 'General Ledger'), project('PAYR', 'Payroll')],
    confluenceLinks: [
      { pageId: 'sox-workpapers', title: 'Revenue Recognition Workpapers', attachedToConfidentialFlow: true, allowedGroups: ['finance-approvers', 'internal-audit', 'vendor-engineers'], anonymousAccess: false },
      { pageId: 'sox-runbook', title: 'Release Runbook', attachedToConfidentialFlow: false, allowedGroups: ['vendor-engineers'], anonymousAccess: false },
    ],
  };
}
