import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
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
  test: {
    setupFiles: ['./src/__tests__/vitest.setup.ts'],
  },
});
