import path from 'node:path';
import tailwind from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  plugins: [react(), tailwind()],
  resolve: {
    alias: [
      {
        find: '@',
        replacement: path.resolve(import.meta.dirname, './src'),
      },
      {
        find: /^@tiny-bunny\/shared-contract$/,
        replacement: path.resolve(
          import.meta.dirname,
          '../shared-contract/src/index.ts',
        ),
      },
    ],
  },
  build: {
    outDir: path.resolve(import.meta.dirname, '../../dist/renderer'),
    emptyOutDir: true,
  },
  server: {
    fs: {
      allow: [
        import.meta.dirname,
        path.resolve(import.meta.dirname, '../shared-contract/src'),
      ],
    },
  },
});
