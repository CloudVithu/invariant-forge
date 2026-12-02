import { defineConfig } from 'vite';
import { noticesPlugin } from './vite.notices';

export default defineConfig({
  root: 'ui/admin',
  base: './',
  publicDir: '../public',
  build: { outDir: '../../static/admin-ui', emptyOutDir: true },
  plugins: [noticesPlugin('static/admin-ui')],
});
