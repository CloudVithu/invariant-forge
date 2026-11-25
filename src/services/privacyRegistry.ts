import type { ModelStore } from './actions';

/**
 * The list of where personal data is kept, for Atlassian's personal data reporting. An entry is always
 * written before the data it describes, so that stored data is never left unlisted.
 */

export const PRIVACY_INDEX_KEY = 'privacy:registry';
/** Stands where a closed account's id used to be, so that a rule naming it now matches nobody. */
export const REDACTED_ACCOUNT = 'redacted:closed-account';

export interface PrivacyRegistry {
  /** Account id of somebody with per-account data -> ISO time the oldest of that data was retrieved. */
  callerAccountIds: Record<string, string>;
  enforcedProjectKeys: string[];
  /** Account id -> ISO time its stale copies were erased after Atlassian reported it updated. */
  refreshedAccountIds?: Record<string, string>;
  /** ISO time of the last cycle that reached Atlassian. */
  lastCycleAt?: string;
}

export async function readRegistry(store: ModelStore): Promise<PrivacyRegistry> {
  const stored = await store.get<Partial<PrivacyRegistry>>(PRIVACY_INDEX_KEY);
  return { ...stored, callerAccountIds: stored?.callerAccountIds ?? {}, enforcedProjectKeys: stored?.enforcedProjectKeys ?? [] };
}

/** Reads afresh and applies one change, to keep the window for a lost concurrent write small. */
export async function updateRegistry(store: ModelStore, change: (registry: PrivacyRegistry) => void): Promise<void> {
  const registry = await readRegistry(store);
  change(registry);
  await store.set(PRIVACY_INDEX_KEY, registry);
}

/** `retrievedAt` null means nothing new was retrieved, so a recorded age stands. */
export async function registerCaller(store: ModelStore, accountId: string, retrievedAt: Date | null): Promise<void> {
  await updateRegistry(store, (r) => {
    r.callerAccountIds[accountId] = retrievedAt?.toISOString() ?? r.callerAccountIds[accountId] ?? new Date().toISOString();
  });
}

export const unregisterCaller = (store: ModelStore, accountId: string) =>
  updateRegistry(store, (r) => void delete r.callerAccountIds[accountId]);

export async function registerProjects(store: ModelStore, projectKeys: string[]): Promise<void> {
  await updateRegistry(store, (r) => {
    r.enforcedProjectKeys = [...new Set([...r.enforcedProjectKeys, ...projectKeys])].sort();
  });
}

export const unregisterProject = (store: ModelStore, projectKey: string) =>
  updateRegistry(store, (r) => {
    r.enforcedProjectKeys = r.enforcedProjectKeys.filter((k) => k !== projectKey);
  });
