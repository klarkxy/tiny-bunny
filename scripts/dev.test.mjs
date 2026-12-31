import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const devScriptPath = path.join(root, 'scripts/dev.mjs');

function makeTempDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function touchFile(filePath) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, '// fixture\n', 'utf8');
}

function runDevCli(args, env = process.env) {
  return spawnSync(process.execPath, [devScriptPath, ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
}

describe('scripts/dev.mjs CLI argument validation (subprocess)', () => {
  it('rejects unknown flags with non-zero exit and clear message', () => {
    const res = runDevCli(['--skip-build', '--unknown-flag']);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /unknown argument.*--unknown-flag/i);
  });

  it('rejects unexpected positional arguments', () => {
    const res = runDevCli(['--skip-build', 'unexpected-arg']);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /unknown argument.*unexpected-arg/i);
  });

  it('rejects duplicate --port arguments across both forms', () => {
    for (const args of [
      ['--skip-build', '--port', '5180', '--port', '5181'],
      ['--skip-build', '--port=5180', '--port=5181'],
      ['--skip-build', '--port', '5180', '--port=5181'],
    ]) {
      const res = runDevCli(args);
      assert.notEqual(res.status, 0, `expected failure for ${args.join(' ')}`);
      assert.match(res.stderr, /duplicate.*--port/i);
    }
  });

  it('rejects duplicate --skip-build flag', () => {
    const res = runDevCli(['--skip-build', '--skip-build']);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /duplicate.*--skip-build/i);
  });

  it('rejects invalid or missing --port values', () => {
    for (const args of [
      ['--port'],
      ['--port='],
      ['--port', '0'],
      ['--port=0'],
      ['--port', '65536'],
      ['--port=65536'],
      ['--port=abc'],
      ['--port', '--skip-build'],
    ]) {
      const res = runDevCli(args);
      assert.notEqual(res.status, 0, `expected failure for ${args.join(' ')}`);
      assert.match(res.stderr, /--port/i);
    }
  });

  it('prints usage and exits 0 on --help', () => {
    const res = runDevCli(['--help']);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /--skip-build/);
    assert.match(res.stdout, /--port/);
  });
});

