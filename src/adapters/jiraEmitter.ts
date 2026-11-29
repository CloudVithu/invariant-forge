import { createHash } from 'node:crypto';
import type { ConditionNode, ConditionRule, GovernanceModel, PostFunctionAction, WorkflowTransitionSpec } from '../types/governance';
import { parameterList } from '../engine/ast';
import { APP_ID, NOBODY_GROUP, VALIDATOR_MODULE_KEY, type RawConditionGroup, type RawRule, type RawTransition, type RawWorkflowStatus } from './jiraCompiler';

/** The reverse translation: governance AST to a Workflows v2 payload. */

export interface Resolved {
  groupIdByName: Map<string, string>;
  roleIdByName: Map<string, string>;
  approverFieldId: string | null;
  resolutionId: string | null;
}

export const emptyResolved = (): Resolved => ({ groupIdByName: new Map(), roleIdByName: new Map(), approverFieldId: null, resolutionId: null });

export interface WorkflowStatusUpdate {
  statusReference: string;
  name: string;
  statusCategory: 'TODO' | 'IN_PROGRESS' | 'DONE';
  id?: string;
  description?: string;
}

export interface WorkflowCreatePayload {
  scope: { type: 'GLOBAL' };
  statuses: WorkflowStatusUpdate[];
  workflows: Array<{ name: string; description: string; statuses: RawWorkflowStatus[]; transitions: RawTransition[] }>;
}

export interface EmittedWorkflow {
  payload: WorkflowCreatePayload;
  /** Site prerequisites and constructs without which the payload would not match the model. */
  missing: string[];
}

