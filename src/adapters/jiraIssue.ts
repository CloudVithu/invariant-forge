import type { IssueHistory, StatusChange } from '../services/changelogSod';
import { jira, required, route, asUserApi, type ProductApi } from './productApi';

const MAX_CHANGELOG_PAGES = 20;

function statusChangesOf(histories: any[]): StatusChange[] {
  const ordered = [...histories].sort((a, b) => String(a.created).localeCompare(String(b.created)) || Number(a.id) - Number(b.id));
  return ordered.flatMap((h) =>
    (h.items ?? [])
      .filter((i: any) => (i.fieldId ?? i.field) === 'status' && i.from && i.to)
      .map((i: any) => ({
        authorAccountId: h.author?.accountId ?? '',
        authorDisplayName: h.author?.displayName ?? h.author?.accountId ?? 'unknown',
        fromStatusId: String(i.from),
        toStatusId: String(i.to),
        at: String(h.created),
      })),
  );
}

/** One issue's status history. Throws when the issue cannot be read; flags a history it could not finish. */
export async function loadIssueHistory(issueKey: string, api: ProductApi = asUserApi()): Promise<IssueHistory> {
  const issue = required(await jira(api, route`/rest/api/3/issue/${issueKey}?expand=changelog&fields=creator,status`), `work item ${issueKey}`);
  let histories: any[] = issue.changelog?.histories ?? [];
  const total: number = issue.changelog?.total ?? histories.length;
  let complete = histories.length >= total;
  if (!complete) {
    histories = [];
    for (let page = 0; page < MAX_CHANGELOG_PAGES && !complete; page++) {
      const data = required(
        await jira(api, route`/rest/api/3/issue/${issueKey}/changelog?startAt=${String(histories.length)}&maxResults=100`),
        `the history of ${issueKey}`,
      );
      const values: any[] = data.values ?? [];
      histories.push(...values);
      complete = data.isLast === true || histories.length >= total;
      if (values.length === 0) break;
    }
  }
  return {
    creatorAccountId: issue.fields?.creator?.accountId ?? null,
    statusId: issue.fields?.status?.id ?? null,
    statusChanges: statusChangesOf(histories),
    complete,
  };
}
