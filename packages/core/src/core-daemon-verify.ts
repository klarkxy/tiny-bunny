import { runCoreDaemon } from './server/daemon.js';

runCoreDaemon(process.argv.slice(2)).catch((error) => {
  console.error('[tiny-bunny-core-verify] daemon failed to start:', error);
  process.exitCode = 1;
});
