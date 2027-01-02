import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, statSync } from 'node:fs';
import path from 'node:path';

import { assertSafeElectronDataDir } from './core-manager.ts';
import { SingleUseTtlStore } from './isolated-prompt-window.ts';
import { canonicalizeExistingRealPath, isSameOrSubpath } from './path-utils.ts';

interface StoredLocalPluginEntry {
  readonly directoryPath: string;
  readonly name: string;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const MAX_STORED_ENTRIES = 24;
const PLUGIN_MANIFEST_CANDIDATES = [
  '.minimax-plugin/plugin.json',
  'plugin.json',
  '.codex-plugin/plugin.json',
  '.claude-plugin/plugin.json',
] as const;

/**
 * Main-process-only TTL + single-use registry for user-picked local plugin directories.
 * Never exposes host paths to the Renderer and has no runtime `electron` dependency.
 */
export class MainLocalPluginSelectionStore {
  private readonly store: SingleUseTtlStore<StoredLocalPluginEntry>;

  constructor(ttlMs = DEFAULT_TTL_MS) {
    this.store = new SingleUseTtlStore<StoredLocalPluginEntry>({
      ttlMs,
      maxEntries: MAX_STORED_ENTRIES,
    });
  }

  registerSelectedDirectory(
    rawPath: string,
    coreDataDir: string,
  ): { readonly packageSelectionId: string; readonly name: string } {
    // Preserve exact native OS path characters (including trailing spaces on POSIX).
    if (
      typeof rawPath !== 'string' ||
      rawPath.length === 0 ||
      rawPath.includes('\0') ||
      !existsSync(rawPath)
    ) {
      throw new Error('所选本地插件目录不存在。');
    }
    const sourceLstat = lstatSync(rawPath);
    if (sourceLstat.isSymbolicLink()) {
      throw new Error('不支持直接导入符号链接目录作为本地插件。');
    }
    const canonical = canonicalizeExistingRealPath(rawPath);
    if (!statSync(canonical).isDirectory()) {
      throw new Error('请选择有效的插件目录。');
    }
    assertSafeElectronDataDir(canonical);
    if (isSameOrSubpath(canonical, coreDataDir)) {
      throw new Error('不能导入核心数据目录内的路径作为本地插件。');
    }

    let hasManifest = false;
    for (const rel of PLUGIN_MANIFEST_CANDIDATES) {
      const candidate = path.join(canonical, rel);
      if (!existsSync(candidate)) continue;
      try {
        const lstat = lstatSync(candidate);
        if (lstat.isSymbolicLink() || lstat.isDirectory()) continue;
        const realFile = canonicalizeExistingRealPath(candidate);
        if (
          statSync(realFile).isFile() &&
          isSameOrSubpath(realFile, canonical)
        ) {
          hasManifest = true;
          break;
        }
      } catch {
        // Ignore unreadable candidate.
      }
    }
    if (!hasManifest) {
      throw new Error(
        '所选目录缺少有效的插件清单文件（.minimax-plugin/plugin.json、plugin.json、.codex-plugin/plugin.json 或 .claude-plugin/plugin.json）。',
      );
    }

    const packageSelectionId = `plugsel-${randomUUID()}`;
    const name = path.basename(canonical) || 'local-plugin';
    this.store.set(packageSelectionId, {
      directoryPath: canonical,
      name,
    });
    return { packageSelectionId, name };
  }

  consumeSelection(packageSelectionId: string): string {
    const trimmed = packageSelectionId.trim();
    if (!trimmed) {
      throw new Error('缺少有效的本地插件选择凭据，请重新选择目录。');
    }
    const entry = this.store.consume(trimmed);
    if (!entry) {
      throw new Error('本地插件目录选择已过期或已被使用，请重新选择目录。');
    }
    return entry.directoryPath;
  }

  dispose(): void {
    this.store.clear();
  }
}
