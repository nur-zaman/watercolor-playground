import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  // Preact JSX plus Prefresh, so component edits hot-swap without reloading the page (and losing the painting)
  plugins: [preact()],
  // painting together: `npm run dev:relay` runs the room relay (wrangler) on 8787
  server: { host: true, proxy: { '/api': { target: 'http://127.0.0.1:8787', ws: true } } },
  // the HEIC decoder (~3 MB) is its own chunk, only fetched when an iPhone photo needs it
  build: { chunkSizeWarningLimit: 3500 },
});
