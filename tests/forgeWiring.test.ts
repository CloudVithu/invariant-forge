import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const kvsData = new Map<string, unknown>();
vi.mock('@forge/kvs', () => ({ default: { get: async (k: string) => kvsData.get(k), set: async (k: string, v: unknown) => void kvsData.set(k, v) } }));

describe('src/index.ts', () => {
  it('resolves the caller from either context shape, preferring the principal', async () => {
    const { callerOf } = await import('../src/index');
    expect(callerOf({ principal: { accountId: 'p' } })).toBe('p');
    expect(callerOf({ accountId: 'a' })).toBe('a');
    expect(callerOf({ principal: { accountId: 'p' }, accountId: 'a' })).toBe('p');
    expect(callerOf({ principal: {} })).toBeNull();
    expect(callerOf(undefined)).toBeNull();
  });
  it('serves Rovo actions for both agent and MCP style contexts', async () => {
    const { blueprintAction, verifyAction } = await import('../src/index');
    expect(await blueprintAction({ framework: 'clean' }, { accountId: 'mcp-user' })).toMatchObject({ ok: true });
    expect(await verifyAction({}, { principal: { accountId: 'mcp-user' } })).toMatchObject({ ok: true, compliant: true });
  });
  it('fails closed in the validator and reads the actor from the invocation context', async () => {
    const { validatorHandler } = await import('../src/index');
    const event = { issue: { key: 'ZZ-1' }, transition: { from: { id: '1' }, to: { id: '2' } } };
    expect(await validatorHandler(event, { principal: { accountId: 'u' } })).toMatchObject({ result: false, errorMessage: expect.stringMatching(/administrator/i) });
  });
});

const root = path.resolve(import.meta.dirname, '..', 'src');
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []));
const code = (file: string) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('REST call hygiene across src/', () => {
  const sources = files(root).map((f) => ({ file: path.relative(root, f), text: code(f) }));

  it('actually scans the adapters', () => {
    expect(sources.map((s) => s.file)).toEqual(expect.arrayContaining(['adapters/jiraScan.ts', 'adapters/confluenceAdapter.ts', 'adapters/jiraPatch.ts']));
    expect(sources.flatMap((s) => [...s.text.matchAll(/route`\/(rest|wiki)\//g)]).length).toBeGreaterThan(20);
  });
  it.each(['/rest/api/3/applicationrole', '/rest/api/3/workflow/search', '/rest/api/3/search'])('never mentions %s', (forbidden) => {
    expect(sources.filter((s) => s.text.includes(forbidden)).map((s) => s.file)).toEqual([]);
  });
  it('writes every REST path inside a route template', () => {
    const bare = sources.flatMap((s) =>
      [...s.text.matchAll(/(.{0,6})(\/(?:rest\/(?:api|agile|servicedeskapi)|wiki\/(?:api|rest))\/)/g)].filter((m) => !m[1].endsWith('route`')).map((m) => `${s.file}: ...${m[1]}${m[2]}`),
    );
    expect(bare).toEqual([]);
  });
  it('never builds a route that bypasses escaping', () => {
    expect(sources.filter((s) => /assumeTrustedRoute|routeFromAbsolute/.test(s.text)).map((s) => s.file)).toEqual([]);
  });
  it('reaches Jira and Confluence only through the ProductApi seam', () => {
    const direct = sources.filter((s) => /\.as(User|App)\(\)/.test(s.text)).map((s) => s.file);
    expect(direct).toEqual(['adapters/productApi.ts']);
  });
  it('uses no global fetch', () => {
    expect(sources.filter((s) => /(?<![.\w])fetch\(/.test(s.text)).map((s) => s.file)).toEqual([]);
  });
});
