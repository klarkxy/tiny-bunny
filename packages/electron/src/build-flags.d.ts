/**
 * Compile-time build flag injected by esbuild:
 * - `false` in `scripts/build-electron.mjs` (production `dist/electron/*`) so all verification hooks are dead-code eliminated.
 * - `true` in `scripts/build-electron-verify.mjs` (`dist/electron-verify/*`).
 */
declare const __TINY_BUNNY_ELECTRON_VERIFY_BUILD__: boolean
