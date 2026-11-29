import type { ConfluenceLinkExposureSpec } from '../types/governance';
import { fetchGroupsById } from './jiraDirectory';
import { asUserApi, confluence, jira, route, type ProductApi } from './productApi';

/**
 * Linked Confluence pages and who can read them, through Confluence REST v2. Nothing here throws: a page
 * that cannot be read is reported, so the caller can record it as unverified.
 */

export interface IssueConfluenceLinks {
  pageIds: string[];
  links: Array<{ pageId: string; title: string }>;
  warnings: string[];
}

export interface ConfluenceExposure {
  links: ConfluenceLinkExposureSpec[];
  /** pageId -> accounts granted space read access individually. */
  userReaders: Record<string, string[]>;
  warnings: string[];
  unreadPageIds: string[];
  /** Pages with a reader principal that could not be expanded to people. */
  unresolvedPageIds: string[];
}

const MAX_PAGES_SCANNED = 20;
const MAX_PERMISSION_PAGES = 10;
const PAGE_URL = /\/wiki\/(?:spaces\/[^/?#]+\/pages\/(\d+)|pages\/viewpage\.action\?(?:[^#]*&)?pageId=(\d+))/;

function pageIdOf(link: any): string | null {
  const fromUrl = PAGE_URL.exec(link.object?.url ?? '');
  if (fromUrl) return fromUrl[1] ?? fromUrl[2];
  if (link.application?.type !== 'com.atlassian.confluence') return null;
  return /(?:^|&)pageId=(\d+)/.exec(link.globalId ?? '')?.[1] ?? null;
}

export async function scanIssueConfluenceLinks(issueKey: string, api: ProductApi = asUserApi()): Promise<IssueConfluenceLinks> {
  let reply;
  try {
    reply = await jira(api, route`/rest/api/3/issue/${issueKey}/remotelink`);
  } catch (error) {
    return { pageIds: [], links: [], warnings: [`Remote links of ${issueKey} could not be read: ${String(error)}`] };
  }
  if (!reply.ok) return { pageIds: [], links: [], warnings: [`Remote links of ${issueKey} could not be read (${reply.status}).`] };
  const links = new Map<string, string>();
  for (const link of Array.isArray(reply.data) ? reply.data : []) {
    const pageId = pageIdOf(link);
    if (pageId && !links.has(pageId)) links.set(pageId, link.object?.title ?? `Page ${pageId}`);
  }
  return { pageIds: [...links.keys()], links: [...links].map(([pageId, title]) => ({ pageId, title })), warnings: [] };
}

interface SpaceReaders {
  groupIds: string[];
  userIds: string[];
  anonymous: boolean;
  unresolved: boolean;
}

async function spaceReaders(api: ProductApi, spaceId: string): Promise<SpaceReaders> {
  const readers: SpaceReaders = { groupIds: [], userIds: [], anonymous: false, unresolved: false };
  let cursor: string | null = null;
  for (let n = 0; n < MAX_PERMISSION_PAGES; n++) {
    const path = cursor
      ? route`/wiki/api/v2/spaces/${spaceId}/permissions?limit=250&cursor=${cursor}`
      : route`/wiki/api/v2/spaces/${spaceId}/permissions?limit=250`;
    const reply = await confluence(api, path);
    if (!reply.ok) throw new Error(`space permissions answered ${reply.status} ${reply.error}`.trim());
    for (const p of reply.data.results ?? []) {
      if (p.operation?.key !== 'read' || p.operation?.targetType !== 'space') continue;
      const { type, id } = p.principal ?? {};
      if (type === 'anonymous' || id === 'anonymous') readers.anonymous = true;
      else if (type === 'group') readers.groupIds.push(id);
      else if (type === 'user') readers.userIds.push(id);
      else readers.unresolved = true;
    }
    const next: string | undefined = reply.data._links?.next;
    cursor = next ? new URLSearchParams(next.slice(next.indexOf('?') + 1)).get('cursor') : null;
    if (!cursor) return readers;
  }
  readers.unresolved = true;
  return readers;
}

export async function scanConfluencePagesExposure(pageIds: string[], api: ProductApi = asUserApi()): Promise<ConfluenceExposure> {
  const result: ConfluenceExposure = { links: [], userReaders: {}, warnings: [], unreadPageIds: [], unresolvedPageIds: [] };
  const unique = [...new Set(pageIds)];
  for (const skipped of unique.slice(MAX_PAGES_SCANNED)) result.unreadPageIds.push(skipped);
  if (unique.length > MAX_PAGES_SCANNED) result.warnings.push(`Only ${MAX_PAGES_SCANNED} Confluence pages are checked at a time.`);
  const spaces = new Map<string, Promise<SpaceReaders>>();

  for (const pageId of unique.slice(0, MAX_PAGES_SCANNED)) {
    try {
      const page = await confluence(api, route`/wiki/api/v2/pages/${pageId}`);
      if (!page.ok) throw new Error(`page answered ${page.status} ${page.error}`.trim());
      const spaceId = String(page.data.spaceId);
      if (!spaces.has(spaceId)) spaces.set(spaceId, spaceReaders(api, spaceId));
      const readers = await spaces.get(spaceId)!;
      const restriction = await confluence(api, route`/wiki/api/v2/pages/${pageId}/restriction-state`);
      // Without the restriction state the space readers are still an upper bound on the page's viewers.
      const restricted = !restriction.ok || restriction.data.state === 'VIEW_RESTRICTED';

      const named = await fetchGroupsById(api, [...new Set(readers.groupIds)]);
      const groups = named.map((g) => g.name).sort();
      if (readers.unresolved || named.length < new Set(readers.groupIds).size) result.unresolvedPageIds.push(pageId);
      if (restricted) {
        result.warnings.push(
          `Confluence page ${pageId} has viewing restrictions, or the app could not check for them. The app cannot list who is still allowed, so it counts everyone who can read the space. That may be more people than can open the page.`,
        );
      }
      if (readers.userIds.length) result.userReaders[pageId] = [...new Set(readers.userIds)];
      result.links.push({
        pageId,
        title: page.data.title ?? `Page ${pageId}`,
        attachedToConfidentialFlow: false,
        allowedGroups: groups,
        anonymousAccess: readers.anonymous,
        ...(restricted ? { viewersUpperBound: true } : {}),
      });
    } catch (error) {
      result.unreadPageIds.push(pageId);
      result.warnings.push(`Confluence page ${pageId} could not be checked: ${error instanceof Error ? error.message : String(error)}.`);
    }
  }
  if (result.links.length) {
    result.warnings.push('The app may not be able to tell whether people who are not signed in can read linked pages. Please check the anonymous access settings of the space and the site.');
  }
  return result;
}
