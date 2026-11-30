import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BLUEPRINT_IDS, loadBlueprint } from '../src/blueprints';
import { verifyGovernanceModel } from '../src/engine/modelChecker';

const manifest = readFileSync('manifest.yml', 'utf8');
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
const between = (from: string, to: string) => manifest.slice(manifest.indexOf(from), manifest.indexOf(to, manifest.indexOf(from) + from.length));

/** Atlassian requires this of an app with an MCP module from 2027-01-05, which is when judging starts. */
describe('the metadata an app with an MCP module must declare', () => {
  const block = between('\n  rovo:\n', '\n  runtime:');
  const scalar = (name: string) => flat(block.match(new RegExp(`\\n    ${name}:((?:.*)(?:\\n      .*)*)`))?.[1] ?? '').replace(/^"|"$/g, '');
  const keywords = [...(block.split('\n    keywords:\n')[1] ?? '').matchAll(/^ {6}- (.+)$/gm)].map((m) => m[1].replace(/^"|"$/g, ''));

  it('sits under app', () => {
    expect(manifest.indexOf('\n  rovo:\n')).toBeGreaterThan(manifest.indexOf('app:\n'));
    expect(manifest.indexOf('\n  rovo:\n')).toBeLessThan(manifest.indexOf('\nmodules:'));
  });
  it('has a tag of at most 8 characters', () => {
    expect(scalar('tag')).toBe('invar');
  });
  it('has a description of at most 100 characters that claims nothing', () => {
    expect(scalar('description').length).toBeGreaterThan(20);
    expect(scalar('description').length).toBeLessThanOrEqual(100);
    expect(scalar('description')).not.toMatch(/\bprov|complian|certif/i);
  });
  it('has keywords of at most 50 characters together', () => {
    expect(keywords.length).toBeGreaterThanOrEqual(2);
    expect(keywords.join('').length).toBeLessThanOrEqual(50);
  });
});

describe('the four actions Rovo and MCP clients are shown', () => {
  const section = manifest.slice(manifest.indexOf('\n  action:\n'), manifest.indexOf('\n  scheduledTrigger:'));
  const actions = section.split(/^ {4}- key: /m).slice(1).map((text) => {
    const [key, ...rest] = text.split('\n');
    const body = rest.join('\n');
    const inputs = [...(body.split('\n      inputs:\n')[1] ?? '').matchAll(/^ {8}(\w+):\n((?: {10}.*\n?(?: {12}.*\n?)*)+)/gm)].map((m) => ({
      name: m[1],
      required: m[2].match(/^ {10}required: (true|false)$/m)?.[1],
    }));
    return { key, name: body.match(/^ {6}name: "([^"]+)"/m)?.[1], inputs };
  });

  it('keeps the keys the MCP server and Rovo rules name', () => {
    expect(actions.map((a) => a.key)).toEqual(['verify-governance-model', 'trace-escalation-witness', 'synthesize-milp-patch', 'load-regulated-blueprint']);
  });
  it('has plain names', () => {
    expect(actions.map((a) => a.name)).toEqual(['Check workflow rules', 'Show problem steps', 'Suggest a low-cost fix', 'Load an example']);
  });
  it('says for every input whether it is required, and only the example to load is', () => {
    const all = actions.flatMap((a) => a.inputs.map((i) => `${a.key}.${i.name}=${i.required}`));
    expect(all).toEqual([
      'verify-governance-model.model=false',
      'trace-escalation-witness.model=false',
      'trace-escalation-witness.invariant=false',
      'synthesize-milp-patch.model=false',
      'synthesize-milp-patch.includeNaiveComparison=false',
      'load-regulated-blueprint.framework=true',
    ]);
  });
  it('uses plain words in every title and description', () => {
    const shown = [...section.matchAll(/^ +(?:name|title|description):((?:.*)(?:\n {8,}(?!\w+:).*)*)/gm)].map((m) => flat(m[1])).join(' | ');
    expect(shown.length).toBeGreaterThan(300);
    expect(shown).not.toMatch(/blast.radius|synthesi[sz]e|witness|governance|regulated|blueprint|counterexample|invariant ID|framework"/i);
  });
});

describe('example titles', () => {
  it('claim no compliance', () => {
    for (const id of BLUEPRINT_IDS) expect(loadBlueprint(id).title).not.toMatch(/complian/i);
    expect(loadBlueprint('clean').title).toBe('Reference Change Control (no planted mistakes)');
  });
});

/** The title is part of what the record code is made from, so the guide has to follow it. */
describe('the judge guide and the app', () => {
  const guide = readFileSync('JUDGE_TESTING_GUIDE.md', 'utf8');
  it('quotes the clean example record code the app makes', () => {
    const code = verifyGovernanceModel(loadBlueprint('clean')).certificate!.digest;
    expect(guide).toContain(`starts \`${code.slice(0, 8)}\` and ends \`${code.slice(-8)}\``);
  });
  it('quotes the record code of the tested SOX fix', () => {
    expect(guide).toContain('starts `9bcc5a81` and ends `01630072`');
  });
  it('tells an MCP user the address, to turn tools on for every entry, and what the sign-in asks for', () => {
    const uuid = manifest.match(/ari:cloud:ecosystem::app\/([0-9a-f-]{36})/)![1];
    expect(guide).toContain(`https://mcp.atlassian.com/forge/${uuid}`);
    expect(flat(guide)).toContain('turn tools on for **every** Invariant entry');
    expect(guide).toContain('Read, Write, and Search');
    expect(guide).not.toMatch(/not yet been tested/);
    expect(guide).not.toMatch(/console\/install\/|signature=/);
  });
  it('says the tools were tried as they are now named, and to check every switch both ways', () => {
    for (const path of ['JUDGE_TESTING_GUIDE.md', 'README.md', 'SECURITY_AND_PRIVACY.md']) expect(flat(readFileSync(path, 'utf8'))).not.toContain('before the tools were given their present names');
    expect(flat(guide)).toContain('Check that each entry says **Enabled**');
    expect(flat(guide)).toContain('check that each says **Disabled**');
  });
  it('names the tools as the app does', () => {
    for (const name of ['Check workflow rules', 'Show problem steps', 'Suggest a low-cost fix', 'Load an example']) expect(guide).toContain(name);
  });
});
