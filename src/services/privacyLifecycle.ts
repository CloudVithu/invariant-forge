import { privacy } from '@forge/api';
import { SYNTHETIC_USER_ID } from '../adapters/jiraScan';
import { forEachRule, parameterList } from '../engine/ast';
import type { GovernanceModel } from '../types/governance';
import { storeKeys, type ModelStore } from './actions';
import { REDACTED_ACCOUNT, readRegistry, unregisterCaller, unregisterProject, updateRegistry } from './privacyRegistry';

/**
 * Atlassian's personal data reporting cycle: tell Atlassian which accounts the app stores, then erase
 * closed accounts and stale copies of updated ones.
 */

/** Accounts per request. The SDK would split larger lists itself, but sends all the parts at once. */
export const REPORT_LIMIT = 90;
/** A weekly trigger, with room for jitter; Forge may also invoke a trigger twice. */
const MIN_CYCLE_GAP_MS = 6 * 24 * 60 * 60 * 1000;
/** Sent when the age of stored data is unknown: the oldest possible answer is the cautious one. */
const UNKNOWN_AGE = new Date(0).toISOString();

export type ReportFunction = (
  accounts: Array<{ accountId: string; updatedAt: string }>,
) => Promise<Array<{ accountId: string; status: 'closed' | 'updated' }>>;

export interface CycleSummary {
  status: 'completed' | 'incomplete' | 'skipped';
  accountsReported: number;
  closed: number;
  updated: number;
  failedBatches: number;
  erasureFailures: number;
  /** HTTP status of the first failed batch, when there was one. */
  failureStatus?: number;
}

const callerKeys = (accountId: string) => [
  storeKeys.working(accountId),
  storeKeys.workingMeta(accountId),
  storeKeys.repairBase(accountId),
  storeKeys.liveSource(accountId),
  storeKeys.scanReport(accountId),
];

/** Deletes everything kept for one account's own use. Throws if anything could not be deleted. */
export async function eraseCallerData(store: ModelStore, accountId: string): Promise<void> {
  for (const key of callerKeys(accountId)) await store.delete(key);
}

const isRealAccount = (id: unknown): id is string =>
  typeof id === 'string' && id !== '' && id !== 'unknown' && id !== SYNTHETIC_USER_ID && id !== REDACTED_ACCOUNT;

/** Every account a model names. Only live scans hold real people; blueprints invent theirs. */
function modelAccounts(model: GovernanceModel | undefined): string[] {
  if (model?.framework !== 'CUSTOM_LIVE') return [];
  const found = model.users.map((u) => u.accountId);
  for (const holder of [...Object.values(model.permissionGrants).flat(), ...model.confidentialSecurityHolders]) {
    if (holder.type === 'user' && holder.parameter) found.push(holder.parameter);
  }
  for (const t of model.transitions) {
    for (const node of [t.conditions, ...(t.validators ?? [])]) {
      forEachRule(node, (rule) => {
        if (rule.ruleKey === 'system:user-is-account') found.push(...parameterList(rule, 'accountId'));
      });
    }
  }
  return found.filter(isRealAccount);
}

/** Accounts named by the raw workflow and grants kept for a live apply. */
function sourceAccounts(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => sourceAccounts(v, found));
  else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (typeof v !== 'string') sourceAccounts(v, found);
      else if (key === 'accountId' || key === 'accountIds') found.push(...v.split(',').map((id) => id.trim()));
      else if (key === 'holderKey' && v.startsWith('user:')) found.push(v.slice('user:'.length));
    }
  }
  return found.filter(isRealAccount);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Matches the id only as a whole: also inside lists and names such as "confluence-reader:<id>". */
const wholeId = (id: string) => new RegExp(`(?<![A-Za-z0-9_-])${escape(id)}(?![A-Za-z0-9_-])`, 'g');
const mentions = (value: unknown, id: string) => wholeId(id).test(JSON.stringify(value));

function replaceEverywhere<T>(value: T, patterns: RegExp[]): T {
  if (typeof value === 'string') return patterns.reduce<string>((text, p) => text.replace(p, REDACTED_ACCOUNT), value) as T;
  if (Array.isArray(value)) return value.map((v) => replaceEverywhere(v, patterns)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceEverywhere(v, patterns)])) as T;
  return value;
}

/**
 * Removes closed accounts from a model entirely, and the stored names of updated ones. A closed
 * account can no longer act, so a model without it describes what is still possible.
 */
