import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const defaultRepoRoot = fileURLToPath(
  new URL('../../', import.meta.url),
);

/**
 * Resolve the installed Electron executable path from the repository root.
 * Throws an Error with installation instructions if Electron is missing or invalid.
 */
export function resolveElectronBinary(repoRoot = defaultRepoRoot) {
  const require = createRequire(path.join(repoRoot, 'package.json'));
  let electronBinary;
  try {
    electronBinary = require('electron');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Electron is not installed. Run \`pnpm install --frozen-lockfile\` first. (${detail})`,
      { cause: error },
    );
  }
  if (typeof electronBinary !== 'string' || electronBinary.length === 0) {
    throw new Error(
      'Resolved `electron` package did not return an executable path.',
    );
  }
  return electronBinary;
}
