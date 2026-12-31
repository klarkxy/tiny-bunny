import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveElectronBinary } from './lib/electron-binary.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

const cliArgs = process.argv.slice(2);
if (cliArgs.length === 0) {
  console.error(
    'Usage: node scripts/run-electron-node.mjs <script-path> [...args]',
  );
  process.exit(1);
}

let electronBinary;
try {
  electronBinary = resolveElectronBinary(root);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const childEnv = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: '1',
  MCODE_DISABLE_TELEMETRY: process.env.MCODE_DISABLE_TELEMETRY ?? '1',
};

const child = spawn(electronBinary, cliArgs, {
  cwd: process.cwd(),
  env: childEnv,
  stdio: 'inherit',
});

const forwardSignal = (signal) => {
  if (!child.killed && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(signal);
    } catch {
      // Child may have already exited.
    }
  }
};

const onSigInt = () => forwardSignal('SIGINT');
const onSigTerm = () => forwardSignal('SIGTERM');

process.on('SIGINT', onSigInt);
process.on('SIGTERM', onSigTerm);

const cleanupListeners = () => {
  process.off('SIGINT', onSigInt);
  process.off('SIGTERM', onSigTerm);
};

child.once('error', (error) => {
  cleanupListeners();
  console.error(`Failed to launch Electron in Node mode: ${error.message}`);
  process.exit(1);
});

child.once('exit', (code, signal) => {
  cleanupListeners();
  if (signal) {
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exit(1);
    }
    return;
  }
  process.exit(code ?? 0);
});
