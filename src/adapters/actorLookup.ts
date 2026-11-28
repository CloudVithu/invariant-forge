/**
 * Reads, at the moment of a transition, the current access of somebody the last scan did not include.
 * Anything missing, partial or unfamiliar is a failure, never an empty answer. Error messages are built
 * from fixed words and an HTTP status only: a response body could carry account ids.
 */
import { collectReferences } from '../engine/quotient';
import type { GovernanceModel, PrincipalUser } from '../types/governance';
import { PROJECT_LEAD_ROLE } from './jiraCompiler';
import { DEFAULT_CONTRACTOR_PATTERN, isAdminGroup, isExternalPerson, matchesOnlyGuest } from './people';
import { jira, route, type ProductApi } from './productApi';

const MAX_ROLE_READS = 10;
const TIME_LIMIT_MS = 5000;
const PERSON_ACCOUNT_TYPES = ['atlassian', 'customer'];

class LookupFailure extends Error {}
const unexpected = () => new LookupFailure('Jira sent an unexpected reply');
const isRecord = (value: unknown): value is Record<string, any> => typeof value === 'object' && value !== null && !Array.isArray(value);

interface Group {
  groupId?: string;
  name: string;
}

async function read(api: ProductApi, path: Parameters<typeof jira>[1]): Promise<unknown> {
  const reply = await jira(api, path);
  if (!reply.ok) throw new LookupFailure(reply.status ? `HTTP ${reply.status} from a Jira request` : 'a Jira request failed');
  return reply.data;
}

async function readPerson(api: ProductApi, accountId: string): Promise<{ customer: boolean; groups: Group[] }> {
  const user = await read(api, route`/rest/api/3/user?accountId=${accountId}&expand=groups`);
  if (!isRecord(user) || user.accountId !== accountId || typeof user.accountType !== 'string' || typeof user.active !== 'boolean') throw unexpected();
  if (!user.active || !PERSON_ACCOUNT_TYPES.includes(user.accountType)) throw new LookupFailure('your account is not an active person account');
  const items = user.groups?.items;
  if (!Array.isArray(items) || typeof user.groups.size !== 'number') throw unexpected();
  if (user.groups.size > items.length) throw new LookupFailure('Jira returned only part of your groups');
  if (!items.every((g) => isRecord(g) && typeof g.name === 'string' && g.name !== '')) throw unexpected();
  return { customer: user.accountType === 'customer', groups: items as Group[] };
}

/** Whether the person holds a role, directly or through one of their groups. Every actor must be readable. */
function holds(role: unknown, accountId: string, groups: Group[]): boolean {
  if (!isRecord(role) || !Array.isArray(role.actors)) throw unexpected();
  let held = false;
  for (const actor of role.actors) {
    if (typeof actor?.actorUser?.accountId === 'string') held ||= actor.actorUser.accountId === accountId;
    else if (actor?.actorGroup?.groupId || actor?.actorGroup?.name) {
      const { groupId, name } = actor.actorGroup;
      held ||= groups.some((g) => (groupId !== undefined && g.groupId === groupId) || (name !== undefined && g.name === name));
    } else throw unexpected();
  }
  return held;
}

async function readRoles(model: GovernanceModel, projectKey: string, accountId: string, groups: Group[], api: ProductApi): Promise<string[]> {
  const named = collectReferences(model).roles;
  const listed = named.filter((role) => role !== PROJECT_LEAD_ROLE);
  if (listed.length > MAX_ROLE_READS) throw new LookupFailure('the model names too many project roles to check now');
  const held: string[] = [];
  if (listed.length > 0) {
    const urls = await read(api, route`/rest/api/3/project/${projectKey}/role`);
    if (!isRecord(urls)) throw unexpected();
    for (const role of listed) {
      // A role the project does not list is not held, as in the scan.
      if (!Object.hasOwn(urls, role)) continue;
      const id = String(urls[role]).split('/').pop()!;
      if (!/^\d+$/.test(id)) throw unexpected();
      if (holds(await read(api, route`/rest/api/3/project/${projectKey}/role/${id}`), accountId, groups)) held.push(role);
    }
  }
  if (named.includes(PROJECT_LEAD_ROLE)) {
    const project = await read(api, route`/rest/api/3/project/${projectKey}`);
    const lead = isRecord(project) ? project.lead?.accountId : undefined;
    if (typeof lead !== 'string') throw unexpected();
    if (lead === accountId) held.push(PROJECT_LEAD_ROLE);
  }
  return held.sort();
}

async function lookUp(model: GovernanceModel, projectKey: string, accountId: string, api: ProductApi): Promise<PrincipalUser> {
  const { customer, groups } = await readPerson(api, accountId);
  const names = groups.map((g) => g.name).sort();
  const held = await readRoles(model, projectKey, accountId, groups, api);
  const administrator =
    !customer && matchesOnlyGuest(names, DEFAULT_CONTRACTOR_PATTERN) && names.some((name) => isAdminGroup(name, DEFAULT_CONTRACTOR_PATTERN));
  const external = isExternalPerson({ groups: names, customer, administrator }, DEFAULT_CONTRACTOR_PATTERN);
  return {
    accountId,
    // The gate never shows a name, so none is carried.
    displayName: accountId,
    groups: names,
    projectRoles: { [projectKey]: held },
    isExternalContractor: external,
    clearedForPhiAndFinancials: !external,
  };
}

/** The person as the scan would have described them, or an error whose message is safe to show and log. */
export async function loadMissingActor(model: GovernanceModel, projectKey: string, accountId: string, api: ProductApi, timeLimitMs = TIME_LIMIT_MS): Promise<PrincipalUser> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new LookupFailure('the lookup took too long')), timeLimitMs);
  });
  try {
    return await Promise.race([lookUp(model, projectKey, accountId, api), limit]);
  } catch (error) {
    throw new Error(error instanceof LookupFailure ? error.message : 'a Jira request failed');
  } finally {
    clearTimeout(timer);
  }
}
