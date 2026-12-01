import type { ConfluenceLinkExposureSpec } from '../types/governance';
import { fetchGroupsById } from './jiraDirectory';
import { asUserApi, confluence, jira, route, type ProductApi } from './productApi';

/**
 * Linked Confluence pages and who can read them, through Confluence REST v2. Nothing here throws: a page
 * that cannot be read is reported, so the caller can record it as unverified.
 */

/** A link that looks like Confluence but was not read, listed so it is never mistaken for no link at all. */
export interface UncheckedLink {
  key: string;
  title: string;
  reason: string;
}

export interface IssueConfluenceLinks {
  pageIds: string[];
  links: Array<{ pageId: string; title: string }>;
  unchecked: UncheckedLink[];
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
const PAGE_PATH = /^\/wiki\/spaces\/[^/]+\/pages\/(\d+)(?:\/|$)/;
const VIEW_PAGE_PATH = /^\/wiki\/pages\/viewpage\.action$/;
const SHORT_PATH = /^\/wiki\/x\/([^/]*)\/?$/;

const ANOTHER_SITE = 'This link is for another site, so the app did not check it.';
const NO_PAGE = 'The app could not tell which page this link opens, so it did not check who can read it.';
const SITE_UNKNOWN = 'The app could not confirm that this link is for your site, so it did not check it.';

function parseUrl(value: unknown): URL | null {
  try {
    return new URL(String(value));
  } catch {
    return null;
  }
}

/**
 * The page number inside a /wiki/x/ short link: the number's bytes, lowest first, in base64 with "/" written
 * "-", "+" written "_" and the trailing "A"s dropped. Atlassian publishes this for Server and Data Center;
 * on Cloud we have compared it with one real page.
 */
function pageIdFromShortCode(code: string): string | null {
  if (!/^[A-Za-z0-9_-]{1,11}$/.test(code)) return null;
  const base64 = `${code.replace(/-/g, '/').replace(/_/g, '+').padEnd(11, 'A')}=`;
  const id = Buffer.from(base64, 'base64').readBigUInt64LE();
  return id > 0n ? id.toString() : null;
}

function pageIdFromAddress(url: URL): string | null {
  if (VIEW_PAGE_PATH.test(url.pathname)) return /^\d+$/.exec(url.searchParams.get('pageId') ?? '')?.[0] ?? null;
  const short = SHORT_PATH.exec(url.pathname);
  if (short) return pageIdFromShortCode(short[1]);
  return PAGE_PATH.exec(url.pathname)?.[1] ?? null;
}

const isPageShaped = (url: URL) => [VIEW_PAGE_PATH, SHORT_PATH, PAGE_PATH].some((shape) => shape.test(url.pathname));
const UNDER_WIKI = /^\/wiki\//;

const fromConfluence = (link: any) => link.application?.type === 'com.atlassian.confluence';

/** Wide enough to need the site's address. */
const mayBeConfluence = (link: any, url: URL | null) => fromConfluence(link) || (url !== null && UNDER_WIKI.test(url.pathname));

/** Certain enough to list when it is not on this site: plenty of other websites have /wiki/ addresses. */
const isConfluenceElsewhere = (link: any, url: URL | null) =>
  fromConfluence(link) || (url !== null && (isPageShaped(url) || (url.hostname.endsWith('.atlassian.net') && UNDER_WIKI.test(url.pathname))));

/** The host names this site answers to, or none when Jira does not say. */
async function siteHosts(api: ProductApi): Promise<string[]> {
  try {
    const reply = await jira(api, route`/rest/api/3/serverInfo`);
    if (!reply.ok) return [];
    return [reply.data?.baseUrl, reply.data?.displayUrl, reply.data?.displayUrlConfluence].flatMap((address) => parseUrl(address)?.host || []);
  } catch {
    return [];
  }
}

export async function scanIssueConfluenceLinks(issueKey: string, api: ProductApi = asUserApi()): Promise<IssueConfluenceLinks> {
  const failed = (why: string): IssueConfluenceLinks => ({ pageIds: [], links: [], unchecked: [], warnings: [why] });
  let reply;
  try {
    reply = await jira(api, route`/rest/api/3/issue/${issueKey}/remotelink`);
  } catch (error) {
    return failed(`Remote links of ${issueKey} could not be read: ${String(error)}`);
  }
  if (!reply.ok) return failed(`Remote links of ${issueKey} could not be read (${reply.status}).`);

  const found = (Array.isArray(reply.data) ? reply.data : [])
    .map((link: any, index: number) => ({ link, index, url: parseUrl(link.object?.url) }))
    .filter(({ link, url }) => mayBeConfluence(link, url));
  const hosts = found.length ? await siteHosts(api) : [];

  const links = new Map<string, string>();
  const unchecked: UncheckedLink[] = [];
  for (const { link, index, url } of found) {
    // A page number means nothing without its site: another site's page 5 is not this site's page 5.
    const ownSite = url !== null && hosts.includes(url.host);
    if (!ownSite && !isConfluenceElsewhere(link, url)) continue;
    const fromGlobalId = fromConfluence(link) ? /(?:^|&)pageId=(\d+)/.exec(link.globalId ?? '')?.[1] : undefined;
    const pageId = ownSite ? (pageIdFromAddress(url) ?? fromGlobalId) : undefined;
    if (pageId) {
      if (!links.has(pageId)) links.set(pageId, link.object?.title ?? `Page ${pageId}`);
      continue;
    }
    unchecked.push({
      key: `link:${link.id ?? index}`,
      title: link.object?.title ?? 'Confluence link',
      reason: !hosts.length ? SITE_UNKNOWN : ownSite ? NO_PAGE : ANOTHER_SITE,
    });
  }
  return { pageIds: [...links.keys()], links: [...links].map(([pageId, title]) => ({ pageId, title })), unchecked, warnings: [] };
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
