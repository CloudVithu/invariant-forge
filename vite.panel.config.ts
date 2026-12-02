import { defineConfig } from 'vite';
import { noticesPlugin } from './vite.notices';

export default defineConfig({
  root: 'ui/panel',
  base: './',
  publicDir: '../public',
  build: { outDir: '../../static/panel-ui', emptyOutDir: true },
  plugins: [noticesPlugin('static/panel-ui')],
});
