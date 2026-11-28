import kvs, { WhereConditions } from '@forge/kvs';
import Resolver from '@forge/resolver';
import { loadMissingActor } from './adapters/actorLookup';
import { loadIssueHistory } from './adapters/jiraGovernanceAdapter';
import { asAppApi, asUserApi, jira, route } from './adapters/productApi';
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
import { runPrivacyReportingCycle } from './services/privacyLifecycle';

async function listKeys(prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const query = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
    const page = await (cursor ? query.cursor(cursor) : query).getMany();
    keys.push(...page.results.map((r) => r.key));
    cursor = page.nextCursor;
  } while (cursor);
  return keys;
}

const store = createKvStore({
  get: (key) => kvs.get(key),
  set: (key, value) => kvs.set(key, value),
  delete: (key) => kvs.delete(key),
  listKeys,
});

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

/** The transitioning user, or null. Asks Jira only when neither the invocation context nor the event says. */
async function actorOf(event: ValidatorEvent | undefined, context: InvocationContext | undefined): Promise<string | null> {
  const named = callerOf(context) ?? event?.user?.accountId;
  if (named) return named;
  try {
    const { ok, data } = await jira(asUserApi(), route`/rest/api/3/myself`);
    return ok && typeof data?.accountId === 'string' ? data.accountId : null;
  } catch {
    return null;
  }
}

/**
 * Read as the app: the history, which a validator must see whoever is transitioning, and the current
 * access of somebody the last scan did not include.
 */
export const validatorHandler = async (event: ValidatorEvent, context?: InvocationContext) => {
  const app = asAppApi();
  return evaluateTransition(store, event, {
    actorAccountId: await actorOf(event, context),
    issueLoader: (issueKey) => loadIssueHistory(issueKey, app),
    actorLoader: (accountId, projectKey, model) => loadMissingActor(model, projectKey, accountId, app),
  });
};

export const verifyAction = (input: Parameters<typeof verify>[2], context?: InvocationContext) => verify(store, callerOf(context), input);

export const traceAction = (input: Parameters<typeof trace>[2], context?: InvocationContext) => trace(store, callerOf(context), input);

export const repairAction = (input: Parameters<typeof repair>[2], context?: InvocationContext) => repair(store, callerOf(context), input);

export const blueprintAction = (input: Parameters<typeof loadBlueprintAction>[2], context?: InvocationContext) =>
  loadBlueprintAction(store, callerOf(context), input);

/** Weekly scheduled trigger. Logs counts only: no account, name or model ever reaches the log. */
export const privacyHandler = async (): Promise<void> => {
  const { status, accountsReported, closed, updated, failedBatches, erasureFailures, failureStatus } = await runPrivacyReportingCycle(store);
  console.log(
    `[privacy] ${status}: reported ${accountsReported}, closed ${closed}, updated ${updated}, failed batches ${failedBatches}${
      failureStatus ? ` (HTTP ${failureStatus})` : ''
    }, erasure failures ${erasureFailures}`,
  );
};
