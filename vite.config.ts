import { defineConfig } from 'vite';

const fromRoot = (rel: string) => new URL(rel, import.meta.url).pathname;

export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    modulePreload: {
      polyfill: false,
    },
    rollupOptions: {
      input: {
        popup: fromRoot('./src/popup/popup.html'),
        offscreen: fromRoot('./src/offscreen/offscreen.html'),
        background: fromRoot('./src/background/index.ts'),
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name === 'background') {
            return 'background.js';
          }
          return 'assets/[name].js';
        },
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});
