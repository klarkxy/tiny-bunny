import { app } from 'electron';

import {
  findForbiddenProductionFlag,
  scrubBlockedProductionProcessEnv,
} from './env-guard.js';
import { bootstrapProductionShell } from './shell-runtime.js';

// Strip any inherited test/offline/verify environment variables before bootstrapping Core.
scrubBlockedProductionProcessEnv(process.env);

const forbiddenFlag = findForbiddenProductionFlag(process.argv.slice(1));
if (forbiddenFlag) {
  console.error(
    `[tiny-bunny-electron] Refusing unsupported verification/offline switch in production entrypoint: ${forbiddenFlag}. Use the dedicated verification entrypoints instead.`,
  );
  process.exitCode = 2;
  app.exit(2);
} else {
  void bootstrapProductionShell();
}