describe('scripts/dev.mjs exported helpers', async () => {
  const dev = await import('./dev.mjs');

  describe('parseDevArgs', () => {
    it('returns defaults when argv is empty', () => {
      assert.deepEqual(dev.parseDevArgs([]), {
        port: 5173,
        skipBuild: false,
        help: false,
      });
    });

    it('supports both --port <n> and --port=<n> across 1..65535', () => {
      assert.deepEqual(dev.parseDevArgs(['--port', '5180']), {
        port: 5180,
        skipBuild: false,
        help: false,
      });
      assert.deepEqual(dev.parseDevArgs(['--port=5180']), {
        port: 5180,
        skipBuild: false,
        help: false,
      });
      assert.deepEqual(dev.parseDevArgs(['--port', '1', '--skip-build']), {
        port: 1,
        skipBuild: true,
        help: false,
      });
      assert.deepEqual(dev.parseDevArgs(['--skip-build', '--port=65535']), {
        port: 65535,
        skipBuild: true,
        help: false,
      });
    });

    it('throws on out-of-range, non-integer, or malformed ports', () => {
      for (const badArgs of [
        ['--port'],
        ['--port='],
        ['--port', ''],
        ['--port', '0'],
        ['--port=0'],
        ['--port', '-1'],
        ['--port=65536'],
        ['--port', '5173.5'],
        ['--port=05180'],
        ['--port=0x1435'],
        ['--port= 5180'],
        ['--port', '--skip-build'],
      ]) {
        assert.throws(
          () => dev.parseDevArgs(badArgs),
          /--port/i,
          `expected throw for ${JSON.stringify(badArgs)}`,
        );
      }
    });

    it('throws on duplicate or unknown arguments', () => {
      assert.throws(
        () => dev.parseDevArgs(['--port', '5180', '--port', '5181']),
        /duplicate.*--port/i,
      );
      assert.throws(
        () => dev.parseDevArgs(['--port=5180', '--port', '5181']),
        /duplicate.*--port/i,
      );
      assert.throws(
        () => dev.parseDevArgs(['--skip-build', '--skip-build']),
        /duplicate.*--skip-build/i,
      );
      assert.throws(
        () => dev.parseDevArgs(['--help', '-h']),
        /duplicate.*--help/i,
      );
      assert.throws(
        () => dev.parseDevArgs(['--bogus']),
        /unknown argument.*--bogus/i,
      );
      assert.throws(
        () => dev.parseDevArgs(['--bogus=1']),
        /unknown argument.*--bogus=1/i,
      );
      assert.throws(
        () => dev.parseDevArgs(['positional']),
        /unknown argument.*positional/i,
      );
    });
  });

  describe('findMissingSkipBuildArtifacts', () => {
    it('requires core-daemon.js, main.js, preload.cjs, and miniapp-preload.cjs', () => {
      const tmp = makeTempDir('tiny-bunny-dev-artifacts-');
      try {
        // Having only dist/core/index.js + dist/electron/main.js (old guard) must fail.
        touchFile(path.join(tmp, 'dist/core/index.js'));
        touchFile(path.join(tmp, 'dist/electron/main.js'));
        assert.deepEqual(dev.findMissingSkipBuildArtifacts(tmp), [
          'dist/core/core-daemon.js',
          'dist/electron/preload.cjs',
          'dist/electron/miniapp-preload.cjs',
        ]);

        // Add remaining required artifacts one by one.
        touchFile(path.join(tmp, 'dist/core/core-daemon.js'));
        assert.deepEqual(dev.findMissingSkipBuildArtifacts(tmp), [
          'dist/electron/preload.cjs',
          'dist/electron/miniapp-preload.cjs',
        ]);

        touchFile(path.join(tmp, 'dist/electron/preload.cjs'));
        assert.deepEqual(dev.findMissingSkipBuildArtifacts(tmp), [
          'dist/electron/miniapp-preload.cjs',
        ]);

        touchFile(path.join(tmp, 'dist/electron/miniapp-preload.cjs'));
        assert.deepEqual(dev.findMissingSkipBuildArtifacts(tmp), []);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  });

  describe('resolveChildExitCode', () => {
    it('preserves numeric exit codes including 0', () => {
      assert.equal(dev.resolveChildExitCode(0, null), 0);
      assert.equal(dev.resolveChildExitCode(2, null), 2);
      assert.equal(dev.resolveChildExitCode(1, undefined), 1);
    });

    it('returns non-zero exit code when terminated by a signal (never 0)', () => {
      const sigTermCode = dev.resolveChildExitCode(null, 'SIGTERM');
      assert.equal(sigTermCode, 128 + os.constants.signals.SIGTERM);
      assert.notEqual(sigTermCode, 0);

      const sigKillCode = dev.resolveChildExitCode(null, 'SIGKILL');
      assert.equal(sigKillCode, 128 + os.constants.signals.SIGKILL);
      assert.notEqual(sigKillCode, 0);

      const sigIntCode = dev.resolveChildExitCode(null, 'SIGINT');
      assert.equal(sigIntCode, 128 + os.constants.signals.SIGINT);
      assert.notEqual(sigIntCode, 0);

      assert.equal(dev.resolveChildExitCode(null, 'SIG_NONEXISTENT'), 1);
      assert.equal(dev.resolveChildExitCode(null, null), 1);
    });
  });

  describe('waitForRenderer', () => {
    it('attaches an AbortSignal timeout to every fetch call and retries until ok', async () => {
      const seenSignals = [];
      let attempts = 0;
      const fetchImpl = async (_url, init) => {
        attempts += 1;
        seenSignals.push(init?.signal);
        assert.ok(
          init?.signal instanceof AbortSignal,
          'every fetch call must pass an AbortSignal',
        );
        if (attempts === 1) {
          throw new Error('ECONNREFUSED');
        }
        if (attempts === 2) {
          return { ok: false, status: 503 };
        }
        return { ok: true, status: 200 };
      };

      const ready = await dev.waitForRenderer('http://127.0.0.1:5173/', 5_000, {
        fetchImpl,
        retryDelayMs: 5,
        probeTimeoutMs: 500,
      });

      assert.equal(ready, true);
      assert.equal(attempts, 3);
      assert.equal(seenSignals.length, 3);
    });

    it('returns false when deadline expires', async () => {
      let calls = 0;
      const ready = await dev.waitForRenderer('http://127.0.0.1:5173/', 40, {
        fetchImpl: async (_url, init) => {
          calls += 1;
          assert.ok(init?.signal instanceof AbortSignal);
          throw new Error('still starting');
        },
        retryDelayMs: 10,
        probeTimeoutMs: 25,
      });
      assert.equal(ready, false);
      assert.ok(calls >= 1);
    });
  });

  describe('terminateManagedChildren', () => {
    const makeEsrch = () =>
      Object.assign(new Error('ESRCH'), { code: 'ESRCH' });

    it('signals POSIX process group with SIGTERM and escalates to SIGKILL if child hangs', async () => {
      const child = new EventEmitter();
      child.pid = 42424;
      child.exitCode = null;
      child.signalCode = null;
      child.kill = () => {
        throw new Error('direct kill should not be called when pgrp succeeds');
      };

      const signals = [];
      let groupAlive = true;
      const killProcess = (pid, sig) => {
        if (sig === 0) {
          if (!groupAlive) throw makeEsrch();
          return;
        }
        signals.push([pid, sig]);
        if (sig === 'SIGKILL') {
          groupAlive = false;
          child.signalCode = 'SIGKILL';
          queueMicrotask(() => child.emit('exit', null, 'SIGKILL'));
        }
      };

      await dev.terminateManagedChildren(new Set([child]), {
        platform: 'linux',
        gracefulTimeoutMs: 20,
        killTimeoutMs: 100,
        pollIntervalMs: 5,
        killProcess,
      });

      assert.deepEqual(signals, [
        [-42424, 'SIGTERM'],
        [-42424, 'SIGKILL'],
      ]);
    });

    it('stops waiting as soon as POSIX child and process group exit on SIGTERM without SIGKILL', async () => {
      const child = new EventEmitter();
      child.pid = 51515;
      child.exitCode = null;
      child.signalCode = null;

      const signals = [];
      let groupAlive = true;
      const killProcess = (pid, sig) => {
        if (sig === 0) {
          if (!groupAlive) throw makeEsrch();
          return;
        }
        signals.push([pid, sig]);
        if (sig === 'SIGTERM') {
          groupAlive = false;
          child.exitCode = 0;
          queueMicrotask(() => child.emit('exit', 0, null));
        }
      };

      await dev.terminateManagedChildren(new Set([child]), {
        platform: 'darwin',
        gracefulTimeoutMs: 500,
        killTimeoutMs: 100,
        pollIntervalMs: 5,
        killProcess,
      });

      assert.deepEqual(signals, [[-51515, 'SIGTERM']]);
    });

    it('waits for POSIX process-group members to drain on SIGTERM without sending SIGKILL when they exit in time', async () => {
      const electronChild = new EventEmitter();
      electronChild.pid = 60606;
      electronChild.exitCode = null;
      electronChild.signalCode = null;

      const signals = [];
      let probes = 0;
      const killProcess = (pid, sig) => {
        if (sig === 0) {
          probes += 1;
          // Simulate Core daemon staying alive for 2 polls before draining cleanly.
          if (probes >= 3) throw makeEsrch();
          return;
        }
        signals.push([pid, sig]);
        if (sig === 'SIGTERM') {
          electronChild.exitCode = 0;
          queueMicrotask(() => electronChild.emit('exit', 0, null));
        }
      };

      await dev.terminateManagedChildren(new Set([electronChild]), {
        platform: 'linux',
        gracefulTimeoutMs: 500,
        killTimeoutMs: 100,
        pollIntervalMs: 5,
        killProcess,
      });

      assert.ok(
        probes >= 3,
        `expected at least 3 drain probes before group emptied, got ${probes}`,
      );
      assert.deepEqual(signals, [[-60606, 'SIGTERM']]);
    });

    it('waits for and SIGKILL-escalates surviving POSIX process-group members (e.g. Core daemon) after leader exits', async () => {
      const electronChild = new EventEmitter();
      electronChild.pid = 61616;
      electronChild.exitCode = null;
      electronChild.signalCode = null;

      const signals = [];
      let probesBeforeSigkill = 0;
      let daemonStillInGroup = true;
      const killProcess = (pid, sig) => {
        if (sig === 0) {
          if (daemonStillInGroup) probesBeforeSigkill += 1;
          if (!daemonStillInGroup) throw makeEsrch();
          return;
        }
        signals.push([pid, sig]);
        if (sig === 'SIGTERM') {
          // Leader exits right away, but Core daemon in the same PGID hangs.
          electronChild.exitCode = 0;
          queueMicrotask(() => electronChild.emit('exit', 0, null));
        } else if (sig === 'SIGKILL') {
          daemonStillInGroup = false;
        }
      };

      const startMs = Date.now();
      await dev.terminateManagedChildren(new Set([electronChild]), {
        platform: 'linux',
        gracefulTimeoutMs: 30,
        killTimeoutMs: 100,
        pollIntervalMs: 5,
        killProcess,
      });
      const elapsedMs = Date.now() - startMs;

      assert.ok(
        probesBeforeSigkill >= 2,
        `expected multiple drain polls before SIGKILL, got ${probesBeforeSigkill}`,
      );
      assert.ok(
        elapsedMs >= 20,
        `expected graceful drain wait before SIGKILL, elapsed=${elapsedMs}ms`,
      );
      assert.deepEqual(signals, [
        [-61616, 'SIGTERM'],
        [-61616, 'SIGKILL'],
      ]);
    });

    it('cleans up extraPosixGroupPids even when direct child already exited abnormally', async () => {
      const signals = [];
      let probesBeforeSigkill = 0;
      let daemonAlive = true;
      const killProcess = (pid, sig) => {
        if (sig === 0) {
          if (daemonAlive) probesBeforeSigkill += 1;
          if (!daemonAlive) throw makeEsrch();
          return;
        }
        signals.push([pid, sig]);
        if (sig === 'SIGKILL') {
          daemonAlive = false;
        }
      };

      await dev.terminateManagedChildren(new Set(), {
        platform: 'linux',
        extraPosixGroupPids: [71717],
        gracefulTimeoutMs: 25,
        killTimeoutMs: 100,
        pollIntervalMs: 5,
        killProcess,
      });

      assert.ok(
        probesBeforeSigkill >= 2,
        `expected multiple drain polls before SIGKILL, got ${probesBeforeSigkill}`,
      );
      assert.deepEqual(signals, [
        [-71717, 'SIGTERM'],
        [-71717, 'SIGKILL'],
      ]);
    });

    it('keeps Node event loop alive while awaiting child exit and draining POSIX process groups so SIGKILL and exit code run', () => {
      const devModuleUrl = new URL('./dev.mjs', import.meta.url).href;
      const runSubprocess = (script) =>
        spawnSync(process.execPath, ['--input-type=module', '-e', script], {
          cwd: root,
          encoding: 'utf8',
          timeout: 10_000,
          windowsHide: true,
        });

      // 1. Covers waitForPosixGroupsToDrain timer when direct children have already exited.
      const drainRes = runSubprocess(
        [
          `import { terminateManagedChildren } from ${JSON.stringify(devModuleUrl)};`,
          'const signals = [];',
          'let alive = true;',
          'const killProcess = (pid, sig) => {',
          '  if (sig === 0) {',
          '    if (!alive) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });',
          '    return;',
          '  }',
          '  signals.push([pid, sig]);',
          '  if (sig === "SIGKILL") alive = false;',
          '};',
          'await terminateManagedChildren(new Set(), {',
          '  platform: "linux",',
          '  extraPosixGroupPids: [81818],',
          '  gracefulTimeoutMs: 30,',
          '  killTimeoutMs: 100,',
          '  pollIntervalMs: 10,',
          '  killProcess,',
          '});',
          'console.log(JSON.stringify(signals));',
          'process.exit(130);',
        ].join('\n'),
      );
      assert.equal(drainRes.status, 130, `stderr=${drainRes.stderr}`);
      assert.deepEqual(JSON.parse(drainRes.stdout.trim()), [
        [-81818, 'SIGTERM'],
        [-81818, 'SIGKILL'],
      ]);

      // 2. Covers waitForChildrenExit timer when a tracked child hangs past gracefulTimeoutMs.
      const childWaitRes = runSubprocess(
        [
          'import { EventEmitter } from "node:events";',
          `import { terminateManagedChildren } from ${JSON.stringify(devModuleUrl)};`,
          'const child = new EventEmitter();',
          'child.pid = 82828;',
          'child.exitCode = null;',
          'child.signalCode = null;',
          'const signals = [];',
          'let alive = true;',
          'const killProcess = (pid, sig) => {',
          '  if (sig === 0) {',
          '    if (!alive) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });',
          '    return;',
          '  }',
          '  signals.push([pid, sig]);',
          '  if (sig === "SIGKILL") {',
          '    alive = false;',
          '    child.signalCode = "SIGKILL";',
          '    queueMicrotask(() => child.emit("exit", null, "SIGKILL"));',
          '  }',
          '};',
          'await terminateManagedChildren(new Set([child]), {',
          '  platform: "linux",',
          '  gracefulTimeoutMs: 30,',
          '  killTimeoutMs: 100,',
          '  pollIntervalMs: 10,',
          '  killProcess,',
          '});',
          'console.log(JSON.stringify(signals));',
          'process.exit(143);',
        ].join('\n'),
      );
      assert.equal(childWaitRes.status, 143, `stderr=${childWaitRes.stderr}`);
      assert.deepEqual(JSON.parse(childWaitRes.stdout.trim()), [
        [-82828, 'SIGTERM'],
        [-82828, 'SIGKILL'],
      ]);
    });

    it('uses SystemRoot\\System32\\taskkill.exe on win32', async () => {
      const child = new EventEmitter();
      child.pid = 7777;
      child.exitCode = null;
      child.signalCode = null;

      const calls = [];
      await dev.terminateManagedChildren(new Set([child]), {
        platform: 'win32',
        systemRoot: 'C:\\Windows',
        spawnSyncImpl: (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          child.exitCode = 1;
          return { status: 0 };
        },
      });

      assert.equal(calls.length, 1);
      assert.equal(
        calls[0].cmd,
        path.join('C:\\Windows', 'System32', 'taskkill.exe'),
      );
      assert.deepEqual(calls[0].args, ['/PID', '7777', '/T', '/F']);
      assert.equal(calls[0].opts.windowsHide, true);
    });
  });

  describe('resolveElectronBinary (shared helper)', async () => {
    const { resolveElectronBinary } = await import('./lib/electron-binary.mjs');

    it('resolves installed electron executable for the workspace root', () => {
      const binary = resolveElectronBinary(root);
      assert.equal(typeof binary, 'string');
      assert.ok(binary.length > 0);
    });

    it('throws a clear error when electron is missing', () => {
      const tmp = makeTempDir('tiny-bunny-no-electron-');
      try {
        writeFileSync(
          path.join(tmp, 'package.json'),
          JSON.stringify({ name: 'empty-fixture', private: true }),
          'utf8',
        );
        assert.throws(
          () => resolveElectronBinary(tmp),
          /electron is not installed/i,
        );
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  });
});
