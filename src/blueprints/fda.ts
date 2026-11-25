import type { GovernanceModel } from '../types/governance';
import { anyOf, contractor, groups, inGroup, inRole, path, person } from './build';

/**
 * FDA 21 CFR Part 11 controlled batch records. Planted defects:
 *  - one analyst also sits in the QA approver group;
 *  - Sign and Approve also accepts a project role that a contract research partner holds in one study;
 *  - Make Effective sets no resolution and Revise does not clear one.
 */
export function fdaBlueprint(): GovernanceModel {
  const requiredAuthorizedPaths = [
    path('lab-analysts', 'draft', 'draft', 7),
    path('lab-analysts', 'draft', 'qa', 9),
    path('qa-approvers', 'qa', 'signed', 10),
    path('document-control', 'signed', 'effective', 9),
    path('cro-partners', 'draft', 'qa', 4),
  ];
  const project = (projectKey: string, projectName: string) => ({
    projectKey,
    projectName,
    workflowId: 'batch-record',
    requiredAuthorizedPaths: requiredAuthorizedPaths.map((p) => ({ ...p })),
  });
  return {
    modelId: 'blueprint-fda',
    title: 'FDA 21 CFR Part 11 Batch Records',
    framework: 'FDA_21CFR11',
    users: [
      person('fda-lab-1', 'Hana Suzuki', ['lab-analysts']),
      person('fda-lab-2', 'Marcus Bell', ['lab-analysts']),
      person('fda-lab-3', 'Ines Ferreira', ['lab-analysts']),
      person('fda-dual-1', 'Wei Zhang', ['lab-analysts', 'qa-approvers']),
      person('fda-qa-1', 'Judith Kramer', ['qa-approvers']),
      person('fda-qa-2', 'Samuel Adeyemi', ['qa-approvers']),
      person('fda-doc-1', 'Lena Fischer', ['document-control']),
      person('fda-doc-2', 'Arturo Vega', ['document-control']),
      person('fda-cro-1', 'Nikolai Orlov', ['cro-partners'], { ...contractor, projectRoles: { STDY: ['study-reviewer'] } }),
      person('fda-cro-2', 'Bianca Rossi', ['cro-partners'], contractor),
      person('fda-lead-1', 'Oliver Grant', [], { projectRoles: { STDY: ['study-reviewer'], MFGR: ['study-reviewer'] } }),
    ],
    permissionGrants: {
      BROWSE_PROJECTS: [...groups('lab-analysts', 'qa-approvers', 'document-control', 'cro-partners'), { type: 'projectRole', parameter: 'study-reviewer' }],
      EDIT_ISSUES: groups('lab-analysts', 'cro-partners'),
      TRANSITION_ISSUES: [...groups('lab-analysts', 'qa-approvers', 'document-control', 'cro-partners'), { type: 'projectRole', parameter: 'study-reviewer' }],
      ASSIGN_ISSUES: groups('lab-analysts'),
    },
    confidentialSecurityHolders: [],
    statuses: [
      { id: 'draft', name: 'Draft', category: 'TODO', editable: true },
      { id: 'qa', name: 'QA Review', category: 'INDETERMINATE', editable: false },
      { id: 'signed', name: 'Signed', category: 'INDETERMINATE', editable: false },
      { id: 'effective', name: 'Effective', category: 'DONE', editable: false },
    ],
    transitions: [
      { id: 'create', name: 'Create Record', fromStatusIds: [], toStatusId: 'draft', type: 'initial', transitionClass: 'initiate', conditions: inGroup('lab-analysts, cro-partners'), postFunctions: [] },
      { id: 'submit', name: 'Submit to QA', fromStatusIds: ['draft'], toStatusId: 'qa', type: 'directed', transitionClass: 'submit', conditions: inGroup('lab-analysts, cro-partners'), postFunctions: [] },
      { id: 'approve', name: 'Sign and Approve', fromStatusIds: ['qa'], toStatusId: 'signed', type: 'directed', transitionClass: 'approve', conditions: anyOf(inGroup('qa-approvers'), inRole('study-reviewer')), postFunctions: [] },
      { id: 'reject', name: 'Return to Author', fromStatusIds: ['qa'], toStatusId: 'draft', type: 'directed', transitionClass: 'standard', conditions: inGroup('qa-approvers'), postFunctions: [] },
      { id: 'effective', name: 'Make Effective', fromStatusIds: ['signed'], toStatusId: 'effective', type: 'directed', transitionClass: 'deploy', conditions: inGroup('document-control'), postFunctions: [] },
      { id: 'revise', name: 'Revise', fromStatusIds: ['effective'], toStatusId: 'draft', type: 'directed', transitionClass: 'reopen', conditions: inGroup('document-control'), postFunctions: [] },
    ],
    projects: [project('MFGR', 'Manufacturing Records'), project('STDY', 'Clinical Study Records')],
    confluenceLinks: [
      { pageId: 'fda-sop', title: 'Electronic Signature SOP', attachedToConfidentialFlow: true, allowedGroups: ['qa-approvers', 'document-control'], anonymousAccess: false },
    ],
  };
}
