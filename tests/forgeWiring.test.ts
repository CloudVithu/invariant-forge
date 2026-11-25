import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const kvsData = new Map<string, unknown>();
const userRequests: string[] = [];
let myself: () => unknown = () => ({ status: 401 });
vi.mock('@forge/api', async (original) => {
  const actual = (await original()) as any;
  const reply = (r: any) => ({ ok: (r.status ?? 200) < 300, status: r.status ?? 200, headers: { get: () => null }, json: async () => r.body, text: async () => JSON.stringify(r.body ?? {}) });
  const asUser = () => ({
    requestJira: async (path: { value: string }) => {
      userRequests.push(path.value);
      return reply(myself());
    },
  });
  const asApp = () => ({ requestJira: async () => reply({ status: 404 }) });
  return { ...actual, default: { ...actual.default, asUser, asApp } };
});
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

describe('validator actor resolution', () => {
  const event = { issue: { key: 'ACT-1' }, transition: { from: { id: 'review' }, to: { id: 'approved' } } };
  const needsConsent = () => {
    throw Object.assign(new Error('Authentication Required'), { name: 'NEEDS_AUTHENTICATION_ERR' });
  };
  const decide = async (e: object, context?: object) => {
    const { validatorHandler } = await import('../src/index');
    userRequests.length = 0;
    return validatorHandler(e as any, context as any);
  };
  beforeAll(async () => {
    const { loadBlueprint } = await import('../src/blueprints');
    kvsData.set('live-model:ACT', { ...loadBlueprint('clean'), projects: [{ ...loadBlueprint('clean').projects[0], projectKey: 'ACT' }] });
  });

  it('asks Jira who is acting, once, when neither the context nor the event says', async () => {
    myself = () => ({ body: { accountId: 'cln-aut-1' } });
    // A change author may not approve, and is recognised as a person in the model.
    const r = await decide(event);
    expect(userRequests).toEqual(['/rest/api/3/myself']);
    expect(r.errorMessage).not.toMatch(/did not identify the acting user/);
  });
  it.each([
    ['the context names the actor', event, { principal: { accountId: 'cln-apr-1' } }],
    ['the event names the actor', { ...event, user: { accountId: 'cln-apr-1' } }, undefined],
  ])('asks nothing when %s', async (_what, e, context) => {
    myself = () => ({ body: { accountId: 'someone-else' } });
    const r = await decide(e, context);
    expect(userRequests).toEqual([]);
    expect(r.errorMessage ?? '').not.toMatch(/not part of the verified governance model/);
  });
  it.each([
    ['is refused', () => ({ status: 401 })],
    ['carries no account', () => ({ body: {} })],
    ['carries a malformed account', () => ({ body: { accountId: 42 } })],
    ['throws for missing consent', needsConsent],
  ])('fails closed when the lookup %s', async (_what, answer) => {
    myself = answer;
    expect(await decide(event)).toMatchObject({ result: false, errorMessage: expect.stringMatching(/did not identify the acting user/) });
    expect(userRequests).toEqual(['/rest/api/3/myself']);
  });
});

describe('user consent', () => {
  const needsConsent = () => {
    throw Object.assign(new Error('Authentication Required'), { name: 'NEEDS_AUTHENTICATION_ERR' });
  };
  const call = async (functionKey: string, payload = {}) => {
    const { uiHandler } = await import('../src/index');
    return uiHandler({ call: { functionKey, payload }, context: {} } as any, { principal: { accountId: 'consent-user' } } as any);
  };
  // Forge shows its consent screen only when this error leaves the resolver.
  it.each([['getBootstrapState', {}], ['selectModelSource', { source: 'live' }], ['getIssueCompliancePanel', { issueKey: 'ACT-1' }]])(
    'lets the missing-consent error out of %s',
    async (key, payload) => {
      myself = needsConsent;
      await expect(call(key, payload)).rejects.toMatchObject({ name: 'NEEDS_AUTHENTICATION_ERR' });
    },
  );
  it('still answers other failures with an error object', async () => {
    myself = () => ({ status: 500 });
    expect(await call('getIssueCompliancePanel', { issueKey: 'ACT-1' })).toMatchObject({ ok: false });
    expect(await call('getBootstrapState')).toMatchObject({ ok: true, caller: { isJiraAdmin: false } });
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
