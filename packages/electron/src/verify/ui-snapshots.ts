import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { app, type BrowserWindow } from 'electron';

import type { ElectronShellController } from '../shell-runtime.js';
import {
  resolveVerifyCoreEntry,
  runVerifyEntrypoint,
  waitForWindowClosed,
  waitForWindowLoad,
} from './harness.js';

app.disableHardwareAcceleration();

interface SnapshotManifestEntry {
  readonly id: string;
  readonly theme: 'light' | 'dark';
  readonly file: string;
  readonly width: number;
  readonly height: number;
  readonly sha256: string;
  readonly captureMethod: 'capturePage' | 'cdp';
  readonly mainClass: string;
  readonly dataTheme: string | null;
  readonly asideHeading: string | null;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function readPngDimensions(png: Buffer): {
  readonly width: number;
  readonly height: number;
} {
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Captured buffer is not a valid PNG image.');
  }
  return {
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
  };
}

function resolveGitShortSha(): string {
  try {
    return (
      execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || 'unknown'
    );
  } catch {
    return 'unknown';
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out after ${timeoutMs}ms: ${label}`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function waitForUiPaint(
  win: BrowserWindow,
  delayMs = 420,
): Promise<void> {
  await withTimeout(
    win.webContents.executeJavaScript(
      'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 40))))',
    ),
    3_000,
    'waitForUiPaint(rAF)',
  );
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function waitForCondition(
  win: BrowserWindow,
  expression: string,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = (await win.webContents.executeJavaScript(expression)) as boolean;
    if (ok) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for UI condition: ${label}`);
}

async function waitForAppReady(win: BrowserWindow): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const ready = (await win.webContents.executeJavaScript(`(() => {
      const main = document.querySelector('main');
      const header = document.querySelector('header');
      const textarea = document.querySelector('textarea');
      return Boolean(main && header && textarea);
    })()`)) as boolean;
    if (ready) return;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error('Timed out waiting for Tiny Bunny UI shell to render.');
}

async function setTheme(
  win: BrowserWindow,
  theme: 'light' | 'dark',
): Promise<void> {
  await win.webContents.executeJavaScript(`(async () => {
    const current = await window.tinyBunny.getSettings();
    await window.tinyBunny.updateSettings({
      kind: 'preferences',
      preferences: {
        theme: ${JSON.stringify(theme)},
        keepInTray: current.preferences.keepInTray,
      },
    });
    const main = document.querySelector('main');
    if (main) main.setAttribute('data-theme', ${JSON.stringify(theme)});
  })()`);
  await waitForUiPaint(win, 220);
}

async function capturePngBuffer(
  win: BrowserWindow,
  label: string,
): Promise<{
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
  readonly captureMethod: 'capturePage' | 'cdp';
}> {
  try {
    const image = await withTimeout(
      win.webContents.capturePage(),
      8_000,
      `capturePage(${label})`,
    );
    if (!image.isEmpty()) {
      const png = image.toPNG();
      const { width, height } = readPngDimensions(png);
      return { png, width, height, captureMethod: 'capturePage' };
    }
  } catch (err) {
    console.warn(
      `[ui-snapshots] capturePage failed for ${label} (${err instanceof Error ? err.message : String(err)}); falling back to CDP Page.captureScreenshot`,
    );
  }

  const dbg = win.webContents.debugger;
  const attachedHere = !dbg.isAttached();
  if (attachedHere) {
    dbg.attach('1.3');
  }
  try {
    const result = (await withTimeout(
      dbg.sendCommand('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
      }),
      10_000,
      `Page.captureScreenshot(${label})`,
    )) as { data?: string };
    if (!result?.data) {
      throw new Error(
        `CDP Page.captureScreenshot returned empty data for ${label}.`,
      );
    }
    const png = Buffer.from(result.data, 'base64');
    const { width, height } = readPngDimensions(png);
    return {
      png,
      width,
      height,
      captureMethod: 'cdp',
    };
  } finally {
    if (attachedHere && dbg.isAttached()) {
      dbg.detach();
    }
  }
}

