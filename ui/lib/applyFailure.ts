/** What to tell the user after a failed apply. A live apply that broke off midway may still have taken effect. */
export function applyFailure(live: boolean, response: Record<string, unknown> | null, message: string): string {
  if (!live) return message;
  if (response?.appliedLive === false) return `Jira was not changed. ${message}`;
  return `The change may or may not have reached Jira. Scan again before retrying. ${message}`;
}
