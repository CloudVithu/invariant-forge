import type { GovernanceModel } from '../types/governance';
import { contractor, groups, inGroup, path, person } from './build';

/**
 * HIPAA disclosure requests with an issue security level. Planted defects:
 *  - the security level admits the current assignee, and coordinators can assign billing vendors;
 *  - Escalate to IT clears the security level;
 *  - the privacy hold only lets the (differently staffed) privacy board out;
 *  - a linked treatment-plan page allows anonymous access.
 */
export function hipaaBlueprint(): GovernanceModel {
  const requiredAuthorizedPaths = [
    path('care-coordinators', 'intake', 'intake', 7),
    path('care-coordinators', 'intake', 'clinical', 8),
    path('clinicians', 'clinical', 'clinical', 8),
    path('clinicians', 'clinical', 'privacy', 9),
    path('privacy-officers', 'privacy', 'authorized', 10),
    path('care-coordinators', 'authorized', 'closed', 6),
    path('it-support', 'intake', 'clinical', 2),
  ];
  return {
    modelId: 'blueprint-hipaa',
    title: 'HIPAA PHI Disclosure Workflow',
    framework: 'HIPAA_PHI',
    users: [
      person('hip-cli-1', 'Nadia Rahman', ['clinicians']),
      person('hip-cli-2', 'Peter Vogel', ['clinicians']),
      person('hip-cli-3', 'Sofia Marin', ['clinicians']),
      person('hip-coo-1', 'Grace Kimani', ['care-coordinators']),
      person('hip-coo-2', 'Ben Whitlock', ['care-coordinators']),
      person('hip-pri-1', 'Yusuf Demir', ['privacy-officers']),
      person('hip-pri-2', 'Clara Jensen', ['privacy-officers']),
      person('hip-brd-1', 'Alan Brandt', ['privacy-board']),
      person('hip-its-1', 'Tara Singh', ['it-support']),
      person('hip-bil-1', 'Viktor Hale', ['billing-vendors'], contractor),
      person('hip-bil-2', 'Elena Duarte', ['billing-vendors'], contractor),
    ],
    permissionGrants: {
      BROWSE_PROJECTS: groups('clinicians', 'care-coordinators', 'privacy-officers', 'privacy-board', 'it-support', 'billing-vendors'),
      EDIT_ISSUES: groups('clinicians', 'care-coordinators'),
      TRANSITION_ISSUES: groups('clinicians', 'care-coordinators', 'privacy-officers', 'privacy-board', 'it-support'),
      ASSIGN_ISSUES: groups('care-coordinators', 'clinicians'),
    },
    confidentialSecurityHolders: [...groups('clinicians', 'care-coordinators', 'privacy-officers', 'privacy-board', 'it-support'), { type: 'assignee' }],
    statuses: [
      { id: 'intake', name: 'Intake', category: 'TODO', editable: true },
      { id: 'clinical', name: 'Clinical Review', category: 'INDETERMINATE', editable: true },
      { id: 'privacy', name: 'Privacy Review', category: 'INDETERMINATE', editable: false },
      { id: 'hold', name: 'Privacy Hold', category: 'INDETERMINATE', editable: false, transitionAllowedGroupsOverride: ['privacy-board'] },
      { id: 'authorized', name: 'Disclosure Authorized', category: 'INDETERMINATE', editable: false },
      { id: 'closed', name: 'Closed', category: 'DONE', editable: false },
    ],
    transitions: [
      { id: 'create', name: 'Create Request', fromStatusIds: [], toStatusId: 'intake', type: 'initial', transitionClass: 'initiate', conditions: inGroup('care-coordinators'), postFunctions: [] },
      { id: 'triage', name: 'Send to Clinician', fromStatusIds: ['intake'], toStatusId: 'clinical', type: 'directed', transitionClass: 'triage', conditions: inGroup('care-coordinators, it-support'), postFunctions: [] },
      { id: 'escalate', name: 'Escalate to IT', fromStatusIds: ['clinical'], toStatusId: 'intake', type: 'directed', transitionClass: 'standard', conditions: inGroup('clinicians'), postFunctions: ['system:clear-assignee', 'system:clear-security-level'] },
      { id: 'submit', name: 'Submit for Privacy Review', fromStatusIds: ['clinical'], toStatusId: 'privacy', type: 'directed', transitionClass: 'submit', conditions: inGroup('clinicians'), postFunctions: [] },
      { id: 'approve', name: 'Authorize Disclosure', fromStatusIds: ['privacy'], toStatusId: 'authorized', type: 'directed', transitionClass: 'approve', conditions: inGroup('privacy-officers'), postFunctions: [] },
      { id: 'return', name: 'Return to Clinician', fromStatusIds: ['privacy'], toStatusId: 'clinical', type: 'directed', transitionClass: 'standard', conditions: inGroup('privacy-officers'), postFunctions: [] },
      { id: 'place-hold', name: 'Place Privacy Hold', fromStatusIds: ['privacy'], toStatusId: 'hold', type: 'directed', transitionClass: 'hold', conditions: inGroup('privacy-officers'), postFunctions: [] },
      { id: 'lift-hold', name: 'Lift Privacy Hold', fromStatusIds: ['hold'], toStatusId: 'privacy', type: 'directed', transitionClass: 'unhold', conditions: inGroup('privacy-officers'), postFunctions: [] },
      { id: 'close', name: 'Close Request', fromStatusIds: ['authorized'], toStatusId: 'closed', type: 'directed', transitionClass: 'standard', conditions: inGroup('care-coordinators'), postFunctions: ['system:set-resolution'] },
      { id: 'reopen', name: 'Reopen', fromStatusIds: ['closed'], toStatusId: 'intake', type: 'directed', transitionClass: 'reopen', conditions: inGroup('care-coordinators'), postFunctions: ['system:clear-resolution'] },
    ],
    projects: [
      { projectKey: 'PHIA', projectName: 'Cardiology Disclosures', workflowId: 'phi-disclosure', requiredAuthorizedPaths: requiredAuthorizedPaths.map((p) => ({ ...p })) },
      { projectKey: 'PHIB', projectName: 'Oncology Disclosures', workflowId: 'phi-disclosure', requiredAuthorizedPaths: requiredAuthorizedPaths.map((p) => ({ ...p })) },
    ],
    confluenceLinks: [
      { pageId: 'phi-plans', title: 'Treatment Plan Templates', attachedToConfidentialFlow: true, allowedGroups: ['clinicians', 'privacy-officers'], anonymousAccess: true },
    ],
  };
}