async function captureView(
  win: BrowserWindow,
  outDir: string,
  index: number,
  id: string,
  theme: 'light' | 'dark',
  previousSha256: string | null,
): Promise<SnapshotManifestEntry> {
  await waitForUiPaint(win, 420);
  let captured = await capturePngBuffer(win, `${id}-${theme}`);
  let sha256 = createHash('sha256').update(captured.png).digest('hex');

  if (previousSha256 !== null && sha256 === previousSha256) {
    // Force layout flush + extra paint cycle if compositor returned an identical frame.
    await win.webContents.executeJavaScript('void document.body.offsetHeight;');
    await waitForUiPaint(win, 500);
    captured = await capturePngBuffer(win, `${id}-${theme}-retry`);
    sha256 = createHash('sha256').update(captured.png).digest('hex');
    if (sha256 === previousSha256) {
      throw new Error(
        `Stale frame detected for ${id} (${theme}): PNG hash matched the previous distinct view (${sha256}).`,
      );
    }
  }

  const prefix = String(index).padStart(2, '0');
  const fileName = `${prefix}-${id}-${theme}.png`;
  writeFileSync(path.join(outDir, fileName), captured.png);
  const domMeta = (await win.webContents.executeJavaScript(`(() => {
    const main = document.querySelector('main');
    const aside = document.querySelector('aside');
    const asideHeader = aside?.querySelector('header');
    return {
      mainClass: main ? main.className : '',
      dataTheme: main ? main.getAttribute('data-theme') : null,
      asideHeading: asideHeader ? asideHeader.textContent?.trim() ?? null : null,
    };
  })()`)) as {
    mainClass: string;
    dataTheme: string | null;
    asideHeading: string | null;
  };

  return {
    id,
    theme,
    file: fileName,
    width: captured.width,
    height: captured.height,
    sha256,
    captureMethod: captured.captureMethod,
    mainClass: domMeta.mainClass,
    dataTheme: domMeta.dataTheme,
    asideHeading: domMeta.asideHeading,
  };
}

async function navigateToView(
  win: BrowserWindow,
  controller: ElectronShellController,
  viewId: string,
): Promise<void> {
  if (viewId === 'narrow-empty') {
    await win.webContents.executeJavaScript(`(() => {
      const closeBtn =
        document.querySelector('button[aria-label="收起看板"]') ||
        document.querySelector('button[aria-label="关闭设置"]') ||
        document.querySelector('button[aria-label="关闭蜂群协同面板"]') ||
        document.querySelector('aside header button:last-of-type');
      if (closeBtn instanceof HTMLButtonElement) closeBtn.click();
    })()`);
    controller.animateWindowWidth(win, 'narrow');
    await waitForCondition(
      win,
      'Boolean(!document.querySelector("aside"))',
      'narrow-empty',
    );
    return;
  }

  if (viewId === 'board-tasks') {
    await win.webContents.executeJavaScript(`(() => {
      const openBoard = document.querySelector('button[aria-label="展开看板"]');
      if (openBoard instanceof HTMLButtonElement) openBoard.click();
    })()`);
    await waitForCondition(
      win,
      'Boolean(document.querySelector("aside"))',
      'board-tasks-open',
    );
    await win.webContents.executeJavaScript(`(() => {
      const tasksTab = [...document.querySelectorAll('button[role="tab"], aside button')]
        .find((el) => el.textContent?.trim() === '任务');
      if (tasksTab instanceof HTMLButtonElement) tasksTab.click();
    })()`);
    controller.animateWindowWidth(win, 'expanded');
    await waitForCondition(
      win,
      'Boolean(document.querySelector("aside") && [...document.querySelectorAll("button[role=tab]")].some((b) => b.textContent?.trim() === "任务" && b.getAttribute("aria-selected") === "true"))',
      'board-tasks-active',
    );
    return;
  }

  if (viewId === 'board-library') {
    await win.webContents.executeJavaScript(`(() => {
      const openBoard = document.querySelector('button[aria-label="展开看板"]');
      if (openBoard instanceof HTMLButtonElement) openBoard.click();
    })()`);
    await waitForCondition(
      win,
      'Boolean(document.querySelector("aside"))',
      'board-library-open',
    );
    await win.webContents.executeJavaScript(`(() => {
      const libTab = [...document.querySelectorAll('button')]
        .find((el) => el.textContent?.trim() === '交付库' || el.textContent?.trim() === '抽屉');
      if (libTab instanceof HTMLButtonElement) libTab.click();
    })()`);
    controller.animateWindowWidth(win, 'expanded');
    await waitForCondition(
      win,
      'Boolean([...document.querySelectorAll("button[role=tab]")].some((b) => (b.textContent?.trim() === "抽屉" || b.textContent?.trim() === "交付库") && b.getAttribute("aria-selected") === "true"))',
      'board-library-active',
    );
    return;
  }

  if (viewId === 'board-miniapps') {
    await win.webContents.executeJavaScript(`(() => {
      const miniAppsBtn = document.querySelector('button[aria-label="小程序"], button[title="小程序"]');
      if (miniAppsBtn instanceof HTMLButtonElement) miniAppsBtn.click();
    })()`);
    controller.animateWindowWidth(win, 'expanded');
    await waitForCondition(
      win,
      'Boolean([...document.querySelectorAll("button[role=tab]")].some((b) => b.textContent?.trim() === "小程序" && b.getAttribute("aria-selected") === "true"))',
      'board-miniapps-active',
    );
    return;
  }

  if (viewId === 'swarm') {
    await win.webContents.executeJavaScript(`(() => {
      const swarmBtn = document.querySelector('button[aria-label="蜂群协同"]');
      if (swarmBtn instanceof HTMLButtonElement) {
        if (swarmBtn.getAttribute('aria-pressed') !== 'true') swarmBtn.click();
      }
    })()`);
    controller.animateWindowWidth(win, 'expanded');
    await waitForCondition(
      win,
      'Boolean(document.querySelector("aside")?.textContent?.includes("蜂群协同"))',
      'swarm-active',
    );
    return;
  }

  if (viewId === 'settings') {
    await win.webContents.executeJavaScript(`(() => {
      const settingsBtn = document.querySelector('button[aria-label="设置"]');
      if (settingsBtn instanceof HTMLButtonElement) settingsBtn.click();
    })()`);
    controller.animateWindowWidth(win, 'expanded');
    await waitForCondition(
      win,
      'Boolean(document.querySelector("button[aria-label=设置]")?.getAttribute("aria-pressed") === "true" && document.querySelector("aside"))',
      'settings-active',
    );
  }
}

