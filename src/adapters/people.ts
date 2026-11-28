/** Who counts as external. The live scan and the runtime gate must judge a person the same way. */

export const DEFAULT_CONTRACTOR_PATTERN = /contractor|vendor|external|partner|outsourc|guest/i;
/** The words in that pattern which somebody chose on purpose. 'guest' also names Atlassian's own groups. */
const DELIBERATE_EXTERNAL = /contractor|vendor|external|partner|outsourc/i;
/** Site and Jira administrator groups, recognised by name. */
const ADMIN_GROUP = /^(administrators|site-admins|org-admins|system-administrators|jira-(admins|administrators)(-.+)?)$/i;

/** Something marks these groups external, and nothing but the word 'guest' does. */
export function matchesOnlyGuest(groups: string[], pattern: RegExp): boolean {
  const matched = groups.filter((g) => pattern.test(g));
  return matched.length > 0 && !matched.some((g) => DELIBERATE_EXTERNAL.test(g));
}

export const isAdminGroup = (name: string, pattern: RegExp): boolean => ADMIN_GROUP.test(name) && !pattern.test(name);

/** `administrator` may only be set for somebody whose match is guest-only, under the default pattern. */
export const isExternalPerson = (person: { groups: string[]; customer: boolean; administrator: boolean }, pattern: RegExp): boolean =>
  person.customer || (!person.administrator && person.groups.some((g) => pattern.test(g)));
