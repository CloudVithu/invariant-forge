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
vi.mock('@forge/kvs', () => ({
  default: {
    get: async (k: string) => kvsData.get(k),
    set: async (k: string, v: unknown) => void kvsData.set(k, v),
    delete: async (k: string) => void kvsData.delete(k),
    query: () => {
      let prefix = '';
      const builder = {
        where: (_key: string, condition: { prefix: string }) => ((prefix = condition.prefix), builder),
        limit: () => builder,
        cursor: () => builder,
        getMany: async () => ({ results: [...kvsData].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
      };
      return builder;
    },
  },
  WhereConditions: { beginsWith: (prefix: string) => ({ prefix }) },
}));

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
    expect(await verifyAction({}, { principal: { accountId: 'mcp-user' } })).toMatchObject({ ok: true, certified: true });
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

// ---------------------------------------------------------------------------------------------------
// Manifest: scopes and the privacy schedule
// ---------------------------------------------------------------------------------------------------

/**
 * For every REST call the app makes, the scope sets Atlassian accepts, copied from the
 * x-atlassian-oauth2-scopes of the published Jira v3 and Confluence v2 OpenAPI documents.
 */
const ACCEPTED: Record<string, string[][]> = {
  'GET /rest/api/3/user/groups': [['read:jira-user'], ['read:group:jira']],
  'GET /rest/api/3/user': [['read:jira-user'], ['read:application-role:jira', 'read:avatar:jira', 'read:group:jira', 'read:user:jira']],
  'GET /rest/api/3/field': [['read:jira-work'], ['read:avatar:jira', 'read:field-configuration:jira', 'read:field:jira', 'read:project-category:jira', 'read:project:jira']],
  'GET /rest/api/3/group/bulk': [['read:jira-user'], ['read:group:jira']],
  'GET /rest/api/3/group/member': [['manage:jira-configuration'], ['read:avatar:jira', 'read:group:jira', 'read:user:jira']],
  'GET /rest/api/3/issue/{}': [['read:jira-work'], ['read:avatar:jira', 'read:field-configuration:jira', 'read:issue-meta:jira', 'read:issue-security-level:jira', 'read:issue.changelog:jira', 'read:issue.vote:jira', 'read:issue:jira', 'read:status:jira', 'read:user:jira']],
  'GET /rest/api/3/issue/{}/changelog': [['read:jira-work'], ['read:avatar:jira', 'read:issue-meta:jira', 'read:issue.changelog:jira']],
  'GET /rest/api/3/issue/{}/remotelink': [['read:jira-work'], ['read:issue.remote-link:jira', 'read:status:jira']],
  'GET /rest/api/3/issuesecurityschemes/level/member': [['manage:jira-configuration'], ['read:issue-security-level:jira', 'read:issue-security-scheme:jira']],
  'GET /rest/api/3/mypermissions': [['read:jira-work'], ['read:permission:jira']],
  'GET /rest/api/3/myself': [['read:jira-user'], ['read:application-role:jira', 'read:avatar:jira', 'read:group:jira', 'read:user:jira']],
  'GET /rest/api/3/permissionscheme/{}': [['read:jira-work'], ['read:application-role:jira', 'read:avatar:jira', 'read:field:jira', 'read:group:jira', 'read:permission-scheme:jira', 'read:permission:jira', 'read:project-category:jira', 'read:project-role:jira', 'read:project:jira', 'read:user:jira']],
  'GET /rest/api/3/project/search': [['read:jira-work'], ['read:application-role:jira', 'read:avatar:jira', 'read:group:jira', 'read:issue-type-hierarchy:jira', 'read:issue-type:jira', 'read:project-category:jira', 'read:project-version:jira', 'read:project.component:jira', 'read:project.property:jira', 'read:project:jira', 'read:user:jira']],
  'GET /rest/api/3/project/{}': [['read:jira-work'], ['read:application-role:jira', 'read:avatar:jira', 'read:group:jira', 'read:issue-type-hierarchy:jira', 'read:issue-type:jira', 'read:project-category:jira', 'read:project-version:jira', 'read:project.component:jira', 'read:project.property:jira', 'read:project:jira', 'read:user:jira']],
  'GET /rest/api/3/project/{}/permissionscheme': [['read:jira-work'], ['read:application-role:jira', 'read:avatar:jira', 'read:field:jira', 'read:group:jira', 'read:permission-scheme:jira', 'read:permission:jira', 'read:project-category:jira', 'read:project-role:jira', 'read:project:jira', 'read:user:jira']],
  'GET /rest/api/3/project/{}/role': [['read:jira-work'], ['read:project-role:jira']],
  'GET /rest/api/3/project/{}/role/{}': [['read:jira-work'], ['read:avatar:jira', 'read:group:jira', 'read:project-category:jira', 'read:project-role:jira', 'read:project:jira', 'read:user:jira']],
  'GET /rest/api/3/project/{}/securitylevel': [['read:jira-work'], ['read:issue-security-level:jira']],
  'GET /rest/api/3/resolution/search': [['read:jira-work'], ['read:resolution:jira']],
  // Atlassian's OpenAPI file lists no OAuth scope and "Permissions required: None" (read 2026-12-01).
  'GET /rest/api/3/serverInfo': [[]],
  'GET /rest/api/3/role': [['manage:jira-configuration'], ['read:avatar:jira', 'read:group:jira', 'read:project-category:jira', 'read:project-role:jira', 'read:project:jira', 'read:user:jira']],
  'POST /rest/api/3/workflows': [['manage:jira-configuration'], ['read:workflow:jira']],
  'POST /rest/api/3/workflows/create': [['manage:jira-configuration'], ['write:workflow:jira']],
  'GET /rest/api/3/workflows/search': [['manage:jira-configuration'], ['read:workflow:jira']],
  'POST /rest/api/3/workflows/update': [['manage:jira-configuration'], ['write:workflow:jira']],
  'GET /rest/api/3/workflowscheme/project': [['manage:jira-configuration'], ['read:application-role:jira', 'read:avatar:jira', 'read:group:jira', 'read:issue-type:jira', 'read:project-category:jira', 'read:project:jira', 'read:user:jira', 'read:workflow-scheme:jira', 'read:workflow:jira']],
  'GET /wiki/api/v2/pages/{}': [['read:page:confluence']],
  'GET /wiki/api/v2/pages/{}/restriction-state': [['read:page:confluence']],
  'GET /wiki/api/v2/spaces/{}/permissions': [['read:space:confluence']],
};

const manifest = readFileSync(path.resolve(import.meta.dirname, '..', 'manifest.yml'), 'utf8');
const declared = [...manifest.slice(manifest.indexOf('\n  scopes:')).matchAll(/^ {4}- (\S+)$/gm)].map((m) => m[1]);
const SEVEN = ['manage:jira-configuration', 'read:jira-work', 'read:jira-user', 'read:space:confluence', 'read:page:confluence', 'storage:app', 'report:personal-data'];

function liveCalls(): string[] {
  const calls = new Set<string>();
  for (const file of files(root)) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/route`(\/[^`]*)`(\.value)?/g)) {
      // `.value` builds the text of a preview; nothing is requested.
      if (m[2]) continue;
      const method = /method: 'POST'/.test(text.slice(m.index! + m[0].length, m.index! + m[0].length + 60)) ? 'POST' : 'GET';
      calls.add(`${method} ${m[1].split('?')[0].replace(/\$\{[^}]*\}/g, '{}')}`);
    }
  }
  return [...calls].sort();
}

describe('manifest scopes', () => {
  const granted = (alternatives: string[][], scopes: string[]) => alternatives.some((set) => set.every((s) => scopes.includes(s)));
  const sources = files(root).map((f) => code(f)).join('\n');

  it('are exactly the seven minimal ones', () => {
    expect([...declared].sort()).toEqual([...SEVEN].sort());
  });
  it('are documented for every REST call the app makes, with no stale entry', () => {
    expect(liveCalls()).toEqual(Object.keys(ACCEPTED).sort());
    expect(liveCalls().length).toBeGreaterThanOrEqual(26);
  });
  it.each(Object.keys(ACCEPTED))('cover %s', (call) => {
    expect(granted(ACCEPTED[call], declared)).toBe(true);
  });
  it('include nothing unused: dropping any one leaves something uncovered', () => {
    const otherUses: Record<string, RegExp> = { 'storage:app': /from '@forge\/kvs'/, 'report:personal-data': /privacy\.reportPersonalData/ };
    for (const scope of declared) {
      if (scope in otherUses) expect(sources, scope).toMatch(otherUses[scope]);
      else {
        const without = declared.filter((s) => s !== scope);
        expect(Object.keys(ACCEPTED).filter((c) => !granted(ACCEPTED[c], without)), scope).not.toEqual([]);
      }
    }
  });
});

describe('privacy schedule', () => {
  it('runs weekly through the privacy function', () => {
    expect(manifest).toMatch(/scheduledTrigger:\n {4}- key: invariant-privacy-cycle\n {6}function: privacy-fn\n {6}interval: week/);
    expect(manifest).toMatch(/- key: privacy-fn\n {6}handler: index\.privacyHandler/);
  });
  it('has an exported function behind every handler', async () => {
    const index = (await import('../src/index')) as Record<string, unknown>;
    const handlers = [...manifest.matchAll(/handler: index\.(\w+)/g)].map((m) => m[1]);
    expect(handlers).toContain('privacyHandler');
    for (const name of handlers) expect(index[name], name).toBeDefined();
  });
  it('logs counts only, never an account', async () => {
    const { privacyHandler } = await import('../src/index');
    const { privacy } = await import('@forge/api');
    kvsData.set('working-model:person-to-hide', { framework: 'SOX_404', users: [] });
    kvsData.delete('privacy:registry');
    const report = vi.spyOn(privacy, 'reportPersonalData').mockResolvedValue([{ accountId: 'person-to-hide', status: 'closed' }]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await privacyHandler();
      expect(report).toHaveBeenCalled();
      expect(log.mock.calls.join()).toMatch(/\[privacy\]/);
      expect(log.mock.calls.join()).not.toContain('person-to-hide');
      expect(kvsData.has('working-model:person-to-hide')).toBe(false);
    } finally {
      report.mockRestore();
      log.mockRestore();
    }
  });
});
