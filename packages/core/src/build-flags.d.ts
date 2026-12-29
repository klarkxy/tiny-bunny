/**
 * Compile-time build flag injected by `scripts/build-core.mjs`:
 * - `false` in the standalone production `dist/core/core-daemon.js` build so offline test
 *   executors and `--offline` switches are dead-code eliminated.
 * - `true` in verification/test Core entries (`core-daemon-verify.js`, `m*-verify.js`, etc.).
 * - `undefined` when source modules are executed directly via Node/Vitest without esbuild.
 */
declare const __TINY_BUNNY_CORE_VERIFY_BUILD__: boolean | undefined;
