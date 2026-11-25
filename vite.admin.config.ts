import { defineConfig } from 'vite';

export default defineConfig({
  root: 'ui/admin',
  base: './',
  publicDir: '../public',
  build: { outDir: '../../static/admin-ui', emptyOutDir: true },
});
