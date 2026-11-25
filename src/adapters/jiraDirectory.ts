import { jira, route, type ProductApi } from './productApi';

/** Bounded reads of the site's groups and their members. */

export interface GroupRef {
  groupId: string;
  name: string;
}

export interface GroupMember {
  accountId: string;
  displayName: string;
  accountType: string;
}

const PAGE = 50;
export const MAX_MEMBER_PAGES = 10;
const MAX_CATALOG_PAGES = 10;

export async function listGroups(api: ProductApi): Promise<{ groups: GroupRef[]; complete: boolean }> {
  const groups: GroupRef[] = [];
  for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
    const reply = await jira(api, route`/rest/api/3/group/bulk?startAt=${String(groups.length)}&maxResults=50`);
    if (!reply.ok) return { groups, complete: false };
    const values: GroupRef[] = reply.data.values ?? [];
    groups.push(...values);
    if (reply.data.isLast !== false || values.length === 0) return { groups, complete: true };
  }
  return { groups, complete: false };
}

async function bulkLookup(api: ProductApi, parameter: 'groupId' | 'groupName', values: string[]): Promise<GroupRef[]> {
  const found: GroupRef[] = [];
  for (let at = 0; at < values.length; at += PAGE) {
    const query = new URLSearchParams([...values.slice(at, at + PAGE).map((v) => [parameter, v]), ['maxResults', String(PAGE)]]);
    const reply = await jira(api, route`/rest/api/3/group/bulk?${query}`);
    if (reply.ok) found.push(...(reply.data.values ?? []));
  }
  return found;
}

export const fetchGroupsById = (api: ProductApi, ids: string[]) => bulkLookup(api, 'groupId', ids);
export const fetchGroupsByName = (api: ProductApi, names: string[]) => bulkLookup(api, 'groupName', names);

/** Active human members. `status` is non-zero when the group could not be read. */
export async function fetchGroupMembers(
  api: ProductApi,
  groupName: string,
  maxPages = MAX_MEMBER_PAGES,
): Promise<{ members: GroupMember[]; status: number; truncated: boolean }> {
  const members: GroupMember[] = [];
  let startAt = 0;
  for (let page = 0; page < maxPages; page++) {
    const reply = await jira(api, route`/rest/api/3/group/member?groupname=${groupName}&includeInactiveUsers=false&startAt=${String(startAt)}&maxResults=50`);
    if (!reply.ok) return { members, status: reply.status || -1, truncated: false };
    const values: any[] = reply.data.values ?? [];
    startAt += values.length;
    for (const v of values) {
      if (v.accountType === 'app' || v.active === false) continue;
      members.push({ accountId: v.accountId, displayName: v.displayName ?? v.accountId, accountType: v.accountType ?? 'atlassian' });
    }
    if (reply.data.isLast !== false || values.length === 0) return { members, status: 0, truncated: false };
  }
  return { members, status: 0, truncated: true };
}