/** Stable UUID-shaped reference derived from the model, so payloads are reproducible. */
export function statusReferenceFor(modelId: string, statusId: string): string {
  const h = createHash('sha256').update(`${modelId}|${statusId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function emitWorkflow(model: GovernanceModel, resolved: Resolved, statusPrefix = ''): EmittedWorkflow {
  const missing = new Set<string>();
  const lookup = (map: Map<string, string>, kind: string, name: string) => {
    const id = map.get(name);
    if (id === undefined) missing.add(`${kind} ${name}`);
    return id ?? `<${kind}-id:${name}>`;
  };
  const restrict = (parameters: Record<string, string>): RawRule => ({ ruleKey: 'system:restrict-issue-transition', parameters });

  const conditionRule = (rule: ConditionRule, where: string): RawRule => {
    switch (rule.ruleKey) {
      case 'system:user-in-group': {
        const names = parameterList(rule, 'groupName');
        if (names.includes(NOBODY_GROUP)) return { ruleKey: 'system:restrict-from-all-users', parameters: { restrictMode: 'users' } };
        return restrict({ groupIds: names.map((n) => lookup(resolved.groupIdByName, 'group', n)).join(',') });
      }
      case 'system:user-in-project-role':
        return restrict({ roleIds: parameterList(rule, 'roleKey').map((n) => lookup(resolved.roleIdByName, 'role', n)).join(',') });
      case 'system:user-is-assignee':
        return restrict({ accountIds: 'allow-assignee' });
      case 'system:user-is-reporter':
        return restrict({ accountIds: 'allow-reporter' });
      case 'system:user-is-account':
        return restrict({ accountIds: parameterList(rule, 'accountId').join(',') });
      case 'system:user-custom-field':
        if (!resolved.approverFieldId) missing.add('a user picker custom field named like "Approver"');
        return restrict({ allowUserCustomFields: resolved.approverFieldId ?? '<approver-field-id>' });
      case 'system:check-permission-validator':
        return restrict({ permissionKeys: rule.parameters.permissionKey });
      default:
        missing.add(`${where}: condition ${rule.ruleKey} cannot be expressed`);
        return { ruleKey: rule.ruleKey, parameters: { ...rule.parameters } };
    }
  };

  const conditionGroup = (node: ConditionNode, where: string): RawConditionGroup => {
    if (node.kind === 'rule') return { operation: 'ALL', conditions: [conditionRule(node, where)], conditionGroups: [] };
    return {
      operation: node.operation,
      conditions: node.children.flatMap((c) => (c.kind === 'rule' ? [conditionRule(c, where)] : [])),
      conditionGroups: node.children.flatMap((c) => (c.kind === 'group' ? [conditionGroup(c, where)] : [])),
    };
  };

  const validator = (node: ConditionNode, where: string): RawRule => {
    if (node.kind === 'rule' && node.ruleKey === 'invariant:self-validator') {
      missing.add(`${where}: the Invariant approval gate has to be attached again, because its environment id is not in the model`);
      return { ruleKey: 'forge:expression-validator', parameters: { key: `ari:cloud:ecosystem::extension/${APP_ID}/<environment-id>/static/${VALIDATOR_MODULE_KEY}` } };
    }
    if (node.kind === 'rule' && node.ruleKey === 'system:check-permission-validator') {
      return { ruleKey: 'system:check-permission-validator', parameters: { permissionKey: node.parameters.permissionKey } };
    }
    if (node.kind === 'rule' && node.ruleKey === 'system:value-field-condition') {
      const { field, value, comparator } = node.parameters;
      if (field === 'assignee' && value === 'EMPTY' && comparator === '!=') {
        return { ruleKey: 'system:validate-field-value', parameters: { ruleType: 'fieldRequired', fieldsRequired: 'assignee' } };
      }
    }
    missing.add(`${where}: a validator cannot be expressed`);
    return { ruleKey: 'unsupported', parameters: {} };
  };

  const action = (a: PostFunctionAction, where: string): RawRule[] => {
    switch (a) {
      case 'system:assign-to-current-user':
        return [{ ruleKey: 'system:change-assignee', parameters: { type: 'to-current-user' } }];
      case 'system:clear-assignee':
        return [{ ruleKey: 'system:change-assignee', parameters: { type: 'to-unassigned' } }];
      case 'system:set-resolution':
        if (!resolved.resolutionId) missing.add('a resolution value');
        return [{ ruleKey: 'system:update-field', parameters: { field: 'resolution', value: resolved.resolutionId ?? '<resolution-id>', mode: 'replace' } }];
      case 'system:clear-resolution':
        return [{ ruleKey: 'system:update-field', parameters: { field: 'resolution', value: '', mode: 'replace' } }];
      default:
        missing.add(`${where}: ${a} has no documented Jira system rule`);
        return [];
    }
  };

  const reference = new Map(model.statuses.map((s) => [s.id, statusReferenceFor(model.modelId, s.id)]));
  const statuses: WorkflowStatusUpdate[] = model.statuses.map((s) => ({
    statusReference: reference.get(s.id)!,
    name: `${statusPrefix}${s.name}`,
    statusCategory: s.category === 'INDETERMINATE' ? 'IN_PROGRESS' : s.category,
  }));

  const layoutStatuses: RawWorkflowStatus[] = model.statuses.map((s, i) => {
    const properties: Record<string, string> = {};
    if (!s.editable) properties['jira.issue.editable'] = 'false';
    const allowed = s.transitionAllowedGroupsOverride;
    if (allowed?.length === 0) missing.add(`status ${s.name}: a transition override allowing nobody cannot be expressed`);
    allowed?.forEach((g, j) => (properties[allowed.length === 1 ? 'jira.permission.transition.group' : `jira.permission.transition.group.${j + 1}`] = g));
    return { statusReference: reference.get(s.id)!, properties, layout: { x: i * 220, y: (i % 2) * 120 } };
  });

  const transitions: RawTransition[] = model.transitions.map((t: WorkflowTransitionSpec, i) => ({
    id: String(i * 10 + 1),
    type: t.type === 'initial' ? 'INITIAL' : t.type === 'global' ? 'GLOBAL' : 'DIRECTED',
    name: t.name,
    toStatusReference: reference.get(t.toStatusId)!,
    links: t.type === 'directed' ? t.fromStatusIds.map((from) => ({ fromStatusReference: reference.get(from)!, fromPort: 0, toPort: 0 })) : [],
    ...(t.conditions ? { conditions: conditionGroup(t.conditions, t.name) } : {}),
    validators: (t.validators ?? []).map((v) => validator(v, t.name)),
    actions: t.postFunctions.flatMap((a) => action(a, t.name)),
  }));

  return {
    payload: {
      scope: { type: 'GLOBAL' },
      statuses,
      workflows: [
        {
          name: `Invariant demo: ${model.title}`.slice(0, 255),
          description: 'Synthetic reference workflow created by Invariant. It is not assigned to any project.',
          statuses: layoutStatuses,
          transitions,
        },
      ],
    },
    missing: [...missing].sort(),
  };
}