function scrubModel(model: GovernanceModel, closed: Set<string>, updated: Set<string>): GovernanceModel | null {
  const text = JSON.stringify(model);
  const present = [...closed].filter((id) => wholeId(id).test(text));
  const stale = (model.users ?? []).some((u) => updated.has(u.accountId) && u.displayName !== u.accountId);
  if (present.length === 0 && !stale) return null;
  const users = model.users
    .filter((u) => !closed.has(u.accountId))
    .map((u) => (updated.has(u.accountId) ? { ...u, displayName: u.accountId } : u));
  return replaceEverywhere({ ...model, users }, present.map(wholeId));
}

interface Inventory {
  /** Account id -> ISO time the oldest stored copy was retrieved. */
  accounts: Map<string, string>;
  callers: string[];
  projects: string[];
}

/** Adds anything stored but unlisted, which two simultaneous registry writes could leave behind. */
async function knownLocations(store: ModelStore): Promise<{ callers: Map<string, string>; projects: Set<string> }> {
  const registry = await readRegistry(store);
  const callers = new Map(Object.entries(registry.callerAccountIds));
  const projects = new Set(registry.enforcedProjectKeys);
  if (store.listKeys) {
    for (const prefix of callerKeys('')) {
      for (const key of await store.listKeys(prefix)) {
        const id = key.slice(prefix.length);
        if (!callers.has(id) && (await store.get(key)) !== undefined) callers.set(id, UNKNOWN_AGE);
      }
    }
    const prefix = storeKeys.live('');
    for (const key of await store.listKeys(prefix)) projects.add(key.slice(prefix.length));
  }
  return { callers, projects };
}

const hasData = async (store: ModelStore, keys: string[]) => {
  for (const key of keys) if ((await store.get(key)) !== undefined) return true;
  return false;
};

async function takeInventory(store: ModelStore): Promise<Inventory> {
  const known = await knownLocations(store);
  const accounts = new Map<string, string>();
  const add = (id: string, at: string) => {
    const oldest = accounts.get(id);
    if (oldest === undefined || at < oldest) accounts.set(id, at);
  };
  const callers: string[] = [];
  const projects: string[] = [];

  for (const [caller, retrievedAt] of known.callers) {
    if (!(await hasData(store, callerKeys(caller)))) continue;
    callers.push(caller);
    if (isRealAccount(caller)) add(caller, retrievedAt);
    for (const key of [storeKeys.working(caller), storeKeys.repairBase(caller)]) {
      modelAccounts(await store.get(key)).forEach((id) => add(id, retrievedAt));
    }
    sourceAccounts(await store.get(storeKeys.liveSource(caller))).forEach((id) => add(id, retrievedAt));
  }
  for (const projectKey of known.projects) {
    const model = await store.get(storeKeys.live(projectKey));
    if (!model) continue;
    projects.push(projectKey);
    const meta = await store.get<{ scannedAt?: string }>(storeKeys.liveMeta(projectKey));
    modelAccounts(model).forEach((id) => add(id, meta?.scannedAt ?? UNKNOWN_AGE));
  }

  // Copies retrieved before an erasure of stale data no longer hold that data.
  const { refreshedAccountIds = {} } = await readRegistry(store);
  for (const [id, at] of accounts) if (refreshedAccountIds[id] > at) accounts.set(id, refreshedAccountIds[id]);

  // List what was recovered and forget what holds nothing, without overwriting concurrent changes.
  const gone: { callers: string[]; projects: string[] } = { callers: [], projects: [] };
  const listed = await readRegistry(store);
  for (const id of Object.keys(listed.callerAccountIds)) {
    if (!callers.includes(id) && !(await hasData(store, callerKeys(id)))) gone.callers.push(id);
  }
  for (const key of listed.enforcedProjectKeys) {
    if (!projects.includes(key) && !(await hasData(store, [storeKeys.live(key)]))) gone.projects.push(key);
  }
  await updateRegistry(store, (r) => {
    for (const id of callers) r.callerAccountIds[id] ??= known.callers.get(id)!;
    for (const id of gone.callers) delete r.callerAccountIds[id];
    r.enforcedProjectKeys = [...new Set([...r.enforcedProjectKeys, ...projects])].filter((k) => !gone.projects.includes(k)).sort();
  });
  return { accounts, callers, projects };
}

