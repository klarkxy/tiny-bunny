import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'

export default defineConfig({
  base: './',
  plugins: [react(), tailwind()],
  server: { fs: { allow: [
    fileURLToPath(new URL('./', import.meta.url)),
    fileURLToPath(new URL('../shared-contract/src', import.meta.url)),
  ] } },
})
