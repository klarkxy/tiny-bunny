import type {
  ExternalBackendId,
  SwarmBackendKind,
  WorkerConcurrencyDimension,
  WorkerRoleHint,
} from '@tiny-bunny/shared-contract';

/**
 * Single authoritative terminology & plain-language copy glossary for WP-UI-4.
 * Unifies "Core" / "核心服务" into a single calm Chinese term (`后台服务`) and
 * keeps technical identifiers out of primary user-facing text.
 */
export const SERVICE_NAME = '后台服务' as const;

export const COPY_GLOSSARY = {
  serviceName: SERVICE_NAME,
  concurrencyTitle: '同时运行',
  concurrencyFineTuneLabel: '按模型、按来源细调',
  concurrencyMaxTasksLabel: '最多同时运行的任务',
  concurrencyExternalMaxLabel: '外部助手最多同时运行',
  concurrencyPerModelLabel: '每个模型最多同时运行',
  concurrencyIdleReleaseLabel: '空闲后自动释放（秒）',
  externalAssistantLabel: '外部助手',
  externalToolsTabLabel: '外部工具',
  externalToolsHelperText:
    '通过 MCP 协议接入的服务，支持连接本机工具程序与远程工具服务；仅个人配置支持编辑或删除，敏感参数在独立安全窗口中录入。',
  detailsDisclosureLabel: '详细信息',
  copyFullPathLabel: '复制完整路径',
  copyFullPathSuccess: '已复制完整路径',
  copyFullPathFailure: '复制路径失败，请检查系统剪贴板权限',
  firstLaunchStatusLabel: '还没接上模型',
  idleReadyStatusLabel: '随时可以开始',
  accountRolesUnconfiguredHint:
    '接上任意一个模型来源后，就能在这里给不同角色分配模型。',
  offlineRuntimeCalmHint: '当前尚未启用实时模型服务，接上模型来源后即可管理。',
} as const;

export const BUILTIN_PROFILE_LABELS: Readonly<Record<string, string>> = {
  'builtin:bunny': 'Bunny',
  'builtin:worker': '后台助手',
  'builtin:planner': '规划助手',
  'builtin:detail': '小程序助手',
};

export const MODEL_ROLE_LABELS = {
  bunny: '和你对话的 Bunny',
  worker: '后台干活的助手',
  planner: '规划助手',
  detail: '小程序里的助手',
} as const;

export const MODEL_ROLE_DESCRIPTIONS: Record<
  keyof typeof MODEL_ROLE_LABELS,
  string
> = {
  bunny: '理解需求、分派、汇报',
  worker: '真正动手执行后台任务',
  planner: '复杂任务先调研、拆方案，只读',
  detail: '陪你在小程序里施工',
};

export const SWARM_BACKEND_KIND_LABELS: Record<SwarmBackendKind, string> = {
  builtin: '内置助手',
  'external-acp': '外部助手',
  'external-native': '外部助手',
  'external-cli': '外部助手',
};

export const WORKER_ROLE_HINT_LABELS: Record<WorkerRoleHint, string> = {
  bunny: 'Bunny',
  planner: '规划助手',
  worker: '后台助手',
  detail: '小程序助手',
  verifier: '校验助手',
  custom: '自定义',
};

export const EXTERNAL_BACKEND_LABELS: Record<ExternalBackendId, string> = {
  'acp:agy': 'Agy',
  'acp:gemini': 'Gemini',
  'acp:opencode': 'OpenCode',
  'native:claude-sdk': 'Claude',
  'native:codex-app-server': 'Codex',
};

export const CONCURRENCY_DIMENSION_LABELS: Record<
  WorkerConcurrencyDimension,
  string
> = {
  global: '同时运行总数',
  backend: '执行方式',
  adapter: '外部助手',
  provider: '模型来源',
  model: '每个模型',
  profile: '助手配置',
  'external-pool': '外部助手并发',
  workspace: '文件夹独占写入',
};

export function formatBuiltinProfileLabel(
  profileId: string,
  fallbackName?: string,
): string {
  const mapped = BUILTIN_PROFILE_LABELS[profileId];
  if (mapped) return mapped;
  if (fallbackName?.trim()) return fallbackName.trim();
  return profileId;
}

