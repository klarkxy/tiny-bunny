import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'

export default defineConfig({
  base: './',
  plugins: [react(), tailwind()],
  resolve: {
    alias: [
      {
        find: '@tiny-bunny/shared-contract/mock-data',
        replacement: fileURLToPath(new URL('../shared-contract/src/mock-data.ts', import.meta.url)),
      },
      {
        find: '@tiny-bunny/shared-contract',
        replacement: fileURLToPath(new URL('../shared-contract/src/index.ts', import.meta.url)),
      },
    ],
  },
  build: {
    outDir: fileURLToPath(new URL('../../dist/renderer', import.meta.url)),
    emptyOutDir: true,
  },
  server: {
    fs: {
      allow: [
        fileURLToPath(new URL('./', import.meta.url)),
        fileURLToPath(new URL('../shared-contract/src', import.meta.url)),
      ],
    },
  },
})
