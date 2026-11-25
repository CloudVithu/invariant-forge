import kvs from '@forge/kvs';
import Resolver from '@forge/resolver';
import { loadIssueHistory } from './adapters/jiraGovernanceAdapter';
import { asAppApi } from './adapters/productApi';
import { createUiHandlers, UI_RESOLVER_KEYS } from './resolvers/uiResolver';
import {
  evaluateTransition,
  loadBlueprintAction,
  repairAction as repair,
  traceAction as trace,
  verifyAction as verify,
  type ValidatorEvent,
} from './services/actions';
import { createKvStore } from './services/kvStore';

const store = createKvStore(kvs);

/**
 * Second argument Forge passes to functions. Rovo agent actions carry `principal`; other invocations
 * carry `accountId` directly. Identity is read only from here, never from inputs.
 */
export interface InvocationContext {
  principal?: { accountId?: string };
  accountId?: string;
}

export const callerOf = (context?: InvocationContext): string | null => context?.principal?.accountId ?? context?.accountId ?? null;

const handlers = createUiHandlers({ store });
const resolver = new Resolver();
for (const key of UI_RESOLVER_KEYS) {
  resolver.define(key, ({ payload, context }) =>
    handlers[key]({ payload: payload ?? {}, accountId: callerOf(context as InvocationContext), context }) as Promise<any>,
  );
}

export const uiHandler = resolver.getDefinitions();

/** Runs as the app: a validator is a system trigger and must read history whoever is transitioning. */
export const validatorHandler = (event: ValidatorEvent, context?: InvocationContext) =>
  evaluateTransition(store, event, {
    actorAccountId: callerOf(context),
    issueLoader: (issueKey) => loadIssueHistory(issueKey, asAppApi()),
  });

export const verifyAction = (input: Parameters<typeof verify>[2], context?: InvocationContext) => verify(store, callerOf(context), input);

export const traceAction = (input: Parameters<typeof trace>[2], context?: InvocationContext) => trace(store, callerOf(context), input);

export const repairAction = (input: Parameters<typeof repair>[2], context?: InvocationContext) => repair(store, callerOf(context), input);

export const blueprintAction = (input: Parameters<typeof loadBlueprintAction>[2], context?: InvocationContext) =>
  loadBlueprintAction(store, callerOf(context), input);