export function formatExternalBackendLabel(backendId: string): string {
  if (backendId in EXTERNAL_BACKEND_LABELS) {
    return EXTERNAL_BACKEND_LABELS[backendId as ExternalBackendId];
  }
  const stripped = backendId.replace(/^(?:acp|native|cli-ndjson):/u, '');
  return stripped || backendId;
}

const ELECTRON_IPC_PREFIX_RE = /^Error invoking remote method '[^']+':\s*/iu;
const ERROR_CLASS_PREFIX_RE =
  /^(?:CoreHttpError|HttpError|IPCError|Error|TypeError|RangeError|AbortError):\s*/iu;

function extractRawErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return '';
}

function stripTransportPrefixes(raw: string): string {
  let msg = raw.trim();
  for (let i = 0; i < 6; i += 1) {
    const next = msg
      .replace(ELECTRON_IPC_PREFIX_RE, '')
      .replace(ERROR_CLASS_PREFIX_RE, '')
      .trim();
    if (next === msg) break;
    msg = next;
  }
  return msg;
}

export function isOfflineRuntimeUnavailableError(err: unknown): boolean {
  const cleaned = stripTransportPrefixes(extractRawErrorMessage(err));
  if (!cleaned) return false;
  return (
    /live runtime is unavailable/iu.test(cleaned) ||
    /switch out of offline mode/iu.test(cleaned) ||
    /RUNTIME_UNAVAILABLE/u.test(cleaned) ||
    /实时运行时当前不可用/u.test(cleaned)
  );
}

/**
 * Cleans transport/class prefixes from worker runtime error details without
 * rewriting genuine upstream/worker error causes into a host-service message.
 */
export function formatRuntimeErrorDetail(
  err: unknown,
  fallback = '执行失败',
): string {
  const cleaned = stripTransportPrefixes(extractRawErrorMessage(err));
  return cleaned || fallback;
}

/**
 * Strips Electron IPC channel wrappers (`Error invoking remote method '...'`)
 * and internal error class prefixes (`CoreHttpError:`) so users always see
 * calm, readable Chinese feedback.
 */
export function formatUserFacingError(err: unknown, fallback: string): string {
  const cleaned = stripTransportPrefixes(extractRawErrorMessage(err));
  if (!cleaned) return fallback;

  if (isOfflineRuntimeUnavailableError(cleaned)) {
    return COPY_GLOSSARY.offlineRuntimeCalmHint;
  }

  if (
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|Failed to fetch|fetch failed|socket hang up/iu.test(
      cleaned,
    )
  ) {
    return `暂时无法连接到${SERVICE_NAME}，请稍后再试。`;
  }

  if (/^Core request timed out/iu.test(cleaned)) {
    return `${SERVICE_NAME}响应超时，请稍后再试。`;
  }

  return cleaned;
}

/**
 * WP-E6 Worktree Path Privacy:
 * Masks host filesystem prefixes (e.g. `C:\Users\alice\...`, `/Users/...`,
 * `/home/...`, `/tmp/...`) so raw absolute host paths are never exposed in
 * primary UI text. Returns a relative worktree path suffix (after `worktrees/`
 * when present) or only the leaf directory name.
 */
export function formatRelativeWorktreeDisplay(worktreePath: string): string {
  const normalized = worktreePath
    .trim()
    .replaceAll('\\', '/')
    .replace(/\/+$/u, '');
  if (!normalized) return '';

  const lower = normalized.toLowerCase();
  const worktreesMarkers = ['/.worktrees/', '/worktrees/', '-worktrees/'];
  for (const marker of worktreesMarkers) {
    const idx = lower.lastIndexOf(marker);
    if (idx >= 0) {
      const tail = normalized.slice(idx + marker.length).replace(/^\/+/u, '');
      if (tail.length > 0) return tail;
    }
  }

  const segments = normalized.split('/').filter(Boolean);
  return segments[segments.length - 1] ?? normalized;
}

/**
 * Extracts only the folder basename from a workspace path so host directory
 * prefixes are kept out of primary header text.
 */
export function formatWorkspaceFolderName(workspacePath: string): string {
  const normalized = workspacePath
    .trim()
    .replaceAll('\\', '/')
    .replace(/\/+$/u, '');
  if (!normalized) return '';
  const segments = normalized.split('/').filter(Boolean);
  return segments[segments.length - 1] ?? normalized;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}
