import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** The screens bundle open-source code, and each licence asks for its notice to travel with it. */
const notices = readFileSync('THIRD_PARTY_NOTICES.txt', 'utf8');
const version = (name: string): string => JSON.parse(readFileSync(`node_modules/${name}/package.json`, 'utf8')).version;

/** What the built screens contain, read from their source maps on 2026-12-02. */
const BUNDLED = ['react', 'react-dom', 'lodash', 'tslib', 'iframe-resizer'];

describe('third-party notices', () => {
  it.each(BUNDLED)('name %s at the installed version', (name) => {
    expect(notices).toContain(`${name} ${version(name)}`);
  });

  it.each([
    ['Meta Platforms, Inc. and affiliates', 2],
    ['OpenJS Foundation and other contributors', 1],
    ['Microsoft Corporation', 1],
    ['David J. Bradshaw', 2],
  ])('carry the copyright of %s', (holder, atLeast) => {
    expect(notices.split(holder).length - 1).toBeGreaterThanOrEqual(atLeast);
  });

  it('copy each licence text from the installed package', () => {
    for (const file of ['react/LICENSE', 'react-dom/LICENSE', 'lodash/LICENSE', 'tslib/LICENSE.txt']) {
      expect(notices, file).toContain(readFileSync(`node_modules/${file}`, 'utf8').replace(/\r\n/g, '\n').trim());
    }
  });

  it('say plainly that iframe-resizer ships no licence file', () => {
    expect(notices).toContain('This package contains no licence file.');
  });

  it('are copied into both built screens by the build', () => {
    for (const config of ['vite.admin.config.ts', 'vite.panel.config.ts']) {
      expect(readFileSync(config, 'utf8'), config).toMatch(/plugins: \[noticesPlugin\('static\/(admin|panel)-ui'\)\]/);
    }
    expect(readFileSync('vite.notices.ts', 'utf8')).toContain("copyFileSync('THIRD_PARTY_NOTICES.txt'");
    expect(existsSync('ui/public/THIRD_PARTY_NOTICES.txt'), 'one source file only').toBe(false);
  });

  it('use only plain characters', () => {
    expect(notices).toMatch(/^[\x09\x0a\x20-\x7e]*$/);
  });

  it('are linked from the README', () => {
    expect(readFileSync('README.md', 'utf8')).toContain('(THIRD_PARTY_NOTICES.txt)');
  });
});
