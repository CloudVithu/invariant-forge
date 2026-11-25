import { invoke, view } from '@forge/bridge';
import type { UiResolverKey } from './contract';

/** A resolver's own refusal, with whatever else it said. */
export class ResolverError extends Error {
  constructor(
    message: string,
    readonly response: Record<string, any>,
  ) {
    super(message);
  }
}

const REJECTED = 'Invariant could not reach its backend. Try again; if it keeps failing, reload the page.';

/** Calls a resolver and unwraps its answer. Throws an Error whose message is fit to show. */
export async function call<T extends { ok: true }>(key: UiResolverKey, payload: Record<string, unknown> = {}): Promise<T> {
  let response: any;
  try {
    response = await invoke(key, payload);
  } catch (error) {
    const detail = error instanceof Error && error.message ? ` (${error.message})` : '';
    throw new Error(`${REJECTED}${detail}`);
  }
  if (!response?.ok) throw new ResolverError(response?.error ?? REJECTED, response ?? {});
  return response as T;
}

export async function hostContext(): Promise<{ projectKey: string | null; issueKey: string | null }> {
  try {
    const context = await view.getContext();
    return { projectKey: context?.extension?.project?.key ?? null, issueKey: context?.extension?.issue?.key ?? null };
  } catch {
    return { projectKey: null, issueKey: null };
  }
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