/** Applies the answers to every stored copy. Returns how many operations failed. */
async function erase(store: ModelStore, inventory: Inventory, closed: Set<string>, updated: Set<string>): Promise<number> {
  let failures = 0;
  const attempt = async (work: () => Promise<unknown>) => {
    try {
      await work();
    } catch {
      failures++;
    }
  };

  for (const caller of inventory.callers) {
    if (closed.has(caller)) {
      for (const key of callerKeys(caller)) await attempt(() => store.delete(key));
      continue;
    }
    for (const key of [storeKeys.working(caller), storeKeys.repairBase(caller)]) {
      await attempt(async () => {
        const model = await store.get(key);
        const scrubbed = model && scrubModel(model, closed, updated);
        if (!scrubbed) return;
        if (scrubbed.users.length > 0) return store.set(key, scrubbed);
        await store.delete(key);
        if (key === storeKeys.working(caller)) await store.delete(storeKeys.workingMeta(caller));
      });
    }
    await attempt(async () => {
      // This copy is written back to Jira by a live apply, so it is dropped rather than rewritten.
      const source = await store.get(storeKeys.liveSource(caller));
      if (source && [...closed].some((id) => mentions(source, id))) await store.delete(storeKeys.liveSource(caller));
    });
    await attempt(async () => {
      const report = await store.get<object>(storeKeys.scanReport(caller));
      const present = report ? [...closed].filter((id) => mentions(report, id)) : [];
      if (present.length) await store.set(storeKeys.scanReport(caller), replaceEverywhere(report, present.map(wholeId)));
    });
  }

  for (const projectKey of inventory.projects) {
    await attempt(async () => {
      const model = await store.get(storeKeys.live(projectKey));
      const scrubbed = model && scrubModel(model, closed, updated);
      if (!scrubbed) return;
      if (scrubbed.users.length === 0) {
        await store.delete(storeKeys.live(projectKey));
        await store.delete(storeKeys.liveMeta(projectKey));
        await unregisterProject(store, projectKey);
        return;
      }
      await store.set(storeKeys.live(projectKey), scrubbed);
      // The recorded digest described the model before this change.
      const meta = await store.get<object>(storeKeys.liveMeta(projectKey));
      if (meta) await store.set(storeKeys.liveMeta(projectKey), { ...meta, digest: null });
    });
  }
  return failures;
}

export async function runPrivacyReportingCycle(
  store: ModelStore,
  reportFn: ReportFunction = privacy.reportPersonalData,
  options: { now?: () => Date } = {},
): Promise<CycleSummary> {
  const now = (options.now ?? (() => new Date()))();
  const summary: CycleSummary = { status: 'completed', accountsReported: 0, closed: 0, updated: 0, failedBatches: 0, erasureFailures: 0 };
  const { lastCycleAt } = await readRegistry(store);
  if (lastCycleAt && now.getTime() - Date.parse(lastCycleAt) < MIN_CYCLE_GAP_MS) return { ...summary, status: 'skipped' };

  const inventory = await takeInventory(store);
  const accounts = [...inventory.accounts].map(([accountId, updatedAt]) => ({ accountId, updatedAt }));
  const closed = new Set<string>();
  const updated = new Set<string>();
  for (let start = 0; start < accounts.length; start += REPORT_LIMIT) {
    const batch = accounts.slice(start, start + REPORT_LIMIT);
    try {
      const answers = await reportFn(batch);
      summary.accountsReported += batch.length;
      const asked = new Set(batch.map((a) => a.accountId));
      for (const { accountId, status } of answers) {
        if (!asked.has(accountId)) continue;
        if (status === 'closed') closed.add(accountId);
        if (status === 'updated') updated.add(accountId);
      }
    } catch (error) {
      // The SDK rejects with the HTTP response.
      const status = (error as { status?: number } | null)?.status;
      summary.failedBatches++;
      summary.failureStatus ??= status;
      if (status === 429) break;
    }
  }
  summary.closed = closed.size;
  summary.updated = updated.size;

  if (closed.size || updated.size) summary.erasureFailures = await erase(store, inventory, closed, updated);
  if (summary.erasureFailures === 0) {
    // Only now may the accounts leave the list; until then the next cycle must try again.
    for (const id of closed) await unregisterCaller(store, id);
    await updateRegistry(store, (r) => {
      const refreshed = { ...r.refreshedAccountIds };
      for (const id of updated) refreshed[id] = now.toISOString();
      for (const id of Object.keys(refreshed)) if (closed.has(id) || !inventory.accounts.has(id)) delete refreshed[id];
      r.refreshedAccountIds = refreshed;
    });
  }
  if (summary.accountsReported > 0) await updateRegistry(store, (r) => void (r.lastCycleAt = now.toISOString()));
  if (summary.failedBatches || summary.erasureFailures) summary.status = 'incomplete';
  return summary;
}
