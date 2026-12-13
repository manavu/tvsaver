import { defineConfig } from 'vite';

const fromRoot = (rel: string) => new URL(rel, import.meta.url).pathname;

export default defineConfig({
  publicDir: false,
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    sourcemap: false,
    lib: {
      entry: fromRoot('./src/content/index.ts'),
      name: 'TVSaverContent',
      formats: ['iife'],
      fileName: () => 'content.js',
    },
  },
});
