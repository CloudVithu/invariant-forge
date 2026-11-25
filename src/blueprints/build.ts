import type { ConditionNode, ConditionRule, PermissionHolderSpec, PrincipalUser, RequiredAuthorizedPath } from '../types/governance';

/** Terse constructors that keep the blueprints readable as configuration. */
export const inGroup = (groupName: string): ConditionRule => ({ kind: 'rule', ruleKey: 'system:user-in-group', parameters: { groupName } });
export const inRole = (roleKey: string): ConditionRule => ({ kind: 'rule', ruleKey: 'system:user-in-project-role', parameters: { roleKey } });
export const approverField = (): ConditionRule => ({ kind: 'rule', ruleKey: 'system:user-custom-field', parameters: {} });
export const anyOf = (...children: ConditionNode[]): ConditionNode => ({ kind: 'group', operation: 'ANY', children });

export const groups = (...names: string[]): PermissionHolderSpec[] => names.map((parameter) => ({ type: 'group', parameter }));

export const path = (archetypeGroup: string, fromStatusId: string, toStatusId: string, weight: number): RequiredAuthorizedPath => ({
  archetypeGroup,
  fromStatusId,
  toStatusId,
  weight,
});

export function person(accountId: string, displayName: string, memberOf: string[], extra: Partial<PrincipalUser> = {}): PrincipalUser {
  return { accountId, displayName, groups: memberOf, projectRoles: {}, isExternalContractor: false, clearedForPhiAndFinancials: true, ...extra };
}

export const contractor = { isExternalContractor: true, clearedForPhiAndFinancials: false } as const;
