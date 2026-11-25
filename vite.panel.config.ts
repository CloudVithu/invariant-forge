import { defineConfig } from 'vite';

export default defineConfig({
  root: 'ui/panel',
  base: './',
  publicDir: '../public',
  build: { outDir: '../../static/panel-ui', emptyOutDir: true },
});
