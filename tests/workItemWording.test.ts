import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { selfHint } from '../ui/lib/stateSummary';

/** Jira calls an issue a work item now, so the app does too wherever the person reading it sees the word. */
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full) : /\.(ts|tsx)$/.test(name) ? [full] : [];
  });

/** Text between quotes or in a page element, with comments left out. */
function visibleText(file: string): string[] {
  const out: string[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (/^\s*(\/\/|\/\*|\*)/.test(line)) continue;
    for (const m of line.matchAll(/(['"`])((?:\\.|(?!\1).)*)\1/g)) out.push(m[2]);
    for (const m of line.matchAll(/>([^<>{}]*)</g)) out.push(m[1]);
  }
  return out;
}

// Jira's own names for settings are left as they are: "issue security" and "issue types".
const OLD_WORD = /\b(?:an?|the|this|same|every|one|confidential|active|of|that)\s+issues?\b(?!\s+(?:security|types?))|\bissues? (?:key|creation|history)\b|\bissues (?:can|are)\b|\bissue \$\{/i;

describe('wording', () => {
  it('says work item, not issue, wherever a person reads it', () => {
    const found = [...files('ui'), ...files('src')].flatMap((file) => visibleText(file).filter((text) => OLD_WORD.test(text)).map((text) => `${file}: ${text.slice(0, 90)}`));
    expect(found).toEqual([]);
  });

  it('explains the hint under the state table in plain words', () => {
    expect(selfHint('Dana Petrov')).toBe('"self" means Dana Petrov. "Submitted" and "Approved" show whether Dana Petrov has done those steps.');
  });

  it('shows that hint, and not the old one', () => {
    const animator = readFileSync('ui/admin/Animator.tsx', 'utf8');
    expect(animator).toContain('selfHint(candidate)');
    expect(animator).not.toContain('follow ');
  });
});