async function runUiSnapshots(
  controller: ElectronShellController,
): Promise<void> {
  const gitSha = resolveGitShortSha();
  const outDir =
    process.env.TINY_BUNNY_UI_SNAPSHOT_DIR?.trim() ||
    path.join(tmpdir(), 'tiny-bunny-ui-snapshots', gitSha);
  mkdirSync(outDir, { recursive: true });

  const win = controller.createShellWindow({ showOnReady: false });
  win.webContents.setBackgroundThrottling(false);
  win.showInactive();
  await waitForWindowLoad(win);
  await waitForAppReady(win);

  const views = [
    'narrow-empty',
    'board-tasks',
    'board-library',
    'board-miniapps',
    'swarm',
    'settings',
  ] as const;

  const manifest: SnapshotManifestEntry[] = [];
  let seq = 1;
  let lastHash: string | null = null;

  for (const theme of ['light', 'dark'] as const) {
    await setTheme(win, theme);
    for (const viewId of views) {
      await navigateToView(win, controller, viewId);
      const entry = await captureView(
        win,
        outDir,
        seq++,
        viewId,
        theme,
        lastHash,
      );
      lastHash = entry.sha256;
      manifest.push(entry);
    }
    // Reset back to narrow empty before switching theme.
    await navigateToView(win, controller, 'narrow-empty');
  }

  writeFileSync(
    path.join(outDir, 'manifest.json'),
    `${JSON.stringify({ gitSha, outDir, count: manifest.length, captures: manifest }, null, 2)}\n`,
  );

  await waitForWindowClosed(win);
  console.log(
    JSON.stringify(
      {
        ok: true,
        gitSha,
        outDir,
        count: manifest.length,
        files: manifest.map((m) => m.file),
      },
      null,
      2,
    ),
  );
}

runVerifyEntrypoint({
  prefix: 'ui-snapshots',
  coreManagerOptions: {
    coreEntryPath: resolveVerifyCoreEntry(),
    runtimeMode: 'offline',
  },
  run: runUiSnapshots,
});
