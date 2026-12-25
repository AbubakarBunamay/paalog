import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const API = 'http://127.0.0.1:4317';

export default defineConfig({
  plugins: [react()],
  test: { globalSetup: 'scripts/test-setup.mjs' },
  build: { outDir: 'dist/client', emptyOutDir: true },
  server: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
    // The dashboard accepts only its own origin, so the dev proxy presents itself as that origin.
    proxy: { '/api': { target: API, changeOrigin: true, headers: { origin: API } } },
  },
});
