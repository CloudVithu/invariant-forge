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

/** People are counted apart from apps and from those listed only as readers of a linked page. */
export function peopleSummary(users: Array<{ kind?: 'app' | 'page-reader' }>): { count: number; noun: string; aside: string } {
  const count = users.filter((u) => !u.kind).length;
  const apps = users.filter((u) => u.kind === 'app').length;
  const readers = users.length - count - apps;
  const parts = [...(apps ? [plural(apps, 'app')] : []), ...(readers ? [plural(readers, 'page reader')] : [])];
  return { count, noun: count === 1 ? 'principal' : 'principals', aside: parts.length ? `${parts.join(' and ')} listed apart` : '' };
}
