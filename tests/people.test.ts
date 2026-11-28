import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTRACTOR_PATTERN, isAdminGroup, isExternalPerson, matchesOnlyGuest } from '../src/adapters/people';

const P = DEFAULT_CONTRACTOR_PATTERN;

describe('who counts as external', () => {
  it('knows a guest-only match from a deliberate one', () => {
    expect(matchesOnlyGuest(['jira-guests-acme', 'devs'], P)).toBe(true);
    expect(matchesOnlyGuest(['jira-guests-acme', 'vendor-engineers'], P)).toBe(false);
    expect(matchesOnlyGuest(['external-guests'], P)).toBe(false);
    expect(matchesOnlyGuest(['devs'], P)).toBe(false);
  });
  it('recognises administrator groups by exact shape', () => {
    for (const g of ['administrators', 'site-admins', 'org-admins', 'jira-admins', 'jira-admins-acme', 'jira-administrators', 'system-administrators']) expect(isAdminGroup(g, P), g).toBe(true);
    for (const g of ['my-jira-admins-fans', 'confluence-admins-acme', 'jira-admins-guests', 'vendor-administrators']) expect(isAdminGroup(g, P), g).toBe(false);
  });
  it('keeps a customer external whatever else is true', () => {
    expect(isExternalPerson({ groups: [], customer: true, administrator: true }, P)).toBe(true);
    expect(isExternalPerson({ groups: ['jira-guests-a'], customer: false, administrator: true }, P)).toBe(false);
    expect(isExternalPerson({ groups: ['jira-guests-a'], customer: false, administrator: false }, P)).toBe(true);
  });
});
