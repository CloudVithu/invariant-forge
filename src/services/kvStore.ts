import { gunzipSync, gzipSync } from 'node:zlib';
import type { ModelStore } from './actions';

/**
 * Forge KVS values are capped (240 KiB). Governance models of real sites can exceed that as JSON, and
 * compress very well, so large values are stored gzipped and expanded transparently.
 */

export interface RawKvs {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<unknown>;
  delete(key: string): Promise<unknown>;
  listKeys?(prefix: string): Promise<string[]>;
}

const COMPRESS_ABOVE = 150_000;
const KVS_LIMIT = 235_000;
const MARKER = '__invariantGzip';

export function createKvStore(raw: RawKvs): ModelStore {
  return {
    delete: async (key) => void (await raw.delete(key)),
    ...(raw.listKeys ? { listKeys: (prefix: string) => raw.listKeys!(prefix) } : {}),
    async get<T>(key: string): Promise<T | undefined> {
      const value = (await raw.get(key)) as any;
      if (value && typeof value === 'object' && typeof value[MARKER] === 'string') {
        return JSON.parse(gunzipSync(Buffer.from(value[MARKER], 'base64')).toString('utf8')) as T;
      }
      return (value ?? undefined) as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      const json = JSON.stringify(value);
      if (Buffer.byteLength(json) <= COMPRESS_ABOVE) {
        await raw.set(key, value);
        return;
      }
      const packed = gzipSync(json).toString('base64');
      if (packed.length > KVS_LIMIT) {
        throw new Error('This model is too large to store, even compressed. Scan fewer projects at a time.');
      }
      await raw.set(key, { [MARKER]: packed });
    },
  };
}
