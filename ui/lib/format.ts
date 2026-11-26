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
