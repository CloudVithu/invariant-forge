import type { ProductApi, ProductResponse } from '../src/adapters/productApi';

export interface MockCall {
  product: 'jira' | 'confluence';
  method: string;
  path: string;
  body?: any;
}

type Reply = { status?: number; body?: unknown } | ((call: MockCall, url: URL) => { status?: number; body?: unknown });

/**
 * Keys are "METHOD /pathname". An unregistered request answers 404, so a typo in a path cannot pass.
 */
export function mockApi(routes: Record<string, Reply>): ProductApi & { calls: MockCall[] } {
  const calls: MockCall[] = [];
  const handle = (product: MockCall['product']) => async (route: { value: string }, init?: { method?: string; body?: unknown }): Promise<ProductResponse> => {
    if (typeof route === 'string' || typeof route?.value !== 'string') throw new Error('request path was not built with route``');
    const method = init?.method ?? 'GET';
    const call: MockCall = { product, method, path: route.value, body: init?.body ? JSON.parse(init.body as string) : undefined };
    calls.push(call);
    const url = new URL(route.value, 'https://site.invalid');
    const reply = routes[`${method} ${url.pathname}`];
    const { status = 200, body = {} } = reply === undefined ? { status: 404, body: { errorMessages: ['not mocked'] } } : typeof reply === 'function' ? reply(call, url) : reply;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      json: async () => structuredClone(body),
      text: async () => JSON.stringify(body),
    };
  };
  return { calls, requestJira: handle('jira'), requestConfluence: handle('confluence') } as ProductApi & { calls: MockCall[] };
}

export const page = <T,>(values: T[], url?: URL) => {
  const startAt = Number(url?.searchParams.get('startAt') ?? 0);
  const maxResults = Number(url?.searchParams.get('maxResults') ?? 50);
  const slice = values.slice(startAt, startAt + maxResults);
  return { body: { values: slice, startAt, maxResults, total: values.length, isLast: startAt + slice.length >= values.length } };
};
