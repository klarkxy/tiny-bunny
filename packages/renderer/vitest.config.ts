import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      {
        find: '@',
        replacement: fileURLToPath(new URL('./src', import.meta.url)),
      },
      {
        find: /^@tiny-bunny\/shared-contract$/,
        replacement: fileURLToPath(
          new URL('../shared-contract/src/index.ts', import.meta.url),
        ),
      },
    ],
  },
  test: {
    setupFiles: ['./src/__tests__/vitest.setup.ts'],
  },
});
