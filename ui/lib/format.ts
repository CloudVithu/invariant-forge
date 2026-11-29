import { STAND_IN_ACCOUNT_ID } from '../../src/types/governance';
export const shortDigest = (digest: string): string => `${digest.slice(0, 8)}...${digest.slice(-8)}`;

/** Splits a typed list on commas, semicolons and spaces. Undefined when nothing was typed. */
export function parseList(text: string, letterCase: 'upper' | 'keep' = 'keep'): string[] | undefined {
  const parts = text.split(/[\s,;]+/).filter(Boolean).map((p) => (letterCase === 'upper' ? p.toUpperCase() : p));
  return parts.length ? [...new Set(parts)] : undefined;
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function when(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** People are counted apart from the stand-in, from apps and from those listed only as readers of a linked page. */
export function peopleSummary(users: Array<{ accountId: string; kind?: 'app' | 'page-reader' }>): { count: number; noun: string; aside: string } {
  const standIn = users.some((u) => u.accountId === STAND_IN_ACCOUNT_ID);
  const count = users.filter((u) => !u.kind && u.accountId !== STAND_IN_ACCOUNT_ID).length;
  const apps = users.filter((u) => u.kind === 'app').length;
  const readers = users.filter((u) => u.kind === 'page-reader').length;
  const apart = [...(apps ? [plural(apps, 'app')] : []), ...(readers ? [plural(readers, 'page reader')] : [])];
  const parts = [...(standIn ? ['plus a stand-in for other licensed users'] : []), ...(apart.length ? [`${apart.join(' and ')} listed apart`] : [])];
  return { count, noun: count === 1 ? 'person' : 'people', aside: parts.join(apart.length > 1 ? ', with ' : ' and ') };
}
