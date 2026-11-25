import api, { route, type Route } from '@forge/api';

/** The slice of a Forge product response the adapters read. */
export interface ProductResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<any>;
  text(): Promise<string>;
}

export interface ProductRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
}

/** Injected into every adapter. Paths must come from the `route` tag, which escapes interpolations. */
export interface ProductApi {
  requestJira(path: Route, init?: ProductRequest): Promise<ProductResponse>;
  requestConfluence(path: Route, init?: ProductRequest): Promise<ProductResponse>;
}

/** Calls made with the signed-in user's own permissions. */
export function asUserApi(): ProductApi {
  return {
    requestJira: (path, init) => api.asUser().requestJira(path, init),
    requestConfluence: (path, init) => api.asUser().requestConfluence(path, init),
  };
}

/** Calls made as the app. Only for system triggers such as the workflow validator. */
export function asAppApi(): ProductApi {
  return {
    requestJira: (path, init) => api.asApp().requestJira(path, init),
    requestConfluence: (path, init) => api.asApp().requestConfluence(path, init),
  };
}

export class ProductError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const MAX_RETRY_WAIT_MS = 2000;
const JSON_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json' };

/** Best readable explanation of a failed response, without ever throwing. */
async function explain(response: ProductResponse): Promise<string> {
  try {
    const text = await response.text();
    try {
      const body = JSON.parse(text);
      const messages = [...(body.errorMessages ?? []), ...Object.values(body.errors ?? {}).map((e: any) => e?.message ?? e), body.message].filter(Boolean);
      if (messages.length) return messages.join('; ').slice(0, 600);
    } catch {
      // Not JSON; fall through to the raw text.
    }
    return text.slice(0, 600);
  } catch {
    return '';
  }
}

export interface Reply {
  ok: boolean;
  status: number;
  data: any;
  error: string;
}

/** Forge shows its consent screen when this error leaves a resolver, so it must not be turned into a reply. */
export const needsConsent = (error: unknown): boolean => error instanceof Error && error.name === 'NEEDS_AUTHENTICATION_ERR';

/**
 * One request with a single bounded retry on rate limiting. Throws only when the user has yet to let the
 * app act in Jira. Confluence is optional, so there the same error is an ordinary failed reply.
 */
export async function send(api: ProductApi, product: 'jira' | 'confluence', path: Route, init: ProductRequest = {}): Promise<Reply> {
  try {
    const request = () =>
      (product === 'jira' ? api.requestJira.bind(api) : api.requestConfluence.bind(api))(path, { ...init, headers: JSON_HEADERS });
    let response = await request();
    if (response.status === 429) {
      const seconds = Number(response.headers.get('Retry-After') ?? '1');
      await new Promise((done) => setTimeout(done, Math.min(MAX_RETRY_WAIT_MS, Math.max(0, seconds || 1) * 1000)));
      response = await request();
    }
    if (!response.ok) return { ok: false, status: response.status, data: null, error: await explain(response) };
    const data = response.status === 204 ? null : await response.json();
    return { ok: true, status: response.status, data, error: '' };
  } catch (error) {
    if (product === 'jira' && needsConsent(error)) throw error;
    return { ok: false, status: 0, data: null, error: error instanceof Error ? error.message : String(error) };
  }
}

export const jira = (api: ProductApi, path: Route, init?: ProductRequest) => send(api, 'jira', path, init);
export const confluence = (api: ProductApi, path: Route, init?: ProductRequest) => send(api, 'confluence', path, init);

export function required(reply: Reply, what: string): any {
  if (!reply.ok) throw new ProductError(`Could not read ${what} (${reply.status}): ${reply.error || 'no detail'}`, reply.status);
  return reply.data;
}

/** Runs `worker` over `items` with bounded concurrency, preserving order. */
export async function mapLimit<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await worker(items[index]);
      }
    }),
  );
  return results;
}

export { route };
