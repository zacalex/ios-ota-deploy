import { defineConfig } from 'vite';
import { cloudflare } from '@cloudflare/vite-plugin';

export default defineConfig({
  plugins: [cloudflare()],
  publicDir: process.env.OTA_DIST_DIR || '../../.build/ota-dist',
  build: {
    target: 'es2022',
    emptyOutDir: true,
  },
});
