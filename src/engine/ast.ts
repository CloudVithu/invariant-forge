import type { ConditionNode, ConditionRule, GovernanceModel, PermissionHolderSpec } from '../types/governance';

/** Splits a comma-separated rule parameter; a missing parameter yields an empty list. */
export function parameterList(rule: ConditionRule, key: string): string[] {
  return (rule.parameters[key] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function forEachRule(node: ConditionNode | undefined, visit: (rule: ConditionRule) => void): void {
  if (!node) return;
  if (node.kind === 'rule') visit(node);
  else node.children.forEach((child) => forEachRule(child, visit));
}

export function allHolders(model: GovernanceModel): PermissionHolderSpec[] {
  return [...Object.values(model.permissionGrants).flat(), ...model.confidentialSecurityHolders];
}

export function allRules(model: GovernanceModel): ConditionRule[] {
  const rules: ConditionRule[] = [];
  for (const t of model.transitions) {
    for (const node of [t.conditions, ...(t.validators ?? [])]) forEachRule(node, (r) => rules.push(r));
  }
  return rules;
}

/** JSON with recursively sorted object keys and undefined members dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function holderKey(holder: PermissionHolderSpec): string {
  return holder.parameter === undefined ? holder.type : `${holder.type}:${holder.parameter}`;
}

/** Which mutable people fields any guard or grant actually reads. */
export interface Relevance {
  assignee: boolean;
  approver: boolean;
  reporter: boolean;
}

export function relevantFields(model: GovernanceModel): Relevance {
  const r: Relevance = { assignee: false, approver: false, reporter: false };
  for (const h of allHolders(model)) {
    if (h.type === 'assignee') r.assignee = true;
    if (h.type === 'userCustomField') r.approver = true;
    if (h.type === 'reporter') r.reporter = true;
  }
  for (const rule of allRules(model)) {
    if (rule.ruleKey === 'system:user-is-assignee') r.assignee = true;
    if (rule.ruleKey === 'system:user-custom-field') r.approver = true;
    if (rule.ruleKey === 'system:user-is-reporter') r.reporter = true;
    if (rule.ruleKey === 'system:value-field-condition') {
      if (rule.parameters.field === 'assignee') r.assignee = true;
      if (rule.parameters.field === 'approver') r.approver = true;
    }
  }
  return r;
}
