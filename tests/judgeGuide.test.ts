import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/** A judge follows the guide word for word, so each name it puts in bold must be one the screen really shows. */
const guide = readFileSync('JUDGE_TESTING_GUIDE.md', 'utf8');
const flat = (text: string) => text.replace(/\s+/g, ' ');

const sourceText = (dir: string): string =>
  readdirSync(dir)
    .flatMap((name) => {
      const full = path.join(dir, name);
      return statSync(full).isDirectory() ? [sourceText(full)] : /\.(ts|tsx)$/.test(name) ? [readFileSync(full, 'utf8')] : [];
    })
    .join('\n');
const appText = flat(`${sourceText('ui')}\n${sourceText('src')}\n${readFileSync('manifest.yml', 'utf8')}`);

/** Names of things in this app's own screens and Jira entries. */
const APP_LABELS = [
  'SOX 404',
  'Workflow deadlock',
  'Problems, step by step',
  'Suggested fix',
  'Test the fix on a copy',
  'Undo the test changes',
  'Certificate and controls',
  'Notes about this check',
  'Related controls',
  'Live site',
  'Project keys (optional)',
  'Confluence page IDs (optional)',
  'Scan live Jira + Confluence',
  'Saved this scan for',
  'Approval gate',
  'Approval gate mode',
  'Enforce-closed',
  'Audit-open',
  'Check again',
  'Unverified',
  'Invariant approval gate',
  'Invariant approval check',
  'Invariant workflow checker',
  'Blocked: prior submitter or creator',
  'Not assessed',
];

/** Names of things in Jira, Confluence and Rovo that the guide tells the judge to click, taken from real screens. */
const OTHER_LABELS = [
  'Marketplace apps',
  'Spaces',
  'Space templates',
  'Kanban',
  'Use template',
  'Name your space',
  'How your space is managed',
  'Company-managed',
  'Key',
  'Next',
  "I'll do this later",
  'Edit workflow',
  'Add status',
  'Add Transition',
  'From statuses',
  'To status',
  'Create',
  'Allow transitions from any status',
  'Update workflow',
  'Workflow updated',
  'Close',
  'Validate details',
  'Select',
  'Add',
  '+ Create',
  'Task',
  'In Progress',
  'Submit for approval',
  'Approve',
  'Publish',
  'Add web link',
  'Ask Rovo',
  'Space settings',
  'People',
  'Add people',
  'Member',
];

describe('the judge guide', () => {
  it.each(APP_LABELS)('names "%s", which the app shows', (label) => {
    expect(flat(guide), 'in the guide').toContain(`**${label}**`);
    expect(appText, 'in the app').toContain(label);
  });

  it.each(OTHER_LABELS)('names "%s" in bold where it tells the judge to use it', (label) => {
    expect(flat(guide)).toContain(`**${label}**`);
  });

  it('says how to reach Jira, the workflow editor and the app again', () => {
    expect(guide).toContain('https://YOUR-SITE.atlassian.net`');
    expect(guide).toContain('/plugins/servlet/project-config/IGT/workflows');
    expect(flat(guide)).toContain('You do not need to refresh');
  });

  it('warns about what is already selected, where the undo bar is, and what stays the same', () => {
    expect(flat(guide)).toContain('is selected when the app first opens');
    expect(flat(guide)).toContain('in the yellow bar at the top of the page');
    expect(flat(guide)).toContain('The problem count stays the same');
  });

  it('uses only plain characters', () => {
    expect(guide).toMatch(/^[\x09\x0a\x20-\x7e]*$/);
  });
});
