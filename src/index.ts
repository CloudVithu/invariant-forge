import kvs from '@forge/kvs';
import Resolver from '@forge/resolver';
import {
  evaluateTransition,
  loadBlueprintAction,
  repairAction as repair,
  traceAction as trace,
  verifyAction as verify,
  type ModelStore,
  type ValidatorEvent,
} from './services/actions';
import type { GovernanceModel } from './types/governance';

const store: ModelStore = {
  get: (key) => kvs.get<GovernanceModel>(key),
  set: (key, model) => kvs.set(key, model),
};

/** Second argument Forge passes to action functions. Identity is read only from here, never from inputs. */
interface InvocationContext {
  principal?: { accountId?: string };
}

const callerOf = (context?: InvocationContext): string | null => context?.principal?.accountId ?? null;

const resolver = new Resolver();
resolver.define('verify', ({ payload, context }) => verify(store, context.accountId ?? null, payload ?? {}));
resolver.define('trace', ({ payload, context }) => trace(store, context.accountId ?? null, payload ?? {}));
resolver.define('repair', ({ payload, context }) => repair(store, context.accountId ?? null, payload ?? {}));
resolver.define('loadBlueprint', ({ payload, context }) => loadBlueprintAction(store, context.accountId ?? null, payload ?? {}));

export const uiHandler = resolver.getDefinitions();

export const validatorHandler = (event: ValidatorEvent) => evaluateTransition(store, event);

export const verifyAction = (input: Parameters<typeof verify>[2], context?: InvocationContext) => verify(store, callerOf(context), input);

export const traceAction = (input: Parameters<typeof trace>[2], context?: InvocationContext) => trace(store, callerOf(context), input);

export const repairAction = (input: Parameters<typeof repair>[2], context?: InvocationContext) => repair(store, callerOf(context), input);

export const blueprintAction = (input: Parameters<typeof loadBlueprintAction>[2], context?: InvocationContext) =>
  loadBlueprintAction(store, callerOf(context), input);
