import { copyFileSync } from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';

/** Puts the third-party licence notices next to the built screen, since the bundled code asks for them to travel with it. */
export const noticesPlugin = (outDir: string): Plugin => ({
  name: 'third-party-notices',
  apply: 'build',
  closeBundle() {
    copyFileSync('THIRD_PARTY_NOTICES.txt', path.join(path.resolve(outDir), 'THIRD_PARTY_NOTICES.txt'));
  },
});
