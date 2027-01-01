import { createHash } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  type CorePluginInstallInput,
  type CoreProviderSecretDraft,
  type CoreSkillPreviewInput,
  isColorPalette,
} from '@tiny-bunny/core-contract';

import type {
  AttachmentRef,
  CliBtwInput,
  CliChatFlag,
  CliChatSendInput,
  CliCronInput,
  CliCronPageQuery,
  CliCronSchedule,
  CliCronSessionTarget,
  CliGoalInput,
  CliGoalPatch,
  CliHookCreate,
  CliHookDelete,
  CliHookEdit,
  CliHookMutation,
  CliHookScope,
  CliHookScopeRef,
  CliHookScopeToggle,
  CliHookToggle,
  CliHookUpdate,
  CliMcpAuthAttempt,
  CliMcpServerEdit,
  CliMcpSessionOverride,
  CliMemoryChange,
  CliMemoryRole,
  CliModelSelection,
  CliOAuthProvider,
  CliOAuthStartInput,
  CliOAuthState,
  CliPermissionDecision,
  CliPermissionMode,
  CliPermissionRuleChange,
  CliPermissionRuleEffect,
  CliPermissionRuleInput,
  CliPermissionRuleTarget,
  CliPlanIntent,
  CliPluginInstallInput,
  CliProviderCandidateTarget,
  CliProviderDraft,
  CliProviderProtocol,
  CliProviderUpdate,
  CliReviewRequest,
  CliSandboxConfig,
  CliSandboxFilesystemMode,
  CliSandboxNetworkMode,
  CliSessionForkInput,
  CliSessionListQuery,
  CliSessionRewindInput,
  CliTurnDiffSelector,
  ComposerInput,
  ConfirmTurnOverInput,
  ConversationQueueEvent,
  CoreEvent,
  CoreResyncRequiredEvent,
  DeleteQueuedMessageInput,
  DeliveryMode,
  DetailState,
  FolderGrant,
  FolderRef,
  HistoryEntryKind,
  HistorySearchOptions,
  HistorySearchScope,
  HistoryTerminationReason,
  MiniMaxModelSource,
  ModelRef,
  PermissionResponse,
  QuestionResponse,
  ReorderQueuedMessagesInput,
  SendConversationInput,
  Settings,
  SettingsChange,
  UpdateQueuedMessageInput,
} from '@tiny-bunny/shared-contract';
import {
  type BrowserWindow,
  dialog,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  safeStorage,
  session,
  shell,
} from 'electron';

import {
  filterIpcInvokeHandlers,
  IPC_CHANNELS,
  isAdvancedIpcEnabled,
  type ShellLayoutMode,
} from './channels.js';
import { assertSafeElectronDataDir, type CoreManager } from './core-manager.js';
import {
  type CredentialEditTarget,
  MainCredentialManager,
} from './credential-prompt.js';
import { createDraftStore } from './draft-store.js';
import {
  MainHookConfigManager,
  toCoreHookDefinitionInput,
} from './hook-config-prompt.js';
import {
  assertSafeMcpAuthUrl,
  MainLocalPluginSelectionStore,
  MainMcpConfigManager,
  toCoreMcpCreateInput,
  toCoreMcpUpdateInput,
} from './mcp-config-prompt.js';
import { clearMiniAppPartitionStorage } from './miniapp-partition.js';
import type { MiniAppViewManager } from './miniapp-view-manager.js';
import {
  assertRetainedWorktreeCleanupOptions,
  assertSafePathSegment,
  assertSwarmDecisionReply,
  assertSwarmDecisionsOptions,
  assertSwarmDeleteOptions,
  assertSwarmFinishSummary,
  assertSwarmMessagesQuery,
  assertSwarmPostMessagePayload,
  assertSwarmStartInput,
  assertWorkerConcurrencyUpdateInput,
  assertWorkerProfilesUpdateInput,
} from './swarm-workers-validation.js';

export interface IpcBridgeOptions {
  readonly coreManager: CoreManager;
  readonly miniAppViewManager?: MiniAppViewManager;
  readonly getMainWindow: () => BrowserWindow | null;
  readonly onLayoutModeChange?: (mode: ShellLayoutMode) => void;
  readonly onPreferencesChange?: (preferences: Settings['preferences']) => void;
  /** Override for `TINY_BUNNY_ADVANCED_IPC=1` gating of unmounted IPC handlers. */
  readonly advancedIpcEnabled?: boolean;
}

const VALID_LAYOUT_MODES = new Set<ShellLayoutMode>([
  'narrow',
  'expanded',
  'desk',
]);
const VALID_DELIVERY_MODES = new Set<DeliveryMode>([
  'send',
  'steer',
  'enqueue',
]);
const VALID_ATTACHMENT_KINDS = new Set<AttachmentRef['kind']>([
  'image',
  'video',
  'file',
]);
const VALID_FOLDER_KINDS = new Set<FolderRef['kind']>(['folder', 'repository']);
const VALID_FOLDER_ACCESS = new Set<FolderGrant['access']>([
  'read',
  'read-write',
]);
const VALID_MINIMAX_SOURCES = new Set<MiniMaxModelSource>([
  'token_plan',
  'minimax_api_key',
]);
const VALID_OAUTH_PROVIDERS = new Set<CliOAuthProvider>(['minimax', 'codex']);
const VALID_CLI_PROTOCOLS = new Set<CliProviderProtocol>([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
]);
const VALID_CLI_PERMISSION_MODES = new Set<CliPermissionMode>([
  'default',
  'auto',
  'bypassPermissions',
  'acceptEdits',
  'off',
]);
const VALID_CLI_PERMISSION_DECISIONS = new Set<CliPermissionDecision>([
  'allowOnce',
  'allowAlways',
  'deny',
]);
const VALID_CLI_PERMISSION_RULE_EFFECTS = new Set<CliPermissionRuleEffect>([
  'allow',
  'ask',
  'deny',
]);
const VALID_CLI_SANDBOX_FS_MODES = new Set<CliSandboxFilesystemMode>([
  'read_only',
  'workspace_write',
  'delete_guard',
  'full_access',
]);
const VALID_CLI_SANDBOX_NETWORK_MODES = new Set<CliSandboxNetworkMode>([
  'deny',
  'allow_all',
]);
const VALID_CLI_SANDBOX_LOCAL_ACCESS = new Set<CliSandboxConfig['localAccess']>(
  ['open', 'restricted'],
);
const VALID_CLI_CHAT_FLAGS = new Set<CliChatFlag>(['ptc', 'promptSuggestion']);
const VALID_CLI_HOOK_SCOPES = new Set<CliHookScope>(['user', 'project']);
const VALID_CLI_MEMORY_ROLES = new Set<CliMemoryRole>([
  'bunny',
  'planner',
  'worker',
]);
const VALID_CLI_GOAL_PATCH_STATES = new Set<NonNullable<CliGoalPatch['state']>>(
  ['active', 'paused'],
);
const MAX_DROPPED_PATHS = 64;
const CORE_ATTACHMENT_REGISTER_BATCH_SIZE = 20;
const MAX_ATTACHMENTS_PER_MESSAGE = 64;
const MAX_FOLDERS_PER_MESSAGE = 64;
const MAX_PROVIDER_MODELS = 256;
const MAX_SANDBOX_LIST_ITEMS = 256;

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${field}: expected non-empty string.`);
  }
  return value.trim();
}

function assertStringArray(
  value: unknown,
  field: string,
  maxLength = 256,
): string[] {
  if (!Array.isArray(value) || value.length > maxLength) {
    throw new Error(`Invalid ${field}: expected array of strings.`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new Error(`Invalid ${field}: array entries must be strings.`);
    }
    out.push(item);
  }
  return out;
}

function assertFolderRef(value: unknown, field = 'folder'): FolderRef {
  if (!value || typeof value !== 'object') {
    throw new Error(`Invalid ${field}: expected folder reference object.`);
  }
  const candidate = value as Partial<FolderRef>;
  const id = assertNonEmptyString(candidate.id, `${field}.id`);
  const name = assertNonEmptyString(candidate.name, `${field}.name`);
  if (
    typeof candidate.kind !== 'string' ||
    !VALID_FOLDER_KINDS.has(candidate.kind)
  ) {
    throw new Error(`Invalid ${field}.kind.`);
  }
  return { id, name, kind: candidate.kind };
}

function assertFolderAccess(
  value: unknown,
  field = 'access',
): FolderGrant['access'] {
  if (
    typeof value !== 'string' ||
    !VALID_FOLDER_ACCESS.has(value as FolderGrant['access'])
  ) {
    throw new Error(`Invalid ${field}: expected "read" or "read-write".`);
  }
  return value as FolderGrant['access'];
}

function assertCliPermissionMode(value: unknown): CliPermissionMode {
  if (
    typeof value !== 'string' ||
    !VALID_CLI_PERMISSION_MODES.has(value as CliPermissionMode)
  ) {
    throw new Error('Invalid permission mode.');
  }
  return value as CliPermissionMode;
}

function assertCliPermissionDecision(value: unknown): CliPermissionDecision {
  if (
    typeof value !== 'string' ||
    !VALID_CLI_PERMISSION_DECISIONS.has(value as CliPermissionDecision)
  ) {
    throw new Error('Invalid permission decision.');
  }
  return value as CliPermissionDecision;
}

function assertCliPermissionRuleTarget(
  value: unknown,
): CliPermissionRuleTarget {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid rule.target.');
  }
  const candidate = value as {
    kind?: unknown;
    toolName?: unknown;
    folderId?: unknown;
  };
  if (candidate.kind === 'tool') {
    return {
      kind: 'tool',
      toolName: assertNonEmptyString(
        candidate.toolName,
        'rule.target.toolName',
      ),
    };
  }
  if (candidate.kind === 'folder') {
    return {
      kind: 'folder',
      toolName: assertNonEmptyString(
        candidate.toolName,
        'rule.target.toolName',
      ),
      folderId: assertNonEmptyString(
        candidate.folderId,
        'rule.target.folderId',
      ),
    };
  }
  throw new Error('Invalid rule.target.kind: expected "tool" or "folder".');
}

function assertCliPermissionRuleInput(value: unknown): CliPermissionRuleInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid rule input.');
  }
  const candidate = value as Partial<CliPermissionRuleInput>;
  if (
    typeof candidate.effect !== 'string' ||
    !VALID_CLI_PERMISSION_RULE_EFFECTS.has(candidate.effect)
  ) {
    throw new Error('Invalid rule.effect.');
  }
  return {
    effect: candidate.effect,
    target: assertCliPermissionRuleTarget(candidate.target),
  };
}

function assertCliPermissionRuleChange(
  value: unknown,
): CliPermissionRuleChange {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid permission rule change payload.');
  }
  const candidate = value as {
    expectedRevision?: unknown;
    kind?: unknown;
    id?: unknown;
    rule?: unknown;
  };
  const expectedRevision = assertNonEmptyString(
    candidate.expectedRevision,
    'expectedRevision',
  );
  if (candidate.kind === 'create') {
    return {
      expectedRevision,
      kind: 'create',
      rule: assertCliPermissionRuleInput(candidate.rule),
    };
  }
  if (candidate.kind === 'update') {
    return {
      expectedRevision,
      kind: 'update',
      id: assertNonEmptyString(candidate.id, 'id'),
      rule: assertCliPermissionRuleInput(candidate.rule),
    };
  }
  if (candidate.kind === 'delete') {
    return {
      expectedRevision,
      kind: 'delete',
      id: assertNonEmptyString(candidate.id, 'id'),
    };
  }
  throw new Error('Invalid permission rule change kind.');
}

function assertCliSandboxConfig(value: unknown): CliSandboxConfig {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid sandbox config payload.');
  }
  const candidate = value as Partial<CliSandboxConfig>;
  if (typeof candidate.enabled !== 'boolean') {
    throw new Error('Invalid sandbox.enabled: expected boolean.');
  }
  if (!candidate.filesystem || typeof candidate.filesystem !== 'object') {
    throw new Error('Invalid sandbox.filesystem.');
  }
  const fsMode = candidate.filesystem.mode;
  if (typeof fsMode !== 'string' || !VALID_CLI_SANDBOX_FS_MODES.has(fsMode)) {
    throw new Error('Invalid sandbox.filesystem.mode.');
  }
  const denyReadFolderIds = assertStringArray(
    candidate.filesystem.denyReadFolderIds,
    'sandbox.filesystem.denyReadFolderIds',
    MAX_SANDBOX_LIST_ITEMS,
  ).map((id) =>
    assertNonEmptyString(id, 'sandbox.filesystem.denyReadFolderIds[]'),
  );
  const denyWriteFolderIds = assertStringArray(
    candidate.filesystem.denyWriteFolderIds,
    'sandbox.filesystem.denyWriteFolderIds',
    MAX_SANDBOX_LIST_ITEMS,
  ).map((id) =>
    assertNonEmptyString(id, 'sandbox.filesystem.denyWriteFolderIds[]'),
  );

  if (!candidate.network || typeof candidate.network !== 'object') {
    throw new Error('Invalid sandbox.network.');
  }
  const netMode = candidate.network.mode;
  if (
    typeof netMode !== 'string' ||
    !VALID_CLI_SANDBOX_NETWORK_MODES.has(netMode)
  ) {
    throw new Error('Invalid sandbox.network.mode.');
  }
  const deniedDomains = assertStringArray(
    candidate.network.deniedDomains,
    'sandbox.network.deniedDomains',
    MAX_SANDBOX_LIST_ITEMS,
  ).map((domain) =>
    assertNonEmptyString(domain, 'sandbox.network.deniedDomains[]'),
  );

  if (
    typeof candidate.localAccess !== 'string' ||
    !VALID_CLI_SANDBOX_LOCAL_ACCESS.has(candidate.localAccess)
  ) {
    throw new Error('Invalid sandbox.localAccess.');
  }

  return {
    enabled: candidate.enabled,
    filesystem: {
      mode: fsMode,
      denyReadFolderIds,
      denyWriteFolderIds,
    },
    network: {
      mode: netMode,
      deniedDomains,
    },
    localAccess: candidate.localAccess,
  };
}

function assertCliPlanIntent(value: unknown): CliPlanIntent {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid clientIntent.');
  }
  const kind = (value as { kind?: unknown }).kind;
  if (kind === 'plan-entry' || kind === 'plan-exit') {
    return { kind };
  }
  throw new Error('Invalid clientIntent.kind.');
}

function assertCliReviewRequest(value: unknown): CliReviewRequest {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid reviewRequest.');
  }
  const candidate = value as {
    kind?: unknown;
    includeUntracked?: unknown;
    ref?: unknown;
    instructions?: unknown;
  };
  if (candidate.kind === 'uncommitted') {
    if (typeof candidate.includeUntracked !== 'boolean') {
      throw new Error(
        'Invalid reviewRequest.includeUntracked: expected boolean.',
      );
    }
    return {
      kind: 'uncommitted',
      includeUntracked: candidate.includeUntracked,
    };
  }
  if (candidate.kind === 'base') {
    return {
      kind: 'base',
      ref: assertNonEmptyString(candidate.ref, 'reviewRequest.ref'),
    };
  }
  if (candidate.kind === 'commit') {
    return {
      kind: 'commit',
      ref: assertNonEmptyString(candidate.ref, 'reviewRequest.ref'),
    };
  }
  if (candidate.kind === 'custom') {
    return {
      kind: 'custom',
      instructions: assertNonEmptyString(
        candidate.instructions,
        'reviewRequest.instructions',
      ),
    };
  }
  throw new Error('Invalid reviewRequest.kind.');
}

function assertCliChatSendInput(value: unknown): CliChatSendInput {
  const base = assertSendConversationInput(value);
  const candidate = value as {
    clientIntent?: unknown;
    reviewRequest?: unknown;
  };
  const hasIntent = candidate.clientIntent !== undefined;
  const hasReview = candidate.reviewRequest !== undefined;
  if (hasIntent && hasReview) {
    throw new Error(
      'Invalid sendInput: clientIntent and reviewRequest are mutually exclusive.',
    );
  }
  if (hasIntent) {
    return {
      ...base,
      clientIntent: assertCliPlanIntent(candidate.clientIntent),
    };
  }
  if (hasReview) {
    return {
      ...base,
      reviewRequest: assertCliReviewRequest(candidate.reviewRequest),
    };
  }
  return base;
}

function assertCliGoalInput(value: unknown): CliGoalInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid goal input.');
  }
  const candidate = value as { objective?: unknown; tokenBudget?: unknown };
  const objective = assertNonEmptyString(candidate.objective, 'goal.objective');
  if (candidate.tokenBudget !== undefined) {
    if (
      typeof candidate.tokenBudget !== 'number' ||
      !Number.isInteger(candidate.tokenBudget) ||
      candidate.tokenBudget <= 0
    ) {
      throw new Error('Invalid goal.tokenBudget: expected positive integer.');
    }
    return { objective, tokenBudget: candidate.tokenBudget };
  }
  return { objective };
}

function assertCliGoalPatch(value: unknown): CliGoalPatch {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid goal patch.');
  }
  const candidate = value as {
    objective?: unknown;
    tokenBudget?: unknown;
    state?: unknown;
  };
  const patch: {
    objective?: string;
    tokenBudget?: number | null;
    state?: 'active' | 'paused';
  } = {};
  if (candidate.objective !== undefined) {
    patch.objective = assertNonEmptyString(
      candidate.objective,
      'goal.objective',
    );
  }
  if (candidate.tokenBudget !== undefined) {
    if (candidate.tokenBudget === null) {
      patch.tokenBudget = null;
    } else if (
      typeof candidate.tokenBudget === 'number' &&
      Number.isInteger(candidate.tokenBudget) &&
      candidate.tokenBudget > 0
    ) {
      patch.tokenBudget = candidate.tokenBudget;
    } else {
      throw new Error(
        'Invalid goal.tokenBudget: expected positive integer or null.',
      );
    }
  }
  if (candidate.state !== undefined) {
    if (
      typeof candidate.state !== 'string' ||
      !VALID_CLI_GOAL_PATCH_STATES.has(
        candidate.state as NonNullable<CliGoalPatch['state']>,
      )
    ) {
      throw new Error('Invalid goal.state.');
    }
    patch.state = candidate.state as 'active' | 'paused';
  }
  if (
    patch.objective === undefined &&
    patch.tokenBudget === undefined &&
    patch.state === undefined
  ) {
    throw new Error('Invalid goal patch: expected at least one field.');
  }
  return patch;
}

function assertCliSessionListQuery(value: unknown): CliSessionListQuery {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid session list query.');
  }
  const candidate = value as {
    q?: unknown;
    includeArchived?: unknown;
    cursor?: unknown;
  };
  const out: { q?: string; includeArchived?: boolean; cursor?: string } = {};
  if (candidate.q !== undefined) {
    if (typeof candidate.q !== 'string') {
      throw new Error('Invalid query.q: expected string.');
    }
    out.q = candidate.q;
  }
  if (candidate.includeArchived !== undefined) {
    if (typeof candidate.includeArchived !== 'boolean') {
      throw new Error('Invalid query.includeArchived: expected boolean.');
    }
    out.includeArchived = candidate.includeArchived;
  }
  if (candidate.cursor !== undefined) {
    out.cursor = assertNonEmptyString(candidate.cursor, 'query.cursor');
  }
  return out;
}

function assertCliSessionUpdatePatch(value: unknown): {
  readonly title?: string;
  readonly archived?: boolean;
} {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid session update patch.');
  }
  const candidate = value as { title?: unknown; archived?: unknown };
  const patch: { title?: string; archived?: boolean } = {};
  if (candidate.title !== undefined) {
    patch.title = assertNonEmptyString(candidate.title, 'session.title');
  }
  if (candidate.archived !== undefined) {
    if (typeof candidate.archived !== 'boolean') {
      throw new Error('Invalid session.archived: expected boolean.');
    }
    patch.archived = candidate.archived;
  }
  if (patch.title === undefined && patch.archived === undefined) {
    throw new Error(
      'Invalid session update patch: expected title or archived.',
    );
  }
  return patch;
}

function assertCliSessionForkInput(value: unknown): CliSessionForkInput {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid session fork input.');
  }
  const candidate = value as { messageId?: unknown; isolateWorktree?: unknown };
  const out: { messageId?: string; isolateWorktree?: boolean } = {};
  if (candidate.messageId !== undefined) {
    out.messageId = assertNonEmptyString(candidate.messageId, 'fork.messageId');
  }
  if (candidate.isolateWorktree !== undefined) {
    if (typeof candidate.isolateWorktree !== 'boolean') {
      throw new Error('Invalid fork.isolateWorktree: expected boolean.');
    }
    out.isolateWorktree = candidate.isolateWorktree;
  }
  return out;
}

function assertCliSessionRewindInput(value: unknown): CliSessionRewindInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid rewind preview input.');
  }
  const candidate = value as {
    messageId?: unknown;
    includeFileChanges?: unknown;
  };
  const messageId = assertNonEmptyString(
    candidate.messageId,
    'rewind.messageId',
  );
  if (typeof candidate.includeFileChanges !== 'boolean') {
    throw new Error('Invalid rewind.includeFileChanges: expected boolean.');
  }
  return { messageId, includeFileChanges: candidate.includeFileChanges };
}

function assertCliBtwInput(value: unknown): CliBtwInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid btw input.');
  }
  const candidate = value as { text?: unknown; requestId?: unknown };
  return {
    text: assertNonEmptyString(candidate.text, 'btw.text'),
    requestId: assertNonEmptyString(candidate.requestId, 'btw.requestId'),
  };
}

function assertCliChatFlag(value: unknown): CliChatFlag {
  if (
    typeof value !== 'string' ||
    !VALID_CLI_CHAT_FLAGS.has(value as CliChatFlag)
  ) {
    throw new Error('Invalid chat flag: expected "ptc" or "promptSuggestion".');
  }
  return value as CliChatFlag;
}

function assertCliExecuteCommandInput(value: unknown): {
  readonly commandId: string;
  readonly args: string;
} {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid command execution input.');
  }
  const candidate = value as { commandId?: unknown; args?: unknown };
  const commandId = assertNonEmptyString(candidate.commandId, 'commandId');
  if (typeof candidate.args !== 'string') {
    throw new Error('Invalid args: expected string.');
  }
  return { commandId, args: candidate.args };
}

function assertCliMcpServerEditHandle(value: unknown): CliMcpServerEdit {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid MCP server edit handle.');
  }
  const candidate = value as Record<string, unknown>;
  const configEditId = assertNonEmptyString(
    candidate.configEditId,
    'configEditId',
  );
  const name = assertNonEmptyString(candidate.name, 'name');
  if (typeof candidate.enabled !== 'boolean') {
    throw new Error('Invalid enabled: expected boolean.');
  }
  let timeoutMs: number | undefined;
  if (candidate.timeoutMs !== undefined) {
    if (
      typeof candidate.timeoutMs !== 'number' ||
      !Number.isInteger(candidate.timeoutMs) ||
      candidate.timeoutMs <= 0
    ) {
      throw new Error('Invalid timeoutMs: expected positive integer.');
    }
    timeoutMs = candidate.timeoutMs;
  }
  return {
    configEditId,
    name,
    enabled: candidate.enabled,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function assertCliMcpSessionOverride(value: unknown): CliMcpSessionOverride {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid session MCP override.');
  }
  const candidate = value as { kind?: unknown; serverIds?: unknown };
  if (candidate.kind === 'inherit') {
    return { kind: 'inherit' };
  }
  if (candidate.kind === 'replace') {
    const serverIds = Array.from(
      new Set(
        assertStringArray(candidate.serverIds, 'serverIds', 128).map((id) =>
          assertNonEmptyString(id, 'serverIds[]'),
        ),
      ),
    );
    return { kind: 'replace', serverIds };
  }
  throw new Error('Invalid session MCP override kind.');
}

function assertCliPluginInstallInput(value: unknown): CliPluginInstallInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid plugin install input.');
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.source === 'marketplace') {
    return {
      source: 'marketplace',
      listingId: assertNonEmptyString(candidate.listingId, 'listingId'),
    };
  }
  if (candidate.source === 'local') {
    if (typeof candidate.packageSelectionId === 'string') {
      return {
        source: 'local',
        packageSelectionId: assertNonEmptyString(
          candidate.packageSelectionId,
          'packageSelectionId',
        ),
      };
    }
    if (typeof candidate.listingId === 'string') {
      return {
        source: 'local',
        listingId: assertNonEmptyString(candidate.listingId, 'listingId'),
      };
    }
    throw new Error(
      'Invalid local plugin install input: expected listingId or packageSelectionId.',
    );
  }
  throw new Error('Invalid plugin install source.');
}

function assertCliSkillPreviewSource(value: unknown): CoreSkillPreviewInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid skill preview source.');
  }
  const candidate = value as { catalogId?: unknown; url?: unknown };
  const hasCatalog = candidate.catalogId !== undefined;
  const hasUrl = candidate.url !== undefined;
  if (hasCatalog === hasUrl) {
    throw new Error(
      'Invalid skill preview source: specify exactly one of catalogId or url.',
    );
  }
  if (hasCatalog) {
    return {
      catalogId: assertNonEmptyString(candidate.catalogId, 'catalogId'),
    };
  }
  const rawUrl = assertNonEmptyString(candidate.url, 'url');
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('技能链接格式无效，仅支持远端 https:// 链接。');
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    throw new Error(
      '技能链接仅支持远端 https:// 链接，不支持本地路径或明文 HTTP。',
    );
  }
  return { url: parsed.toString() };
}

const VALID_HISTORY_SCOPES = new Set<HistorySearchScope>([
  'all',
  'bunny',
  'miniapp',
]);
const VALID_HISTORY_ENTRY_KINDS = new Set<HistoryEntryKind>([
  'user',
  'reply',
  'report',
  'termination',
]);
const VALID_HISTORY_TERMINATION_REASONS = new Set<HistoryTerminationReason>([
  'failed',
  'aborted',
  'interrupted',
  'no-reply',
]);

function assertHistorySearchOptions(
  value: unknown,
): HistorySearchOptions | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid history search options.');
  }
  const raw = value as Record<string, unknown>;
  const out: {
    scope?: HistorySearchScope;
    source?: { kind: 'bunny' } | { kind: 'miniapp'; appId: string };
    appId?: string;
    sessionId?: string;
    segmentId?: string;
    projectId?: string;
    taskId?: string;
    role?: 'user' | 'assistant';
    entryKind?: HistoryEntryKind;
    terminationReason?: HistoryTerminationReason;
    since?: string;
    until?: string;
    hasArtifacts?: boolean;
    cursor?: string;
    limit?: number;
  } = {};

  if (raw.scope !== undefined) {
    if (
      typeof raw.scope !== 'string' ||
      !VALID_HISTORY_SCOPES.has(raw.scope as HistorySearchScope)
    ) {
      throw new Error('Invalid history search scope.');
    }
    out.scope = raw.scope as HistorySearchScope;
  }
  if (raw.source !== undefined) {
    if (
      !raw.source ||
      typeof raw.source !== 'object' ||
      Array.isArray(raw.source)
    ) {
      throw new Error('Invalid history search source.');
    }
    const src = raw.source as Record<string, unknown>;
    if (src.kind === 'bunny') {
      out.source = { kind: 'bunny' };
    } else if (
      src.kind === 'miniapp' &&
      typeof src.appId === 'string' &&
      src.appId.trim()
    ) {
      out.source = { kind: 'miniapp', appId: src.appId.trim() };
    } else {
      throw new Error('Invalid history search source.');
    }
  }
  const copyOptStr = (
    key:
      | 'appId'
      | 'sessionId'
      | 'segmentId'
      | 'projectId'
      | 'taskId'
      | 'since'
      | 'until'
      | 'cursor',
  ) => {
    if (raw[key] === undefined) return;
    if (typeof raw[key] !== 'string') {
      throw new Error(`Invalid history search ${key}.`);
    }
    const trimmed = raw[key].trim();
    if (trimmed) out[key] = trimmed;
  };
  copyOptStr('appId');
  copyOptStr('sessionId');
  copyOptStr('segmentId');
  copyOptStr('projectId');
  copyOptStr('taskId');
  copyOptStr('since');
  copyOptStr('until');
  copyOptStr('cursor');

  if (raw.role !== undefined) {
    if (raw.role !== 'user' && raw.role !== 'assistant') {
      throw new Error('Invalid history search role.');
    }
    out.role = raw.role;
  }
  if (raw.entryKind !== undefined) {
    if (
      typeof raw.entryKind !== 'string' ||
      !VALID_HISTORY_ENTRY_KINDS.has(raw.entryKind as HistoryEntryKind)
    ) {
      throw new Error('Invalid history search entryKind.');
    }
    out.entryKind = raw.entryKind as HistoryEntryKind;
  }
  if (raw.terminationReason !== undefined) {
    if (
      typeof raw.terminationReason !== 'string' ||
      !VALID_HISTORY_TERMINATION_REASONS.has(
        raw.terminationReason as HistoryTerminationReason,
      )
    ) {
      throw new Error('Invalid history search terminationReason.');
    }
    out.terminationReason = raw.terminationReason as HistoryTerminationReason;
  }
  if (raw.hasArtifacts !== undefined) {
    if (typeof raw.hasArtifacts !== 'boolean') {
      throw new Error('Invalid history search hasArtifacts.');
    }
    out.hasArtifacts = raw.hasArtifacts;
  }
  if (raw.limit !== undefined) {
    if (
      typeof raw.limit !== 'number' ||
      !Number.isSafeInteger(raw.limit) ||
      raw.limit < 1 ||
      raw.limit > 500
    ) {
      throw new Error('Invalid history search limit.');
    }
    out.limit = raw.limit;
  }

  return out;
}

function assertAttachmentRefs(value: unknown, field: string): AttachmentRef[] {
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(`Invalid ${field}: expected array of attachments.`);
  }
  const out: AttachmentRef[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      throw new Error(`Invalid ${field} entry.`);
    }
    const candidate = item as Partial<AttachmentRef>;
    const id = assertNonEmptyString(candidate.id, `${field}.id`);
    const name = assertNonEmptyString(candidate.name, `${field}.name`);
    const mimeType =
      typeof candidate.mimeType === 'string' ? candidate.mimeType : '';
    const sizeBytes =
      typeof candidate.sizeBytes === 'number' &&
      Number.isFinite(candidate.sizeBytes) &&
      candidate.sizeBytes >= 0
        ? candidate.sizeBytes
        : -1;
    if (sizeBytes < 0) {
      throw new Error(`Invalid ${field}.sizeBytes.`);
    }
    if (
      typeof candidate.kind !== 'string' ||
      !VALID_ATTACHMENT_KINDS.has(candidate.kind)
    ) {
      throw new Error(`Invalid ${field}.kind.`);
    }
    out.push({ id, name, mimeType, sizeBytes, kind: candidate.kind });
  }
  return out;
}

function assertFolderRefs(value: unknown, field: string): FolderRef[] {
  if (!Array.isArray(value) || value.length > MAX_FOLDERS_PER_MESSAGE) {
    throw new Error(`Invalid ${field}: expected array of folders.`);
  }
  const out: FolderRef[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      throw new Error(`Invalid ${field} entry.`);
    }
    const candidate = item as Partial<FolderRef>;
    const id = assertNonEmptyString(candidate.id, `${field}.id`);
    const name = assertNonEmptyString(candidate.name, `${field}.name`);
    if (
      typeof candidate.kind !== 'string' ||
      !VALID_FOLDER_KINDS.has(candidate.kind)
    ) {
      throw new Error(`Invalid ${field}.kind.`);
    }
    out.push({ id, name, kind: candidate.kind });
  }
  return out;
}

function assertComposerInput(value: unknown, field = 'input'): ComposerInput {
  if (!value || typeof value !== 'object') {
    throw new Error(`Invalid ${field}.`);
  }
  const candidate = value as Partial<ComposerInput>;
  if (typeof candidate.text !== 'string') {
    throw new Error(`Invalid ${field}.text.`);
  }
  return {
    text: candidate.text,
    attachments: assertAttachmentRefs(
      candidate.attachments,
      `${field}.attachments`,
    ),
    folders: assertFolderRefs(candidate.folders, `${field}.folders`),
  };
}

function assertSendConversationInput(value: unknown): SendConversationInput {
  const base = assertComposerInput(value, 'sendInput');
  const candidate = value as Partial<SendConversationInput>;
  const requestId = assertNonEmptyString(
    candidate.requestId,
    'sendInput.requestId',
  );
  let deliveryMode: DeliveryMode | undefined;
  if (candidate.deliveryMode !== undefined) {
    if (
      typeof candidate.deliveryMode !== 'string' ||
      !VALID_DELIVERY_MODES.has(candidate.deliveryMode)
    ) {
      throw new Error('Invalid sendInput.deliveryMode.');
    }
    deliveryMode = candidate.deliveryMode;
  }
  return {
    ...base,
    requestId,
    ...(deliveryMode ? { deliveryMode } : {}),
  };
}

function assertUpdateQueuedMessageInput(
  value: unknown,
): UpdateQueuedMessageInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid updateQueuedMessage input.');
  }
  const candidate = value as Partial<UpdateQueuedMessageInput>;
  return {
    expectedRevision: assertNonEmptyString(
      candidate.expectedRevision,
      'expectedRevision',
    ),
    content: assertComposerInput(candidate.content, 'content'),
  };
}

function assertReorderQueuedMessagesInput(
  value: unknown,
): ReorderQueuedMessagesInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid reorderQueuedMessages input.');
  }
  const candidate = value as Partial<ReorderQueuedMessagesInput>;
  const messageIds = assertStringArray(candidate.messageIds, 'messageIds').map(
    (entry) => assertNonEmptyString(entry, 'messageIds[]'),
  );
  return {
    expectedRevision: assertNonEmptyString(
      candidate.expectedRevision,
      'expectedRevision',
    ),
    messageIds,
  };
}

function assertDeleteQueuedMessageInput(
  value: unknown,
): DeleteQueuedMessageInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid deleteQueuedMessage input.');
  }
  const candidate = value as Partial<DeleteQueuedMessageInput>;
  return {
    expectedRevision: assertNonEmptyString(
      candidate.expectedRevision,
      'expectedRevision',
    ),
  };
}

function assertConfirmTurnOverInput(value: unknown): ConfirmTurnOverInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid confirmTurnOver input.');
  }
  const candidate = value as Partial<ConfirmTurnOverInput>;
  return {
    confirmationId: assertNonEmptyString(
      candidate.confirmationId,
      'confirmationId',
    ),
  };
}

function assertMiniMaxModelSource(value: unknown): MiniMaxModelSource {
  if (
    typeof value !== 'string' ||
    !VALID_MINIMAX_SOURCES.has(value as MiniMaxModelSource)
  ) {
    throw new Error('Invalid MiniMax model source.');
  }
  return value as MiniMaxModelSource;
}

function assertCliOAuthProvider(value: unknown): CliOAuthProvider {
  if (
    typeof value !== 'string' ||
    !VALID_OAUTH_PROVIDERS.has(value as CliOAuthProvider)
  ) {
    throw new Error('Invalid OAuth provider.');
  }
  return value as CliOAuthProvider;
}

function assertCliProviderProtocol(
  value: unknown,
  field = 'protocol',
): CliProviderProtocol {
  if (
    typeof value !== 'string' ||
    !VALID_CLI_PROTOCOLS.has(value as CliProviderProtocol)
  ) {
    throw new Error(`Invalid ${field}: unsupported provider protocol.`);
  }
  return value as CliProviderProtocol;
}

function assertCredentialEditTarget(value: unknown): CredentialEditTarget {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid credential edit target.');
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === 'minimax') {
    return { kind: 'minimax' };
  }
  if (candidate.kind === 'custom') {
    const providerId =
      candidate.providerId !== undefined
        ? assertNonEmptyString(candidate.providerId, 'target.providerId')
        : undefined;
    const protocol = assertCliProviderProtocol(
      candidate.protocol,
      'target.protocol',
    );
    const baseUrl = assertNonEmptyString(candidate.baseUrl, 'target.baseUrl');
    return {
      kind: 'custom',
      ...(providerId ? { providerId } : {}),
      protocol,
      baseUrl,
    };
  }
  throw new Error('Invalid credential edit target kind.');
}

function assertCliOAuthStartInput(value: unknown): CliOAuthStartInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid OAuth start input.');
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.provider === 'codex') {
    return { provider: 'codex' };
  }
  if (candidate.provider === 'minimax') {
    const region = candidate.region;
    const interaction = candidate.interaction;
    if (region !== 'cn' && region !== 'global') {
      throw new Error('Invalid MiniMax OAuth region.');
    }
    if (interaction !== 'browser' && interaction !== 'manual') {
      throw new Error('Invalid MiniMax OAuth interaction mode.');
    }
    return { provider: 'minimax', region, interaction };
  }
  throw new Error('Invalid OAuth start provider.');
}

function assertCliProviderDraft(
  value: unknown,
  field = 'provider',
): CliProviderDraft {
  if (!value || typeof value !== 'object') {
    throw new Error(`Invalid ${field}.`);
  }
  const candidate = value as Record<string, unknown>;
  const name = assertNonEmptyString(candidate.name, `${field}.name`);
  const protocol = assertCliProviderProtocol(
    candidate.protocol,
    `${field}.protocol`,
  );
  const baseUrl = assertNonEmptyString(candidate.baseUrl, `${field}.baseUrl`);
  if (typeof candidate.enabled !== 'boolean') {
    throw new Error(`Invalid ${field}.enabled: expected boolean.`);
  }
  if (
    !Array.isArray(candidate.models) ||
    candidate.models.length > MAX_PROVIDER_MODELS
  ) {
    throw new Error(`Invalid ${field}.models: expected array.`);
  }
  const models: Array<{ readonly id: string; readonly displayName?: string }> =
    [];
  for (const item of candidate.models) {
    if (!item || typeof item !== 'object') {
      throw new Error(`Invalid ${field}.models entry.`);
    }
    const entry = item as Record<string, unknown>;
    const id = assertNonEmptyString(entry.id, `${field}.models[].id`);
    const displayName =
      typeof entry.displayName === 'string' &&
      entry.displayName.trim().length > 0
        ? entry.displayName.trim()
        : undefined;
    models.push(displayName ? { id, displayName } : { id });
  }
  const credentialEditId =
    candidate.credentialEditId !== undefined
      ? assertNonEmptyString(
          candidate.credentialEditId,
          `${field}.credentialEditId`,
        )
      : undefined;
  return {
    name,
    protocol,
    baseUrl,
    enabled: candidate.enabled,
    models,
    ...(credentialEditId ? { credentialEditId } : {}),
  };
}

function assertCliProviderUpdate(value: unknown): CliProviderUpdate {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid provider update input.');
  }
  const candidate = value as Record<string, unknown>;
  return {
    expectedRevision: assertNonEmptyString(
      candidate.expectedRevision,
      'expectedRevision',
    ),
    provider: assertCliProviderDraft(candidate.provider, 'provider'),
  };
}

function assertCliProviderCandidateTarget(
  value: unknown,
): CliProviderCandidateTarget {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid provider candidate target.');
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === 'new') {
    return { kind: 'new' };
  }
  if (candidate.kind === 'existing') {
    return {
      kind: 'existing',
      providerId: assertNonEmptyString(
        candidate.providerId,
        'target.providerId',
      ),
      expectedRevision: assertNonEmptyString(
        candidate.expectedRevision,
        'target.expectedRevision',
      ),
    };
  }
  throw new Error('Invalid provider candidate target kind.');
}

function assertCliModelSelection(
  value: unknown,
  field = 'selection',
): CliModelSelection {
  if (!value || typeof value !== 'object') {
    throw new Error(`Invalid ${field}.`);
  }
  const candidate = value as Record<string, unknown>;
  const providerId = assertNonEmptyString(
    candidate.providerId,
    `${field}.providerId`,
  );
  const modelId = assertNonEmptyString(candidate.modelId, `${field}.modelId`);
  let variant: string | undefined;
  if (candidate.variant !== undefined) {
    if (typeof candidate.variant !== 'string') {
      throw new Error(`Invalid ${field}.variant: expected string.`);
    }
    // Preserve explicit '' (thinking/variant off) distinct from omission.
    variant = candidate.variant;
  }
  let thinking: { readonly effort: string } | undefined;
  if (candidate.thinking !== undefined) {
    if (!candidate.thinking || typeof candidate.thinking !== 'object') {
      throw new Error(`Invalid ${field}.thinking.`);
    }
    const effort = assertNonEmptyString(
      (candidate.thinking as Record<string, unknown>).effort,
      `${field}.thinking.effort`,
    );
    thinking = { effort };
  }
  let contextLimit: number | undefined;
  if (candidate.contextLimit !== undefined) {
    if (
      typeof candidate.contextLimit !== 'number' ||
      !Number.isFinite(candidate.contextLimit) ||
      candidate.contextLimit <= 0
    ) {
      throw new Error(
        `Invalid ${field}.contextLimit: expected positive number.`,
      );
    }
    contextLimit = Math.round(candidate.contextLimit);
  }
  return {
    providerId,
    modelId,
    ...(variant !== undefined ? { variant } : {}),
    ...(thinking ? { thinking } : {}),
    ...(contextLimit !== undefined ? { contextLimit } : {}),
  };
}

function assertCliCronPageQuery(value: unknown): CliCronPageQuery | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid cron page query.');
  }
  const candidate = value as Record<string, unknown>;
  let cursor: string | undefined;
  if (candidate.cursor !== undefined) {
    cursor = assertNonEmptyString(candidate.cursor, 'query.cursor');
  }
  let limit: number | undefined;
  if (candidate.limit !== undefined) {
    if (
      typeof candidate.limit !== 'number' ||
      !Number.isInteger(candidate.limit) ||
      candidate.limit <= 0 ||
      candidate.limit > 100
    ) {
      throw new Error(
        'Invalid query.limit: expected integer between 1 and 100.',
      );
    }
    limit = candidate.limit;
  }
  return {
    ...(cursor !== undefined ? { cursor } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function assertCliCronSchedule(
  value: unknown,
  field = 'schedule',
): CliCronSchedule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${field}.`);
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === 'once') {
    if (
      typeof candidate.runAtMs !== 'number' ||
      !Number.isFinite(candidate.runAtMs) ||
      candidate.runAtMs <= 0
    ) {
      throw new Error(
        `Invalid ${field}.runAtMs: expected positive finite timestamp.`,
      );
    }
    return { kind: 'once', runAtMs: Math.round(candidate.runAtMs) };
  }
  if (candidate.kind === 'recurring') {
    const expression = assertNonEmptyString(
      candidate.expression,
      `${field}.expression`,
    );
    const timezone = assertNonEmptyString(
      candidate.timezone,
      `${field}.timezone`,
    );
    let maxRuns: number | undefined;
    if (candidate.maxRuns !== undefined) {
      if (
        typeof candidate.maxRuns !== 'number' ||
        !Number.isInteger(candidate.maxRuns) ||
        candidate.maxRuns <= 0
      ) {
        throw new Error(`Invalid ${field}.maxRuns: expected positive integer.`);
      }
      maxRuns = candidate.maxRuns;
    }
    return {
      kind: 'recurring',
      expression,
      timezone,
      ...(maxRuns !== undefined ? { maxRuns } : {}),
    };
  }
  throw new Error(`Invalid ${field}.kind.`);
}

function assertCliCronSessionTarget(
  value: unknown,
  field = 'sessionTarget',
): CliCronSessionTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${field}.`);
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.mode === 'new') {
    return { mode: 'new' };
  }
  if (candidate.mode === 'sessionId') {
    return {
      mode: 'sessionId',
      sessionId: assertNonEmptyString(
        candidate.sessionId,
        `${field}.sessionId`,
      ),
    };
  }
  throw new Error(`Invalid ${field}.mode.`);
}

function assertCliCronModel(
  value: unknown,
  field = 'model',
): ModelRef | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${field}.`);
  }
  const candidate = value as Record<string, unknown>;
  return {
    providerId: assertNonEmptyString(
      candidate.providerId,
      `${field}.providerId`,
    ),
    modelId: assertNonEmptyString(candidate.modelId, `${field}.modelId`),
  };
}

function assertCliCronInput(value: unknown): CliCronInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid cron definition input.');
  }
  const candidate = value as Record<string, unknown>;
  const name = assertNonEmptyString(candidate.name, 'name');
  const prompt = assertNonEmptyString(candidate.prompt, 'prompt');
  const schedule = assertCliCronSchedule(candidate.schedule, 'schedule');
  const sessionTarget = assertCliCronSessionTarget(
    candidate.sessionTarget,
    'sessionTarget',
  );
  const model = assertCliCronModel(candidate.model, 'model');
  let enabled: boolean | undefined;
  if (candidate.enabled !== undefined) {
    if (typeof candidate.enabled !== 'boolean') {
      throw new Error('Invalid enabled: expected boolean.');
    }
    enabled = candidate.enabled;
  }
  return {
    name,
    prompt,
    schedule,
    sessionTarget,
    ...(model !== undefined ? { model } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
  };
}

function assertCliCronPartialInput(value: unknown): Partial<CliCronInput> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid cron definition update input.');
  }
  const candidate = value as Record<string, unknown>;
  const out: {
    name?: string;
    prompt?: string;
    schedule?: CliCronSchedule;
    sessionTarget?: CliCronSessionTarget;
    model?: ModelRef | null;
    enabled?: boolean;
  } = {};
  let hasAny = false;

  if (candidate.name !== undefined) {
    out.name = assertNonEmptyString(candidate.name, 'name');
    hasAny = true;
  }
  if (candidate.prompt !== undefined) {
    out.prompt = assertNonEmptyString(candidate.prompt, 'prompt');
    hasAny = true;
  }
  if (candidate.schedule !== undefined) {
    out.schedule = assertCliCronSchedule(candidate.schedule, 'schedule');
    hasAny = true;
  }
  if (candidate.sessionTarget !== undefined) {
    out.sessionTarget = assertCliCronSessionTarget(
      candidate.sessionTarget,
      'sessionTarget',
    );
    hasAny = true;
  }
  if (candidate.model !== undefined) {
    out.model = assertCliCronModel(candidate.model, 'model');
    hasAny = true;
  }
  if (candidate.enabled !== undefined) {
    if (typeof candidate.enabled !== 'boolean') {
      throw new Error('Invalid enabled: expected boolean.');
    }
    out.enabled = candidate.enabled;
    hasAny = true;
  }
  if (!hasAny) {
    throw new Error('Cron definition update must include at least one field.');
  }
  return out;
}

function assertCliHookScope(value: unknown, field = 'scope'): CliHookScope {
  if (
    typeof value !== 'string' ||
    !VALID_CLI_HOOK_SCOPES.has(value as CliHookScope)
  ) {
    throw new Error(`Invalid ${field}: expected user or project.`);
  }
  return value as CliHookScope;
}

function assertCliHookScopeRef(value: unknown, field = 'ref'): CliHookScopeRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${field}.`);
  }
  const candidate = value as Record<string, unknown>;
  const scope = assertCliHookScope(candidate.scope, `${field}.scope`);
  if (scope === 'user') {
    if (candidate.folderId !== undefined) {
      throw new Error('用户级钩子不允许指定项目文件夹。');
    }
    return { scope: 'user' };
  }
  const folderId = assertNonEmptyString(
    candidate.folderId,
    `${field}.folderId`,
  );
  return { scope: 'project', folderId };
}

function assertCliHookEditHandle(value: unknown, field = 'edit'): CliHookEdit {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${field}.`);
  }
  const candidate = value as Record<string, unknown>;
  const editId = assertNonEmptyString(candidate.editId, `${field}.editId`);
  if (
    typeof candidate.expiresAtMs !== 'number' ||
    !Number.isFinite(candidate.expiresAtMs) ||
    candidate.expiresAtMs <= 0
  ) {
    throw new Error(`Invalid ${field}.expiresAtMs.`);
  }
  return { editId, expiresAtMs: candidate.expiresAtMs };
}

function assertCliHookMutation(
  value: unknown,
  field = 'input',
): CliHookMutation {
  const scopeRef = assertCliHookScopeRef(value, field);
  const candidate = value as Record<string, unknown>;
  const expectedRevision = assertNonEmptyString(
    candidate.expectedRevision,
    `${field}.expectedRevision`,
  );
  return { ...scopeRef, expectedRevision };
}

function assertCliHookCreate(value: unknown): CliHookCreate {
  const base = assertCliHookMutation(value, 'createHook');
  const candidate = value as Record<string, unknown>;
  const edit = assertCliHookEditHandle(candidate.edit, 'createHook.edit');
  return { ...base, edit };
}

function assertCliHookUpdate(value: unknown): CliHookUpdate {
  const base = assertCliHookCreate(value);
  const candidate = value as Record<string, unknown>;
  const hookId = assertNonEmptyString(candidate.hookId, 'updateHook.hookId');
  return { ...base, hookId };
}

function assertCliHookDelete(value: unknown): CliHookDelete {
  const base = assertCliHookMutation(value, 'deleteHook');
  const candidate = value as Record<string, unknown>;
  const hookId = assertNonEmptyString(candidate.hookId, 'deleteHook.hookId');
  return { ...base, hookId };
}

function assertCliHookScopeToggle(value: unknown): CliHookScopeToggle {
  const base = assertCliHookMutation(value, 'setHookScopeEnabled');
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.enabled !== 'boolean') {
    throw new Error('Invalid enabled: expected boolean.');
  }
  return { ...base, enabled: candidate.enabled };
}

function assertCliHookToggle(value: unknown): CliHookToggle {
  const base = assertCliHookScopeToggle(value);
  const candidate = value as Record<string, unknown>;
  const hookId = assertNonEmptyString(
    candidate.hookId,
    'setHookEnabled.hookId',
  );
  return { ...base, hookId };
}

function assertCliTurnDiffSelector(value: unknown): CliTurnDiffSelector {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid turn diff selector.');
  }
  const candidate = value as Record<string, unknown>;
  const hasTurnId = candidate.turnId !== undefined;
  const hasAssistantMessageId = candidate.assistantMessageId !== undefined;
  const hasChangeSetId = candidate.changeSetId !== undefined;
  const count =
    (hasTurnId ? 1 : 0) +
    (hasAssistantMessageId ? 1 : 0) +
    (hasChangeSetId ? 1 : 0);
  if (count !== 1) {
    throw new Error(
      'Turn diff selector must specify exactly one of turnId, assistantMessageId, or changeSetId.',
    );
  }
  if (hasTurnId) {
    return {
      turnId: assertNonEmptyString(candidate.turnId, 'selector.turnId'),
    };
  }
  if (hasAssistantMessageId) {
    return {
      assistantMessageId: assertNonEmptyString(
        candidate.assistantMessageId,
        'selector.assistantMessageId',
      ),
    };
  }
  return {
    changeSetId: assertNonEmptyString(
      candidate.changeSetId,
      'selector.changeSetId',
    ),
  };
}

function assertCliMemoryRole(value: unknown, field = 'role'): CliMemoryRole {
  if (
    typeof value !== 'string' ||
    !VALID_CLI_MEMORY_ROLES.has(value as CliMemoryRole)
  ) {
    throw new Error(`Invalid ${field}: expected bunny, planner, or worker.`);
  }
  return value as CliMemoryRole;
}

function assertCliMemoryChange(value: unknown): CliMemoryChange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid memory config change.');
  }
  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate)) {
    if (key !== 'legacy' && key !== 'v2' && key !== 'bunny') {
      throw new Error(`Unsupported memory config section: ${key}.`);
    }
  }

  let legacy: { enabled?: boolean; proactive?: boolean } | undefined;
  if (candidate.legacy !== undefined) {
    if (
      !candidate.legacy ||
      typeof candidate.legacy !== 'object' ||
      Array.isArray(candidate.legacy)
    ) {
      throw new Error('Invalid legacy memory config.');
    }
    const raw = candidate.legacy as Record<string, unknown>;
    legacy = {};
    for (const key of Object.keys(raw)) {
      if (key !== 'enabled' && key !== 'proactive') {
        throw new Error(`Unsupported legacy memory field: ${key}.`);
      }
      if (raw[key] !== undefined) {
        if (typeof raw[key] !== 'boolean') {
          throw new Error(`Invalid legacy.${key}: expected boolean.`);
        }
        legacy[key] = raw[key] as boolean;
      }
    }
    if (Object.keys(legacy).length === 0) legacy = undefined;
  }

  let v2:
    | { enabled?: boolean; writeEnabled?: boolean; recallEnabled?: boolean }
    | undefined;
  if (candidate.v2 !== undefined) {
    if (
      !candidate.v2 ||
      typeof candidate.v2 !== 'object' ||
      Array.isArray(candidate.v2)
    ) {
      throw new Error('Invalid v2 memory config.');
    }
    const raw = candidate.v2 as Record<string, unknown>;
    v2 = {};
    for (const key of Object.keys(raw)) {
      if (key === 'runtimeStatus') {
        throw new Error('memory.v2.runtimeStatus is read-only.');
      }
      if (
        key !== 'enabled' &&
        key !== 'writeEnabled' &&
        key !== 'recallEnabled'
      ) {
        throw new Error(`Unsupported v2 memory field: ${key}.`);
      }
      if (raw[key] !== undefined) {
        if (typeof raw[key] !== 'boolean') {
          throw new Error(`Invalid v2.${key}: expected boolean.`);
        }
        v2[key] = raw[key] as boolean;
      }
    }
    if (Object.keys(v2).length === 0) v2 = undefined;
  }

  let bunny: { enabled?: boolean } | undefined;
  if (candidate.bunny !== undefined) {
    if (
      !candidate.bunny ||
      typeof candidate.bunny !== 'object' ||
      Array.isArray(candidate.bunny)
    ) {
      throw new Error('Invalid bunny memory config.');
    }
    const raw = candidate.bunny as Record<string, unknown>;
    bunny = {};
    for (const key of Object.keys(raw)) {
      if (key !== 'enabled') {
        throw new Error(`Unsupported bunny memory field: ${key}.`);
      }
      if (raw[key] !== undefined) {
        if (typeof raw[key] !== 'boolean') {
          throw new Error('Invalid bunny.enabled: expected boolean.');
        }
        bunny.enabled = raw[key] as boolean;
      }
    }
    if (Object.keys(bunny).length === 0) bunny = undefined;
  }

  if (!legacy && !v2 && !bunny) {
    throw new Error('Memory config change must include at least one field.');
  }

  return {
    ...(legacy ? { legacy } : {}),
    ...(v2 ? { v2 } : {}),
    ...(bunny ? { bunny } : {}),
  };
}

function canonicalizeFilePath(rawPath: string): string | undefined {
  // Preserve exact native characters (including trailing spaces on POSIX filesystems).
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    rawPath.includes('\0')
  ) {
    return undefined;
  }
  const resolved = path.resolve(rawPath);
  try {
    const stat = statSync(resolved);
    if (!stat.isFile()) return undefined;
    try {
      return realpathSync.native(resolved);
    } catch {
      return realpathSync(resolved);
    }
  } catch {
    return undefined;
  }
}

function isSameOrSubpath(candidatePath: string, rootPath: string): boolean {
  const normalize = (p: string) =>
    process.platform === 'win32' ? p.toLowerCase() : p;
  const candidate = normalize(candidatePath);
  const root = normalize(rootPath);
  if (candidate === root) return true;
  const rel = path.relative(root, candidate);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function canonicalizeDirectoryPath(rawPath: string): string | undefined {
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    rawPath.includes('\0')
  ) {
    return undefined;
  }
  const resolved = path.resolve(rawPath);
  try {
    const stat = statSync(resolved);
    if (!stat.isDirectory()) return undefined;
    try {
      return realpathSync.native(resolved);
    } catch {
      return realpathSync(resolved);
    }
  } catch {
    return undefined;
  }
}

function detectFolderKind(canonicalPath: string): FolderRef['kind'] {
  return existsSync(path.join(canonicalPath, '.git')) ? 'repository' : 'folder';
}

function buildOpaqueFolderId(canonicalPath: string): string {
  const normalized =
    process.platform === 'win32' ? canonicalPath.toLowerCase() : canonicalPath;
  const digest = createHash('sha256')
    .update(normalized)
    .digest('hex')
    .slice(0, 12);
  return `folder-${digest}`;
}

export function registerIpcBridge(options: IpcBridgeOptions): () => void {
  const {
    coreManager,
    miniAppViewManager,
    getMainWindow,
    onLayoutModeChange,
    onPreferencesChange,
  } = options;

  /** Maps opaque FolderRef.id -> canonical host path (kept strictly in Main process). */
  const resolvedFolders = new Map<string, string>();

  /** Main-process-only trusted credential & manual OAuth code manager. */
  const credentialManager = new MainCredentialManager({
    getParentWindow: getMainWindow,
  });

  /** Main-process-only trusted MCP server config editor & OAuth launch manager. */
  const mcpConfigManager = new MainMcpConfigManager({
    getParentWindow: getMainWindow,
  });

  /** Main-process-only trusted Hook config editor manager. */
  const hookConfigManager = new MainHookConfigManager({
    getParentWindow: getMainWindow,
    verifyProjectGrantGeneration: async (folderId) => {
      try {
        const meta = await coreManager.getCliHookEditMeta({
          scope: 'project',
          folderId,
        });
        return meta.grantGeneration;
      } catch {
        return undefined;
      }
    },
  });

  /** Main-process-only TTL + single-use registry for picked local plugin directories. */
  const localPluginStore = new MainLocalPluginSelectionStore();

  /** Active SSE unsubscribers grouped by webContents.id -> subscriptionId -> close(). */
  const subscriptionsByContents = new Map<number, Map<string, () => void>>();
  /** Per-webContents lifecycle cleanup disposers (navigation / crash / destroy). */
  const lifecycleCleanupsByContents = new Map<number, () => void>();

  const assertTrustedSender = (
    event: IpcMainInvokeEvent | IpcMainEvent,
  ): void => {
    const win = getMainWindow();
    if (
      !win ||
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      throw new Error('Rejected IPC call from untrusted frame.');
    }
  };

  const registerResolvedFolder = (rawPath: string): FolderRef | undefined => {
    const canonical = canonicalizeDirectoryPath(rawPath);
    if (!canonical) return undefined;
    try {
      assertSafeElectronDataDir(canonical);
    } catch {
      return undefined;
    }
    const id = buildOpaqueFolderId(canonical);
    resolvedFolders.set(id, canonical);
    const name = path.basename(canonical) || canonical;
    return {
      id,
      name,
      kind: detectFolderKind(canonical),
    };
  };

  const collectRegisterableFilePaths = (
    rawPaths: readonly string[],
  ): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const rawPath of rawPaths) {
      const canonical = canonicalizeFilePath(rawPath);
      if (!canonical) continue;
      // Never register internal Core dataDir files (such as ipc.json containing ownerToken).
      if (isSameOrSubpath(canonical, coreManager.dataDir)) continue;
      const key =
        process.platform === 'win32' ? canonical.toLowerCase() : canonical;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(canonical);
      if (out.length >= MAX_DROPPED_PATHS) break;
    }
    return out;
  };

  const registerAttachmentsInBatches = async (
    source: 'picker' | 'drop',
    validPaths: readonly string[],
  ): Promise<readonly AttachmentRef[]> => {
    const deduped = new Map<string, AttachmentRef>();
    for (
      let i = 0;
      i < validPaths.length;
      i += CORE_ATTACHMENT_REGISTER_BATCH_SIZE
    ) {
      const batch = validPaths.slice(
        i,
        i + CORE_ATTACHMENT_REGISTER_BATCH_SIZE,
      );
      const registered = await coreManager.registerAttachments({
        source,
        paths: batch,
      });
      for (const ref of registered) {
        deduped.set(ref.id, ref);
      }
    }
    return [...deduped.values()];
  };

  const redeemCustomProviderDraft = (
    draft: CliProviderDraft,
    providerId?: string,
  ): CoreProviderSecretDraft => {
    const { credentialEditId, ...spec } = draft;
    if (!credentialEditId) {
      return spec;
    }
    const apiKey = credentialManager.consumeCredentialEdit(credentialEditId, {
      kind: 'custom',
      ...(providerId ? { providerId } : {}),
      protocol: draft.protocol,
      baseUrl: draft.baseUrl,
    });
    return { ...spec, apiKey };
  };

  const cleanupSubscriptionsForContents = (contentsId: number): void => {
    const map = subscriptionsByContents.get(contentsId);
    if (!map) return;
    subscriptionsByContents.delete(contentsId);
    for (const unsubscribe of map.values()) {
      unsubscribe();
    }
  };

  const ensureSubscriptionMapForContents = (
    sender: Electron.WebContents,
  ): Map<string, () => void> => {
    const contentsId = sender.id;
    let contentsMap = subscriptionsByContents.get(contentsId);
    if (!contentsMap) {
      contentsMap = new Map<string, () => void>();
      subscriptionsByContents.set(contentsId, contentsMap);
    }
    if (!lifecycleCleanupsByContents.has(contentsId)) {
      const onDidStartNavigation = (
        navEvent: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
      ) => {
        if (navEvent.isMainFrame && !navEvent.isSameDocument) {
          cleanupSubscriptionsForContents(contentsId);
        }
      };
      const onRenderProcessGone = () => {
        cleanupSubscriptionsForContents(contentsId);
      };
      const onDestroyed = () => {
        cleanupSubscriptionsForContents(contentsId);
        lifecycleCleanupsByContents.delete(contentsId);
      };
      sender.on('did-start-navigation', onDidStartNavigation);
      sender.on('render-process-gone', onRenderProcessGone);
      sender.once('destroyed', onDestroyed);
      lifecycleCleanupsByContents.set(contentsId, () => {
        if (!sender.isDestroyed()) {
          sender.removeListener('did-start-navigation', onDidStartNavigation);
          sender.removeListener('render-process-gone', onRenderProcessGone);
          sender.removeListener('destroyed', onDestroyed);
        }
      });
    }
    return contentsMap;
  };

  const drafts = createDraftStore(coreManager.dataDir, safeStorage);
  const invokeHandlers: Array<
    [string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown]
  > = [
    [
      IPC_CHANNELS.draftsLoad,
      (event) => {
        assertTrustedSender(event);
        return drafts.load();
      },
    ],
    [
      IPC_CHANNELS.draftsSave,
      (event, entry) => {
        assertTrustedSender(event);
        return drafts.save(entry);
      },
    ],
    [
      IPC_CHANNELS.getSnapshot,
      (event) => {
        assertTrustedSender(event);
        return coreManager.getSnapshot();
      },
    ],
    [
      IPC_CHANNELS.stopAll,
      (event) => {
        assertTrustedSender(event);
        return coreManager.stopAll();
      },
    ],
    [
      IPC_CHANNELS.replyPermission,
      (event, id, input) => {
        assertTrustedSender(event);
        const validId = assertNonEmptyString(id, 'permissionId');
        return coreManager.replyPermission(
          validId,
          input as PermissionResponse,
        );
      },
    ],
    [
      IPC_CHANNELS.answerQuestions,
      (event, id, input) => {
        assertTrustedSender(event);
        const validId = assertNonEmptyString(id, 'questionId');
        return coreManager.answerQuestions(validId, input as QuestionResponse);
      },
    ],
    [
      IPC_CHANNELS.listTasks,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listTasks();
      },
    ],
    [
      IPC_CHANNELS.listLibrary,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listLibrary();
      },
    ],
    [
      IPC_CHANNELS.openArtifact,
      async (event, artifactId, rawMode) => {
        assertTrustedSender(event);
        const validId = assertNonEmptyString(artifactId, 'artifactId');
        let mode: 'miniapp' | 'system' | 'link' | undefined;
        if (rawMode !== undefined) {
          if (
            rawMode !== 'miniapp' &&
            rawMode !== 'system' &&
            rawMode !== 'link'
          ) {
            throw new Error('mode must be "miniapp", "system", or "link".');
          }
          mode = rawMode;
        }
        const opened = await coreManager.openArtifact(validId, mode);
        if (mode !== undefined && opened.mode !== mode) {
          throw new Error(
            `成果打开模式不匹配：请求 "${mode}"，返回 "${opened.mode}"。`,
          );
        }
        if (opened.mode === 'link') {
          let parsed: URL;
          try {
            parsed = new URL(opened.url);
          } catch {
            throw new Error('Unsupported artifact URL.');
          }
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error('Unsupported artifact URL protocol.');
          }
          await shell.openExternal(parsed.toString());
          return {
            mode: 'link' as const,
            artifactId: opened.artifactId,
            url: opened.url,
            title: opened.title,
          };
        }
        if (opened.mode === 'system') {
          // Host path stays strictly in Electron Main and is NEVER returned to Renderer.
          // Preserve the exact Core-verified realpath without `.trim()` (POSIX filenames may end in whitespace).
          const hostPath = opened.hostPath;
          if (
            typeof hostPath !== 'string' ||
            hostPath.trim().length === 0 ||
            !path.isAbsolute(hostPath)
          ) {
            throw new Error('无法定位已授权的本地文件路径。');
          }
          const err = await shell.openPath(hostPath);
          if (err) {
            throw new Error(`系统打开文件失败：${err}`);
          }
          return {
            mode: 'system' as const,
            artifactId: opened.artifactId,
            title: opened.title,
            authorized: true as const,
          };
        }
        return {
          mode: 'miniapp' as const,
          artifactId: opened.artifactId,
          appId: opened.appId,
          title: opened.title,
          ...(opened.kind ? { kind: opened.kind } : {}),
          ...(opened.spaceId ? { spaceId: opened.spaceId } : {}),
          ...(opened.spaceName ? { spaceName: opened.spaceName } : {}),
          ...(opened.attachment ? { attachment: opened.attachment } : {}),
        };
      },
    ],
    [
      IPC_CHANNELS.searchHistory,
      (event, q) => {
        assertTrustedSender(event);
        const query = typeof q === 'string' ? q : '';
        return coreManager.searchHistory(query);
      },
    ],
    [
      IPC_CHANNELS.queryHistory,
      (event, q, options) => {
        assertTrustedSender(event);
        const query = typeof q === 'string' ? q : '';
        const validated = assertHistorySearchOptions(options);
        return coreManager.queryHistory(query, validated);
      },
    ],
    [
      IPC_CHANNELS.locateHistoryEntry,
      (event, entryId, contextRadius) => {
        assertTrustedSender(event);
        const validEntryId = assertNonEmptyString(entryId, 'entryId');
        let radius: number | undefined;
        if (contextRadius !== undefined) {
          if (
            typeof contextRadius !== 'number' ||
            !Number.isSafeInteger(contextRadius) ||
            contextRadius < 0 ||
            contextRadius > 20
          ) {
            throw new Error(
              'Invalid contextRadius: expected integer between 0 and 20.',
            );
          }
          radius = contextRadius;
        }
        return coreManager.locateHistoryEntry(validEntryId, radius);
      },
    ],
    [
      IPC_CHANNELS.historyDeleteEntry,
      (event, entryId) => {
        assertTrustedSender(event);
        const validEntryId = assertSafePathSegment(entryId, 'entryId');
        return coreManager.deleteHistoryEntry(validEntryId);
      },
    ],
    [
      IPC_CHANNELS.markNoticeRead,
      (event, noticeId) => {
        assertTrustedSender(event);
        return coreManager.markNoticeRead(
          assertNonEmptyString(noticeId, 'noticeId'),
        );
      },
    ],
    [
      IPC_CHANNELS.readMessages,
      (event, sessionId) => {
        assertTrustedSender(event);
        return coreManager.readMessages(
          assertNonEmptyString(sessionId, 'sessionId'),
        );
      },
    ],
    [
      IPC_CHANNELS.listMiniApps,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listMiniApps();
      },
    ],
    [
      IPC_CHANNELS.getMiniAppDetail,
      (event, appId): Promise<DetailState> => {
        assertTrustedSender(event);
        return coreManager.getMiniAppDetail(
          assertNonEmptyString(appId, 'appId'),
        );
      },
    ],
    [
      IPC_CHANNELS.updateMiniAppPlugins,
      (event, appId, pluginIds) => {
        assertTrustedSender(event);
        return coreManager.updateMiniAppPlugins(
          assertNonEmptyString(appId, 'appId'),
          assertStringArray(pluginIds, 'pluginIds'),
        );
      },
    ],
    [
      IPC_CHANNELS.openMiniApp,
      async (event, appId, rawOptions): Promise<void> => {
        assertTrustedSender(event);
        const validAppId = assertNonEmptyString(appId, 'appId');
        let options: { readonly artifactId?: string } | undefined;
        if (rawOptions !== undefined) {
          if (
            typeof rawOptions !== 'object' ||
            rawOptions === null ||
            Array.isArray(rawOptions)
          ) {
            throw new Error('openMiniApp options must be an object.');
          }
          const rec = rawOptions as Record<string, unknown>;
          if (rec.artifactId !== undefined) {
            options = {
              artifactId: assertNonEmptyString(rec.artifactId, 'artifactId'),
            };
          }
        }
        // Launch coordinates, viewToken, and loopback credentials remain strictly in Main.
        if (miniAppViewManager) {
          await miniAppViewManager.openMiniApp(validAppId, options);
        } else {
          await coreManager.openMiniApp(validAppId, options);
        }
      },
    ],
    [
      IPC_CHANNELS.stopMiniApp,
      async (event, appId): Promise<void> => {
        assertTrustedSender(event);
        const validAppId = assertNonEmptyString(appId, 'appId');
        await miniAppViewManager?.closeMiniApp(validAppId);
        await coreManager.stopMiniApp(validAppId);
      },
    ],
    [
      IPC_CHANNELS.chooseFolder,
      async (event): Promise<FolderRef | undefined> => {
        assertTrustedSender(event);
        const win = getMainWindow();
        const result = win
          ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
          : await dialog.showOpenDialog({ properties: ['openDirectory'] });
        const selectedPath = result.filePaths[0];
        if (result.canceled || !selectedPath) return undefined;
        return registerResolvedFolder(selectedPath);
      },
    ],
    [
      IPC_CHANNELS.resolveDroppedFiles,
      (event, paths): readonly FolderRef[] => {
        assertTrustedSender(event);
        // Only invoked from sandboxed preload after verifying isTrusted native drop + webUtils.getPathForFile.
        const rawPaths = assertStringArray(paths, 'paths', MAX_DROPPED_PATHS);
        const deduped = new Map<string, FolderRef>();
        for (const rawPath of rawPaths) {
          const ref = registerResolvedFolder(rawPath);
          if (ref && !deduped.has(ref.id)) {
            deduped.set(ref.id, ref);
          }
        }
        return [...deduped.values()];
      },
    ],
    [
      IPC_CHANNELS.getSettings,
      (event) => {
        assertTrustedSender(event);
        return coreManager.getSettings();
      },
    ],
    [
      IPC_CHANNELS.updateSettings,
      async (event, rawChange): Promise<Settings> => {
        assertTrustedSender(event);
        if (!rawChange || typeof rawChange !== 'object') {
          throw new Error('Invalid settings change payload.');
        }
        const change = rawChange as SettingsChange;
        if (
          change.kind === 'preferences' &&
          change.preferences?.palette !== undefined &&
          !isColorPalette(change.preferences.palette)
        ) {
          throw new Error('Invalid preferences.palette.');
        }
        if (change.kind === 'grant-folder') {
          const folderId = change.folder?.id;
          const canonicalPath = folderId
            ? resolvedFolders.get(folderId)
            : undefined;
          let granted: Settings;
          if (canonicalPath) {
            granted = await coreManager.grantFolder({
              folder: change.folder,
              path: canonicalPath,
              access: change.access,
            });
          } else {
            const currentSettings = await coreManager.getSettings();
            const existingGrant = currentSettings.files.folders.find(
              (item) => item.folder.id === folderId,
            );
            if (!existingGrant) {
              throw new Error(
                'Folder must be selected via chooseFolder or a native file drop before granting access.',
              );
            }
            granted = await coreManager.updateSettings({
              kind: 'grant-folder',
              folder: existingGrant.folder,
              access: change.access,
            });
          }
          if (folderId) {
            hookConfigManager.invalidateFolderGrant(folderId);
          }
          return granted;
        }
        const updated = await coreManager.updateSettings(change);
        if (change.kind === 'revoke-folder') {
          resolvedFolders.delete(change.folderId);
          hookConfigManager.invalidateFolderGrant(change.folderId);
        } else if (change.kind === 'connection' && change.enabled === false) {
          await miniAppViewManager
            ?.closeMiniApp(change.id)
            .catch(() => undefined);
        } else if (change.kind === 'preferences') {
          onPreferencesChange?.(updated.preferences);
        }
        return updated;
      },
    ],
    [
      IPC_CHANNELS.realtimePickAttachments,
      async (event): Promise<readonly AttachmentRef[]> => {
        assertTrustedSender(event);
        const win = getMainWindow();
        const result = win
          ? await dialog.showOpenDialog(win, {
              properties: ['openFile', 'multiSelections'],
            })
          : await dialog.showOpenDialog({
              properties: ['openFile', 'multiSelections'],
            });
        if (result.canceled || result.filePaths.length === 0) return [];
        const validPaths = collectRegisterableFilePaths(result.filePaths);
        if (validPaths.length === 0) return [];
        return registerAttachmentsInBatches('picker', validPaths);
      },
    ],
    [
      IPC_CHANNELS.realtimeRegisterDroppedAttachments,
      async (event, paths): Promise<readonly AttachmentRef[]> => {
        assertTrustedSender(event);
        // Only invoked from sandboxed preload after consuming Chromium-trusted OS drop paths.
        const rawPaths = assertStringArray(paths, 'paths', MAX_DROPPED_PATHS);
        const validPaths = collectRegisterableFilePaths(rawPaths);
        if (validPaths.length === 0) return [];
        return registerAttachmentsInBatches('drop', validPaths);
      },
    ],
    [
      IPC_CHANNELS.realtimeSend,
      async (event, conversationId, input) => {
        assertTrustedSender(event);
        const id = assertNonEmptyString(conversationId, 'conversationId');
        const result = await coreManager.sendConversationMessage(
          id,
          assertSendConversationInput(input),
        );
        drafts.admit(id, result.requestId);
        return result;
      },
    ],
    [
      IPC_CHANNELS.realtimeListQueue,
      (event, conversationId) => {
        assertTrustedSender(event);
        return coreManager.listQueue(
          assertNonEmptyString(conversationId, 'conversationId'),
        );
      },
    ],
    [
      IPC_CHANNELS.realtimeUpdateQueuedMessage,
      (event, conversationId, messageId, input) => {
        assertTrustedSender(event);
        return coreManager.updateQueuedMessage(
          assertNonEmptyString(conversationId, 'conversationId'),
          assertNonEmptyString(messageId, 'messageId'),
          assertUpdateQueuedMessageInput(input),
        );
      },
    ],
    [
      IPC_CHANNELS.realtimeReorderQueuedMessages,
      (event, conversationId, input) => {
        assertTrustedSender(event);
        return coreManager.reorderQueuedMessages(
          assertNonEmptyString(conversationId, 'conversationId'),
          assertReorderQueuedMessagesInput(input),
        );
      },
    ],
    [
      IPC_CHANNELS.realtimeDeleteQueuedMessage,
      (event, conversationId, messageId, input) => {
        assertTrustedSender(event);
        return coreManager.deleteQueuedMessage(
          assertNonEmptyString(conversationId, 'conversationId'),
          assertNonEmptyString(messageId, 'messageId'),
          assertDeleteQueuedMessageInput(input),
        );
      },
    ],
    [
      IPC_CHANNELS.realtimeStopCurrent,
      (event, conversationId) => {
        assertTrustedSender(event);
        return coreManager.stopCurrent(
          assertNonEmptyString(conversationId, 'conversationId'),
        );
      },
    ],
    [
      IPC_CHANNELS.realtimeStopTask,
      (event, taskId) => {
        assertTrustedSender(event);
        return coreManager.stopTask(assertNonEmptyString(taskId, 'taskId'));
      },
    ],
    [
      IPC_CHANNELS.realtimeCompactConversation,
      (event, conversationId, customInstructions) => {
        assertTrustedSender(event);
        if (
          customInstructions !== undefined &&
          typeof customInstructions !== 'string'
        ) {
          throw new Error(
            'Invalid customInstructions: expected string or undefined.',
          );
        }
        return coreManager.compactConversation(
          assertNonEmptyString(conversationId, 'conversationId'),
          customInstructions,
        );
      },
    ],
    [
      IPC_CHANNELS.realtimePrepareTurnOver,
      (event, conversationId) => {
        assertTrustedSender(event);
        return coreManager.prepareTurnOver(
          assertNonEmptyString(conversationId, 'conversationId'),
        );
      },
    ],
    [
      IPC_CHANNELS.realtimeTurnOver,
      (event, conversationId, input) => {
        assertTrustedSender(event);
        return coreManager.confirmTurnOver(
          assertNonEmptyString(conversationId, 'conversationId'),
          assertConfirmTurnOverInput(input),
        );
      },
    ],
    [
      IPC_CHANNELS.cliAccountGetStatus,
      (event) => {
        assertTrustedSender(event);
        return coreManager.getCliAccountStatus();
      },
    ],
    [
      IPC_CHANNELS.cliAccountSetMiniMaxSource,
      (event, source) => {
        assertTrustedSender(event);
        return coreManager.setMiniMaxModelSource(
          assertMiniMaxModelSource(source),
        );
      },
    ],
    [
      IPC_CHANNELS.cliAccountBeginCredentialEdit,
      (event, target) => {
        assertTrustedSender(event);
        return credentialManager.beginCredentialEdit(
          assertCredentialEditTarget(target),
        );
      },
    ],
    [
      IPC_CHANNELS.cliAccountSetMiniMaxApiKey,
      (event, rawInput) => {
        assertTrustedSender(event);
        if (!rawInput || typeof rawInput !== 'object') {
          throw new Error('Invalid setMiniMaxApiKey input.');
        }
        const candidate = rawInput as Record<string, unknown>;
        const credentialEditId = assertNonEmptyString(
          candidate.credentialEditId,
          'credentialEditId',
        );
        if (typeof candidate.saveAndUse !== 'boolean') {
          throw new Error('Invalid saveAndUse: expected boolean.');
        }
        const apiKey = credentialManager.consumeCredentialEdit(
          credentialEditId,
          {
            kind: 'minimax',
          },
        );
        return coreManager.setMiniMaxApiKey({
          apiKey,
          saveAndUse: candidate.saveAndUse,
        });
      },
    ],
    [
      IPC_CHANNELS.cliAccountRemoveMiniMaxApiKey,
      (event) => {
        assertTrustedSender(event);
        return coreManager.removeMiniMaxApiKey();
      },
    ],
    [
      IPC_CHANNELS.cliAccountStartOAuth,
      async (event, rawInput): Promise<CliOAuthState> => {
        assertTrustedSender(event);
        const input = assertCliOAuthStartInput(rawInput);
        const started = await coreManager.startCliOAuth(input);
        if (started.state.state !== 'authorizing') {
          return started.state;
        }
        const providerLabel =
          input.provider === 'minimax' ? 'MiniMax' : 'Codex';
        const completeUrl = started.launch?.verificationUrlComplete;
        const baseUrl = started.launch?.verificationUrl;
        const authUrl = completeUrl || baseUrl;
        const userCode = started.launch?.userCode?.trim() || undefined;

        if (!authUrl) {
          await coreManager
            .cancelCliOAuth({
              provider: input.provider,
              attemptId: started.state.attemptId,
            })
            .catch(() => undefined);
          return { state: 'failed', reason: '获取授权链接超时，请稍后重试。' };
        }

        if (started.state.interaction === 'browser') {
          try {
            await credentialManager.openExternalAuthorizationUrl(authUrl);
          } catch (err) {
            await coreManager
              .cancelCliOAuth({
                provider: input.provider,
                attemptId: started.state.attemptId,
              })
              .catch(() => undefined);
            return {
              state: 'failed',
              reason:
                err instanceof Error ? err.message : '无法打开浏览器授权页面',
            };
          }
          // If only a plain verificationUrl + separate userCode was provided, show the trusted
          // device confirmation window so the user can view/copy the userCode and confirm.
          if (!completeUrl && userCode) {
            let confirmed = false;
            try {
              confirmed =
                await credentialManager.promptDeviceAuthorizationConfirmation({
                  providerLabel,
                  authorizationUrl: authUrl,
                  userCode,
                  autoOpenedBrowser: true,
                });
            } catch (err) {
              await coreManager
                .cancelCliOAuth({
                  provider: input.provider,
                  attemptId: started.state.attemptId,
                })
                .catch(() => undefined);
              return {
                state: 'failed',
                reason:
                  err instanceof Error ? err.message : '打开授权确认窗口失败',
              };
            }
            if (!confirmed) {
              return coreManager.cancelCliOAuth({
                provider: input.provider,
                attemptId: started.state.attemptId,
              });
            }
            return coreManager.completeCliOAuth({
              provider: input.provider,
              attemptId: started.state.attemptId,
            });
          }
          return started.state;
        }

        // Manual interaction: display safe URL + device userCode for user confirmation (no bogus code input).
        let confirmed = false;
        try {
          confirmed =
            await credentialManager.promptDeviceAuthorizationConfirmation({
              providerLabel,
              authorizationUrl: authUrl,
              userCode,
              autoOpenedBrowser: false,
            });
        } catch (err) {
          await coreManager
            .cancelCliOAuth({
              provider: input.provider,
              attemptId: started.state.attemptId,
            })
            .catch(() => undefined);
          return {
            state: 'failed',
            reason: err instanceof Error ? err.message : '打开授权确认窗口失败',
          };
        }
        if (!confirmed) {
          return coreManager.cancelCliOAuth({
            provider: input.provider,
            attemptId: started.state.attemptId,
          });
        }
        return coreManager.completeCliOAuth({
          provider: input.provider,
          attemptId: started.state.attemptId,
        });
      },
    ],
    [
      IPC_CHANNELS.cliAccountCancelOAuth,
      (event, provider, attemptId) => {
        assertTrustedSender(event);
        return coreManager.cancelCliOAuth({
          provider: assertCliOAuthProvider(provider),
          attemptId: assertNonEmptyString(attemptId, 'attemptId'),
        });
      },
    ],
    [
      IPC_CHANNELS.cliAccountLogout,
      async (event, provider): Promise<CliOAuthState> => {
        assertTrustedSender(event);
        const res = await coreManager.logoutCliOAuth({
          provider: assertCliOAuthProvider(provider),
        });
        // Never forward Core's private logoutUrl to the Shell UI Renderer.
        return res.state;
      },
    ],
    [
      IPC_CHANNELS.cliAccountListProviderPresets,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listCliProviderPresets();
      },
    ],
    [
      IPC_CHANNELS.cliAccountListProviders,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listCliProviders();
      },
    ],
    [
      IPC_CHANNELS.cliAccountCreateProvider,
      (event, rawDraft) => {
        assertTrustedSender(event);
        const draft = assertCliProviderDraft(rawDraft);
        return coreManager.createCliProvider(redeemCustomProviderDraft(draft));
      },
    ],
    [
      IPC_CHANNELS.cliAccountUpdateProvider,
      (event, id, rawUpdate) => {
        assertTrustedSender(event);
        const providerId = assertNonEmptyString(id, 'providerId');
        const update = assertCliProviderUpdate(rawUpdate);
        return coreManager.updateCliProvider(providerId, {
          expectedRevision: update.expectedRevision,
          provider: redeemCustomProviderDraft(update.provider, providerId),
        });
      },
    ],
    [
      IPC_CHANNELS.cliAccountDeleteProvider,
      (event, id, expectedRevision) => {
        assertTrustedSender(event);
        return coreManager.deleteCliProvider(
          assertNonEmptyString(id, 'providerId'),
          {
            expectedRevision: assertNonEmptyString(
              expectedRevision,
              'expectedRevision',
            ),
          },
        );
      },
    ],
    [
      IPC_CHANNELS.cliAccountDiscoverProviderModels,
      (event, rawTarget, rawDraft) => {
        assertTrustedSender(event);
        const target = assertCliProviderCandidateTarget(rawTarget);
        const draft = assertCliProviderDraft(rawDraft);
        const providerId =
          target.kind === 'existing' ? target.providerId : undefined;
        return coreManager.discoverCliProviderModels({
          target,
          provider: redeemCustomProviderDraft(draft, providerId),
        });
      },
    ],
    [
      IPC_CHANNELS.cliAccountSaveProviderCandidate,
      (event, candidateId, rawTarget, rawModelIds) => {
        assertTrustedSender(event);
        const validCandidateId = assertNonEmptyString(
          candidateId,
          'candidateId',
        );
        const target = assertCliProviderCandidateTarget(rawTarget);
        const modelIds = assertStringArray(
          rawModelIds,
          'modelIds',
          MAX_PROVIDER_MODELS,
        ).map((entry) => assertNonEmptyString(entry, 'modelIds[]'));
        return coreManager.saveCliProviderCandidate(validCandidateId, {
          target,
          modelIds,
        });
      },
    ],
    [
      IPC_CHANNELS.cliAccountTestProvider,
      (event, id, modelId) => {
        assertTrustedSender(event);
        const providerId = assertNonEmptyString(id, 'providerId');
        const validModelId =
          modelId !== undefined
            ? assertNonEmptyString(modelId, 'modelId')
            : undefined;
        return coreManager.testCliProvider(
          providerId,
          validModelId ? { modelId: validModelId } : {},
        );
      },
    ],
    [
      IPC_CHANNELS.cliAccountListModels,
      (event, conversationId) => {
        assertTrustedSender(event);
        const validConversationId =
          conversationId !== undefined
            ? assertNonEmptyString(conversationId, 'conversationId')
            : undefined;
        return coreManager.listCliModels(validConversationId);
      },
    ],
    [
      IPC_CHANNELS.cliAccountSelectModel,
      (event, rawSelection, conversationId) => {
        assertTrustedSender(event);
        const selection = assertCliModelSelection(rawSelection);
        const validConversationId =
          conversationId !== undefined
            ? assertNonEmptyString(conversationId, 'conversationId')
            : undefined;
        return coreManager.selectCliModel({
          selection,
          ...(validConversationId
            ? { conversationId: validConversationId }
            : {}),
        });
      },
    ],
    [
      IPC_CHANNELS.cliAccountGetAdvisor,
      (event) => {
        assertTrustedSender(event);
        return coreManager.getCliAdvisor();
      },
    ],
    [
      IPC_CHANNELS.cliAccountSetAdvisorEnabled,
      (event, enabled) => {
        assertTrustedSender(event);
        if (typeof enabled !== 'boolean') {
          throw new Error('Invalid enabled: expected boolean.');
        }
        return coreManager.setCliAdvisorEnabled(enabled);
      },
    ],
    [
      IPC_CHANNELS.cliAccountSelectAdvisor,
      (event, rawModel) => {
        assertTrustedSender(event);
        return coreManager.selectCliAdvisor({
          model: assertCliModelSelection(rawModel, 'model'),
        });
      },
    ],
    [
      IPC_CHANNELS.cliSecurityGetPermissionMode,
      (event, conversationId) => {
        assertTrustedSender(event);
        const validConversationId =
          conversationId !== undefined
            ? assertNonEmptyString(conversationId, 'conversationId')
            : undefined;
        return coreManager.getCliPermissionMode(validConversationId);
      },
    ],
    [
      IPC_CHANNELS.cliSecuritySetPermissionMode,
      (event, mode, conversationId) => {
        assertTrustedSender(event);
        const validMode = assertCliPermissionMode(mode);
        const validConversationId =
          conversationId !== undefined
            ? assertNonEmptyString(conversationId, 'conversationId')
            : undefined;
        return coreManager.setCliPermissionMode({
          mode: validMode,
          ...(validConversationId
            ? { conversationId: validConversationId }
            : {}),
        });
      },
    ],
    [
      IPC_CHANNELS.cliSecurityGetPermissionOptions,
      (event, requestId) => {
        assertTrustedSender(event);
        return coreManager.getCliPermissionOptions(
          assertNonEmptyString(requestId, 'requestId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliSecurityReplyPermission,
      (event, requestId, decision) => {
        assertTrustedSender(event);
        return coreManager.replyCliPermission(
          assertNonEmptyString(requestId, 'requestId'),
          { decision: assertCliPermissionDecision(decision) },
        );
      },
    ],
    [
      IPC_CHANNELS.cliSecurityListRules,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listCliPermissionRules();
      },
    ],
    [
      IPC_CHANNELS.cliSecurityChangeRule,
      (event, rawChange) => {
        assertTrustedSender(event);
        return coreManager.changeCliPermissionRule(
          assertCliPermissionRuleChange(rawChange),
        );
      },
    ],
    [
      IPC_CHANNELS.cliSecurityGrantFolder,
      async (event, rawFolder, rawAccess): Promise<readonly FolderGrant[]> => {
        assertTrustedSender(event);
        const folder = assertFolderRef(rawFolder, 'folder');
        const access = assertFolderAccess(rawAccess, 'access');
        const canonicalPath = resolvedFolders.get(folder.id);
        let updated: Settings;
        if (canonicalPath) {
          updated = await coreManager.grantFolder({
            folder,
            path: canonicalPath,
            access,
          });
        } else {
          const currentSettings = await coreManager.getSettings();
          const existingGrant = currentSettings.files.folders.find(
            (item) => item.folder.id === folder.id,
          );
          if (!existingGrant) {
            throw new Error(
              'Folder must be selected via chooseFolder or a native file drop before granting access.',
            );
          }
          updated = await coreManager.updateSettings({
            kind: 'grant-folder',
            folder: existingGrant.folder,
            access,
          });
        }
        hookConfigManager.invalidateFolderGrant(folder.id);
        return updated.files.folders;
      },
    ],
    [
      IPC_CHANNELS.cliSecurityRevokeFolder,
      async (event, rawFolderId): Promise<readonly FolderGrant[]> => {
        assertTrustedSender(event);
        const folderId = assertNonEmptyString(rawFolderId, 'folderId');
        const updated = await coreManager.updateSettings({
          kind: 'revoke-folder',
          folderId,
        });
        resolvedFolders.delete(folderId);
        hookConfigManager.invalidateFolderGrant(folderId);
        return updated.files.folders;
      },
    ],
    [
      IPC_CHANNELS.cliSecurityGetSandbox,
      (event) => {
        assertTrustedSender(event);
        return coreManager.getCliSandbox();
      },
    ],
    [
      IPC_CHANNELS.cliSecurityConfigureSandbox,
      (event, rawConfig) => {
        assertTrustedSender(event);
        return coreManager.configureCliSandbox(
          assertCliSandboxConfig(rawConfig),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatSend,
      (event, conversationId, rawInput) => {
        assertTrustedSender(event);
        return coreManager.sendCliChat(
          assertNonEmptyString(conversationId, 'conversationId'),
          assertCliChatSendInput(rawInput),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatGetPlan,
      (event, conversationId) => {
        assertTrustedSender(event);
        return coreManager.getCliPlan(
          assertNonEmptyString(conversationId, 'conversationId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatGetGoal,
      (event, conversationId) => {
        assertTrustedSender(event);
        return coreManager.getCliGoal(
          assertNonEmptyString(conversationId, 'conversationId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatCreateGoal,
      (event, conversationId, rawInput) => {
        assertTrustedSender(event);
        return coreManager.createCliGoal(
          assertNonEmptyString(conversationId, 'conversationId'),
          assertCliGoalInput(rawInput),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatUpdateGoal,
      (event, conversationId, goalId, rawInput) => {
        assertTrustedSender(event);
        return coreManager.updateCliGoal(
          assertNonEmptyString(conversationId, 'conversationId'),
          assertNonEmptyString(goalId, 'goalId'),
          assertCliGoalPatch(rawInput),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatDeleteGoal,
      (event, conversationId, goalId) => {
        assertTrustedSender(event);
        return coreManager.deleteCliGoal(
          assertNonEmptyString(conversationId, 'conversationId'),
          assertNonEmptyString(goalId, 'goalId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatGetUsage,
      (event, conversationId) => {
        assertTrustedSender(event);
        return coreManager.getCliUsage(
          assertNonEmptyString(conversationId, 'conversationId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatListSessions,
      (event, rawQuery) => {
        assertTrustedSender(event);
        return coreManager.listCliSessions(assertCliSessionListQuery(rawQuery));
      },
    ],
    [
      IPC_CHANNELS.cliChatGetSessionTree,
      (event, sessionId) => {
        assertTrustedSender(event);
        return coreManager.getCliSessionTree(
          assertNonEmptyString(sessionId, 'sessionId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatReadSession,
      (event, sessionId) => {
        assertTrustedSender(event);
        return coreManager.readCliSession(
          assertNonEmptyString(sessionId, 'sessionId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatUpdateSession,
      (event, sessionId, rawPatch) => {
        assertTrustedSender(event);
        return coreManager.updateCliSession(
          assertNonEmptyString(sessionId, 'sessionId'),
          assertCliSessionUpdatePatch(rawPatch),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatForkSession,
      (event, sessionId, rawInput) => {
        assertTrustedSender(event);
        return coreManager.forkCliSession(
          assertNonEmptyString(sessionId, 'sessionId'),
          assertCliSessionForkInput(rawInput),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatPreviewRewind,
      (event, sessionId, rawInput) => {
        assertTrustedSender(event);
        return coreManager.previewCliRewind(
          assertNonEmptyString(sessionId, 'sessionId'),
          assertCliSessionRewindInput(rawInput),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatRewindSession,
      (event, sessionId, previewId) => {
        assertTrustedSender(event);
        return coreManager.rewindCliSession(
          assertNonEmptyString(sessionId, 'sessionId'),
          {
            previewId: assertNonEmptyString(previewId, 'previewId'),
          },
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatEditMessage,
      (event, sessionId, messageId, text) => {
        assertTrustedSender(event);
        return coreManager.editCliMessage(
          assertNonEmptyString(sessionId, 'sessionId'),
          assertNonEmptyString(messageId, 'messageId'),
          { text: assertNonEmptyString(text, 'text') },
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatAskBtw,
      (event, conversationId, rawInput) => {
        assertTrustedSender(event);
        return coreManager.askCliBtw(
          assertNonEmptyString(conversationId, 'conversationId'),
          assertCliBtwInput(rawInput),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatGetBtw,
      (event, conversationId, btwId) => {
        assertTrustedSender(event);
        return coreManager.getCliBtw(
          assertNonEmptyString(conversationId, 'conversationId'),
          assertNonEmptyString(btwId, 'btwId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatGetFlag,
      (event, flag) => {
        assertTrustedSender(event);
        return coreManager.getCliChatFlag(assertCliChatFlag(flag));
      },
    ],
    [
      IPC_CHANNELS.cliChatSetFlag,
      (event, flag, enabled) => {
        assertTrustedSender(event);
        if (typeof enabled !== 'boolean') {
          throw new Error('Invalid enabled: expected boolean.');
        }
        return coreManager.setCliChatFlag(assertCliChatFlag(flag), { enabled });
      },
    ],
    [
      IPC_CHANNELS.cliChatListCommands,
      (event, conversationId) => {
        assertTrustedSender(event);
        return coreManager.listCliCommands(
          assertNonEmptyString(conversationId, 'conversationId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliChatExecuteCommand,
      (event, conversationId, rawInput) => {
        assertTrustedSender(event);
        return coreManager.executeCliCommand(
          assertNonEmptyString(conversationId, 'conversationId'),
          assertCliExecuteCommandInput(rawInput),
        );
      },
    ],
    // ---- P1-D: Extensions Center ----
    [
      IPC_CHANNELS.cliExtensionsListMcpServers,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listCliMcpServers();
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsGetMcpServer,
      (event, id) => {
        assertTrustedSender(event);
        return coreManager.getCliMcpServer(
          assertNonEmptyString(id, 'serverId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsBeginMcpServerEdit,
      async (event, id): Promise<CliMcpServerEdit | undefined> => {
        assertTrustedSender(event);
        if (id === undefined || id === null) {
          return mcpConfigManager.beginEdit({ mode: 'create' });
        }
        const serverId = assertNonEmptyString(id, 'serverId');
        const meta = await coreManager.getCliMcpServerEditMeta(serverId);
        if (!meta.editable) {
          throw new Error('仅个人配置的外部工具允许编辑。');
        }
        return mcpConfigManager.beginEdit({ mode: 'update', meta });
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsCreateMcpServer,
      (event, rawEdit) => {
        assertTrustedSender(event);
        const edit = assertCliMcpServerEditHandle(rawEdit);
        const draft = mcpConfigManager.consumeEdit(edit.configEditId, 'create');
        return coreManager.createCliMcpServer(toCoreMcpCreateInput(draft));
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsUpdateMcpServer,
      (event, id, rawEdit) => {
        assertTrustedSender(event);
        const serverId = assertNonEmptyString(id, 'serverId');
        const edit = assertCliMcpServerEditHandle(rawEdit);
        const draft = mcpConfigManager.consumeEdit(
          edit.configEditId,
          'update',
          serverId,
        );
        return coreManager.updateCliMcpServer(
          serverId,
          toCoreMcpUpdateInput(draft),
        );
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsSetMcpServerEnabled,
      (event, id, enabled) => {
        assertTrustedSender(event);
        if (typeof enabled !== 'boolean') {
          throw new Error('Invalid enabled: expected boolean.');
        }
        return coreManager.setCliMcpServerEnabled(
          assertNonEmptyString(id, 'serverId'),
          {
            enabled,
          },
        );
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsDeleteMcpServer,
      (event, id) => {
        assertTrustedSender(event);
        return coreManager.deleteCliMcpServer(
          assertNonEmptyString(id, 'serverId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsProbeMcpServer,
      (event, id) => {
        assertTrustedSender(event);
        return coreManager.probeCliMcpServer(
          assertNonEmptyString(id, 'serverId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsGetSessionMcp,
      (event, conversationId) => {
        assertTrustedSender(event);
        return coreManager.getCliSessionMcp(
          assertNonEmptyString(conversationId, 'conversationId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsSetSessionMcp,
      (event, conversationId, rawOverride) => {
        assertTrustedSender(event);
        return coreManager.setCliSessionMcp(
          assertNonEmptyString(conversationId, 'conversationId'),
          assertCliMcpSessionOverride(rawOverride),
        );
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsGetMcpAuth,
      (event, id) => {
        assertTrustedSender(event);
        return coreManager.getCliMcpAuth(assertNonEmptyString(id, 'serverId'));
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsStartMcpAuth,
      async (event, id): Promise<CliMcpAuthAttempt> => {
        assertTrustedSender(event);
        const serverId = assertNonEmptyString(id, 'serverId');
        const started = await coreManager.startCliMcpAuth(serverId, {});
        if (!started.launch) {
          return started.attempt;
        }
        let safeUrl: string;
        try {
          safeUrl = assertSafeMcpAuthUrl(started.launch.authUrl);
        } catch (err) {
          if (started.attempt.attemptId) {
            await coreManager
              .cancelCliMcpAuth(serverId, {
                attemptId: started.attempt.attemptId,
              })
              .catch(() => undefined);
          }
          throw err;
        }
        if (started.launch.requiresConfirmation) {
          let outcome: Awaited<
            ReturnType<typeof mcpConfigManager.promptOAuthLaunch>
          >;
          try {
            outcome = await mcpConfigManager.promptOAuthLaunch({
              serverName: started.launch.sourceLabel || serverId,
              authUrl: safeUrl,
              sourceLabel: started.launch.sourceLabel,
              authorizationHost: started.launch.authorizationHost,
              requiresConfirmation: true,
            });
          } catch (err) {
            if (started.attempt.attemptId) {
              await coreManager
                .cancelCliMcpAuth(serverId, {
                  attemptId: started.attempt.attemptId,
                })
                .catch(() => undefined);
            }
            throw err;
          }
          if (outcome.action === 'cancel') {
            if (started.attempt.attemptId) {
              return coreManager.cancelCliMcpAuth(serverId, {
                attemptId: started.attempt.attemptId,
              });
            }
            return { state: 'not-connected' };
          }
          if (outcome.action === 'complete' && started.attempt.attemptId) {
            return coreManager.completeCliMcpAuth(serverId, {
              attemptId: started.attempt.attemptId,
              callbackUrl: outcome.callbackUrl,
            });
          }
          return coreManager
            .getCliMcpAuth(serverId)
            .catch(() => started.attempt);
        }
        try {
          await mcpConfigManager.openExternalAuthUrl(safeUrl);
        } catch (err) {
          if (started.attempt.attemptId) {
            await coreManager
              .cancelCliMcpAuth(serverId, {
                attemptId: started.attempt.attemptId,
              })
              .catch(() => undefined);
          }
          throw err;
        }
        return started.attempt;
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsCancelMcpAuth,
      (event, id, attemptId) => {
        assertTrustedSender(event);
        return coreManager.cancelCliMcpAuth(
          assertNonEmptyString(id, 'serverId'),
          {
            attemptId: assertNonEmptyString(attemptId, 'attemptId'),
          },
        );
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsClearMcpAuth,
      (event, id) => {
        assertTrustedSender(event);
        return coreManager.clearCliMcpAuth(
          assertNonEmptyString(id, 'serverId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsListMarketplacePlugins,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listCliMarketplacePlugins();
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsListLocalPlugins,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listCliLocalPlugins();
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsListInstalledPlugins,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listCliInstalledPlugins();
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsPickLocalPlugin,
      async (
        event,
      ): Promise<
        | { readonly packageSelectionId: string; readonly name: string }
        | undefined
      > => {
        assertTrustedSender(event);
        const win = getMainWindow();
        const result = win
          ? await dialog.showOpenDialog(win, {
              title: '选择本地插件目录',
              properties: ['openDirectory'],
            })
          : await dialog.showOpenDialog({
              title: '选择本地插件目录',
              properties: ['openDirectory'],
            });
        const selectedDir = result.filePaths[0];
        if (result.canceled || !selectedDir) return undefined;
        return localPluginStore.registerSelectedDirectory(
          selectedDir,
          coreManager.dataDir,
        );
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsInstallPlugin,
      (event, rawInput) => {
        assertTrustedSender(event);
        const parsed = assertCliPluginInstallInput(rawInput);
        if (parsed.source === 'local' && 'packageSelectionId' in parsed) {
          const localDirectoryPath = localPluginStore.consumeSelection(
            parsed.packageSelectionId,
          );
          const coreInput: CorePluginInstallInput = {
            source: 'local',
            localDirectoryPath,
          };
          return coreManager.installCliPlugin(coreInput);
        }
        return coreManager.installCliPlugin(parsed);
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsSetPluginEnabled,
      async (event, id, enabled) => {
        assertTrustedSender(event);
        if (typeof enabled !== 'boolean') {
          throw new Error('Invalid enabled: expected boolean.');
        }
        const pluginId = assertNonEmptyString(id, 'pluginId');
        const updated = await coreManager.setCliPluginEnabled(pluginId, {
          enabled,
        });
        if (!enabled) {
          await miniAppViewManager
            ?.closeMiniApp(pluginId)
            .catch(() => undefined);
        }
        return updated;
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsUninstallPlugin,
      async (event, id): Promise<void> => {
        assertTrustedSender(event);
        const pluginId = assertNonEmptyString(id, 'pluginId');
        await miniAppViewManager?.closeMiniApp(pluginId).catch(() => undefined);
        await coreManager.uninstallCliPlugin(pluginId);
        // Clear isolated `persist:miniapp-<id>` session storage after successful uninstall.
        await (miniAppViewManager
          ? miniAppViewManager.clearMiniAppStorage(pluginId)
          : clearMiniAppPartitionStorage(pluginId, (partition) =>
              session.fromPartition(partition),
            )
        ).catch(() => undefined);
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsRefreshPlugins,
      (event) => {
        assertTrustedSender(event);
        return coreManager.refreshCliPlugins();
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsListSkills,
      (event, conversationId) => {
        assertTrustedSender(event);
        const validConvId =
          conversationId !== undefined
            ? assertNonEmptyString(conversationId, 'conversationId')
            : undefined;
        return coreManager.listCliSkills(validConvId);
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsSetSkillEnabled,
      (event, id, enabled) => {
        assertTrustedSender(event);
        if (typeof enabled !== 'boolean') {
          throw new Error('Invalid enabled: expected boolean.');
        }
        return coreManager.setCliSkillEnabled(
          assertNonEmptyString(id, 'skillId'),
          { enabled },
        );
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsListSkillHub,
      (event, query) => {
        assertTrustedSender(event);
        if (query !== undefined && typeof query !== 'string') {
          throw new Error('Invalid query: expected string.');
        }
        return coreManager.listCliSkillHub(query);
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsPreviewSkill,
      (event, rawSource) => {
        assertTrustedSender(event);
        return coreManager.previewCliSkill(
          assertCliSkillPreviewSource(rawSource),
        );
      },
    ],
    [
      IPC_CHANNELS.cliExtensionsInstallSkill,
      (event, previewId) => {
        assertTrustedSender(event);
        return coreManager.installCliSkill({
          previewId: assertNonEmptyString(previewId, 'previewId'),
        });
      },
    ],
    [
      IPC_CHANNELS.cliBridgesListCronDefinitions,
      (event, rawQuery) => {
        assertTrustedSender(event);
        return coreManager.listCliCronDefinitions(
          assertCliCronPageQuery(rawQuery),
        );
      },
    ],
    [
      IPC_CHANNELS.cliBridgesGetCronDefinition,
      (event, cronId) => {
        assertTrustedSender(event);
        return coreManager.getCliCronDefinition(
          assertNonEmptyString(cronId, 'cronId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliBridgesCreateCronDefinition,
      (event, rawInput) => {
        assertTrustedSender(event);
        return coreManager.createCliCronDefinition(
          assertCliCronInput(rawInput),
        );
      },
    ],
    [
      IPC_CHANNELS.cliBridgesUpdateCronDefinition,
      (event, cronId, rawInput) => {
        assertTrustedSender(event);
        return coreManager.updateCliCronDefinition(
          assertNonEmptyString(cronId, 'cronId'),
          assertCliCronPartialInput(rawInput),
        );
      },
    ],
    [
      IPC_CHANNELS.cliBridgesDeleteCronDefinition,
      (event, cronId) => {
        assertTrustedSender(event);
        return coreManager.deleteCliCronDefinition(
          assertNonEmptyString(cronId, 'cronId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliBridgesSetCronEnabled,
      (event, cronId, enabled) => {
        assertTrustedSender(event);
        if (typeof enabled !== 'boolean') {
          throw new Error('Invalid enabled: expected boolean.');
        }
        return coreManager.setCliCronEnabled(
          assertNonEmptyString(cronId, 'cronId'),
          {
            enabled,
          },
        );
      },
    ],
    [
      IPC_CHANNELS.cliBridgesTriggerCronRun,
      (event, cronId, requestId) => {
        assertTrustedSender(event);
        return coreManager.triggerCliCronRun(
          assertNonEmptyString(cronId, 'cronId'),
          {
            requestId: assertNonEmptyString(requestId, 'requestId'),
          },
        );
      },
    ],
    [
      IPC_CHANNELS.cliBridgesListCronRuns,
      (event, cronId, rawQuery) => {
        assertTrustedSender(event);
        return coreManager.listCliCronRuns(
          assertNonEmptyString(cronId, 'cronId'),
          assertCliCronPageQuery(rawQuery),
        );
      },
    ],
    [
      IPC_CHANNELS.cliBridgesListHooks,
      (event, rawRef) => {
        assertTrustedSender(event);
        const ref = assertCliHookScopeRef(rawRef, 'ref');
        return coreManager.listCliHooks(ref);
      },
    ],
    [
      IPC_CHANNELS.cliBridgesBeginHookEdit,
      async (event, rawScope, rawHookId, rawFolderId) => {
        assertTrustedSender(event);
        const scope = assertCliHookScope(rawScope, 'scope');
        if (scope === 'user' && rawFolderId !== undefined) {
          throw new Error('用户级钩子不允许指定项目文件夹。');
        }
        const folderId =
          scope === 'project'
            ? assertNonEmptyString(rawFolderId, 'folderId')
            : undefined;
        const hookId =
          rawHookId !== undefined
            ? assertNonEmptyString(rawHookId, 'hookId')
            : undefined;

        let folderName: string | undefined;
        let grantGeneration: number | undefined;
        if (scope === 'project' && folderId) {
          const settings = await coreManager.getSettings();
          const grant = settings.files.folders.find(
            (item) => item.folder.id === folderId,
          );
          if (!grant) {
            throw new Error(
              '所选项目文件夹未授权或已撤销，请先重新授权后再配置钩子。',
            );
          }
          if (grant.access !== 'read-write') {
            throw new Error(
              '所选项目文件夹当前为只读授权，请先升级为读写授权后再配置钩子。',
            );
          }
          folderName = grant.folder.name;
          grantGeneration =
            hookConfigManager.getFolderGrantGeneration(folderId);
        }

        const meta = await coreManager.getCliHookEditMeta({
          scope,
          ...(folderId ? { folderId } : {}),
          ...(hookId ? { hookId } : {}),
        });
        if (hookId && !meta.definition) {
          throw new Error('未找到目标钩子或无法读取其配置，请刷新列表后重试。');
        }

        return hookConfigManager.beginEdit(event.sender.id, {
          mode: hookId ? 'update' : 'create',
          scope,
          ...(folderId ? { folderId } : {}),
          ...(folderName ? { folderName } : {}),
          ...(grantGeneration !== undefined ? { grantGeneration } : {}),
          ...(meta.grantGeneration !== undefined
            ? { coreGrantGeneration: meta.grantGeneration }
            : {}),
          ...(hookId ? { hookId } : {}),
          expectedRevision: meta.revision,
          ...(meta.definition
            ? {
                event: meta.definition.event,
                ...(meta.definition.matcher !== undefined
                  ? { matcher: meta.definition.matcher }
                  : {}),
                command: meta.definition.command,
                ...(meta.definition.commandWindows !== undefined
                  ? { commandWindows: meta.definition.commandWindows }
                  : {}),
                ...(meta.definition.timeoutSeconds !== undefined
                  ? { timeoutSeconds: meta.definition.timeoutSeconds }
                  : {}),
                ...(meta.definition.name !== undefined
                  ? { name: meta.definition.name }
                  : {}),
              }
            : {}),
        });
      },
    ],
    [
      IPC_CHANNELS.cliBridgesCreateHook,
      async (event, rawInput) => {
        assertTrustedSender(event);
        const parsed = assertCliHookCreate(rawInput);
        const folderId =
          parsed.scope === 'project' ? parsed.folderId : undefined;
        let grantGeneration: number | undefined;
        if (parsed.scope === 'project' && folderId) {
          const settings = await coreManager.getSettings();
          const grant = settings.files.folders.find(
            (item) => item.folder.id === folderId,
          );
          if (!grant) {
            throw new Error('所选项目文件夹未授权或已撤销，无法保存钩子。');
          }
          if (grant.access !== 'read-write') {
            throw new Error(
              '所选项目文件夹当前为只读授权，请先升级为读写授权后再保存钩子。',
            );
          }
          grantGeneration =
            hookConfigManager.getFolderGrantGeneration(folderId);
        }
        const { draft, coreGrantGeneration } =
          hookConfigManager.consumeEditRecord(parsed.edit.editId, {
            senderId: event.sender.id,
            scope: parsed.scope,
            ...(folderId ? { folderId } : {}),
            ...(grantGeneration !== undefined ? { grantGeneration } : {}),
            mode: 'create',
            expectedRevision: parsed.expectedRevision,
          });
        return coreManager.createCliHook({
          ...(parsed.scope === 'project'
            ? {
                scope: 'project',
                folderId: parsed.folderId,
                ...(coreGrantGeneration !== undefined
                  ? { expectedGrantGeneration: coreGrantGeneration }
                  : {}),
              }
            : { scope: 'user' }),
          expectedRevision: parsed.expectedRevision,
          definition: toCoreHookDefinitionInput(draft),
        });
      },
    ],
    [
      IPC_CHANNELS.cliBridgesUpdateHook,
      async (event, rawInput) => {
        assertTrustedSender(event);
        const parsed = assertCliHookUpdate(rawInput);
        const folderId =
          parsed.scope === 'project' ? parsed.folderId : undefined;
        let grantGeneration: number | undefined;
        if (parsed.scope === 'project' && folderId) {
          const settings = await coreManager.getSettings();
          const grant = settings.files.folders.find(
            (item) => item.folder.id === folderId,
          );
          if (!grant) {
            throw new Error('所选项目文件夹未授权或已撤销，无法更新钩子。');
          }
          if (grant.access !== 'read-write') {
            throw new Error(
              '所选项目文件夹当前为只读授权，请先升级为读写授权后再更新钩子。',
            );
          }
          grantGeneration =
            hookConfigManager.getFolderGrantGeneration(folderId);
        }
        const { draft, coreGrantGeneration } =
          hookConfigManager.consumeEditRecord(parsed.edit.editId, {
            senderId: event.sender.id,
            scope: parsed.scope,
            ...(folderId ? { folderId } : {}),
            ...(grantGeneration !== undefined ? { grantGeneration } : {}),
            mode: 'update',
            hookId: parsed.hookId,
            expectedRevision: parsed.expectedRevision,
          });
        return coreManager.updateCliHook(parsed.hookId, {
          ...(parsed.scope === 'project'
            ? {
                scope: 'project',
                folderId: parsed.folderId,
                ...(coreGrantGeneration !== undefined
                  ? { expectedGrantGeneration: coreGrantGeneration }
                  : {}),
              }
            : { scope: 'user' }),
          expectedRevision: parsed.expectedRevision,
          definition: toCoreHookDefinitionInput(draft),
        });
      },
    ],
    [
      IPC_CHANNELS.cliBridgesDeleteHook,
      (event, rawInput) => {
        assertTrustedSender(event);
        const parsed = assertCliHookDelete(rawInput);
        return coreManager.deleteCliHook(parsed.hookId, {
          ...(parsed.scope === 'project'
            ? { scope: 'project', folderId: parsed.folderId }
            : { scope: 'user' }),
          expectedRevision: parsed.expectedRevision,
        });
      },
    ],
    [
      IPC_CHANNELS.cliBridgesSetHookEnabled,
      (event, rawInput) => {
        assertTrustedSender(event);
        const parsed = assertCliHookToggle(rawInput);
        return coreManager.setCliHookEnabled(parsed.hookId, {
          ...(parsed.scope === 'project'
            ? { scope: 'project', folderId: parsed.folderId }
            : { scope: 'user' }),
          expectedRevision: parsed.expectedRevision,
          enabled: parsed.enabled,
        });
      },
    ],
    [
      IPC_CHANNELS.cliBridgesSetHookScopeEnabled,
      (event, rawInput) => {
        assertTrustedSender(event);
        const parsed = assertCliHookScopeToggle(rawInput);
        return coreManager.setCliHookScopeEnabled({
          ...(parsed.scope === 'project'
            ? { scope: 'project', folderId: parsed.folderId }
            : { scope: 'user' }),
          expectedRevision: parsed.expectedRevision,
          enabled: parsed.enabled,
        });
      },
    ],
    [
      IPC_CHANNELS.cliBridgesGetSessionDiff,
      (event, id, messageId) => {
        assertTrustedSender(event);
        const convId = assertNonEmptyString(id, 'conversationId');
        const validMsgId =
          messageId !== undefined
            ? assertNonEmptyString(messageId, 'messageId')
            : undefined;
        return coreManager.getCliSessionDiff(convId, validMsgId);
      },
    ],
    [
      IPC_CHANNELS.cliBridgesGetTurnDiff,
      (event, id, rawSelector) => {
        assertTrustedSender(event);
        return coreManager.getCliTurnDiff(
          assertNonEmptyString(id, 'conversationId'),
          assertCliTurnDiffSelector(rawSelector),
        );
      },
    ],
    [
      IPC_CHANNELS.cliBridgesRevertTurnDiff,
      (event, id, changeSetId) => {
        assertTrustedSender(event);
        return coreManager.revertCliTurnDiff(
          assertNonEmptyString(id, 'conversationId'),
          {
            changeSetId: assertNonEmptyString(changeSetId, 'changeSetId'),
          },
        );
      },
    ],
    [
      IPC_CHANNELS.cliBridgesReapplyTurnDiff,
      (event, id, changeSetId) => {
        assertTrustedSender(event);
        return coreManager.reapplyCliTurnDiff(
          assertNonEmptyString(id, 'conversationId'),
          {
            changeSetId: assertNonEmptyString(changeSetId, 'changeSetId'),
          },
        );
      },
    ],
    [
      IPC_CHANNELS.cliBridgesGetMemoryConfig,
      (event) => {
        assertTrustedSender(event);
        return coreManager.getCliMemoryConfig();
      },
    ],
    [
      IPC_CHANNELS.cliBridgesUpdateMemoryConfig,
      (event, rawChange) => {
        assertTrustedSender(event);
        return coreManager.updateCliMemoryConfig(
          assertCliMemoryChange(rawChange),
        );
      },
    ],
    [
      IPC_CHANNELS.cliBridgesGetUserMemory,
      (event) => {
        assertTrustedSender(event);
        return coreManager.getCliUserMemory();
      },
    ],
    [
      IPC_CHANNELS.cliBridgesWriteUserMemory,
      (event, content) => {
        assertTrustedSender(event);
        if (typeof content !== 'string') {
          throw new Error('Invalid content: expected string.');
        }
        return coreManager.writeCliUserMemory({ content });
      },
    ],
    [
      IPC_CHANNELS.cliBridgesGetAgentMemory,
      (event, role) => {
        assertTrustedSender(event);
        return coreManager.getCliAgentMemory(assertCliMemoryRole(role));
      },
    ],
    [
      IPC_CHANNELS.cliBridgesWriteAgentMemory,
      (event, role, content) => {
        assertTrustedSender(event);
        const validRole = assertCliMemoryRole(role);
        if (typeof content !== 'string') {
          throw new Error('Invalid content: expected string.');
        }
        return coreManager.writeCliAgentMemory(validRole, { content });
      },
    ],
    [
      IPC_CHANNELS.cliBridgesListMemoryTopics,
      (event, role) => {
        assertTrustedSender(event);
        return coreManager.listCliMemoryTopics(assertCliMemoryRole(role));
      },
    ],
    [
      IPC_CHANNELS.cliBridgesGetMemoryTopic,
      (event, role, topicId) => {
        assertTrustedSender(event);
        return coreManager.getCliMemoryTopic(
          assertCliMemoryRole(role),
          assertNonEmptyString(topicId, 'topicId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliBridgesDeleteMemoryTopic,
      (event, role, topicId) => {
        assertTrustedSender(event);
        return coreManager.deleteCliMemoryTopic(
          assertCliMemoryRole(role),
          assertNonEmptyString(topicId, 'topicId'),
        );
      },
    ],
    [
      IPC_CHANNELS.cliBridgesListSandboxViolations,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listCliSandboxViolations();
      },
    ],
    [
      IPC_CHANNELS.workersListProfiles,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listWorkerProfiles();
      },
    ],
    [
      IPC_CHANNELS.workersUpdateProfiles,
      (event, rawInput) => {
        assertTrustedSender(event);
        return coreManager.updateWorkerProfiles(
          assertWorkerProfilesUpdateInput(rawInput),
        );
      },
    ],
    [
      IPC_CHANNELS.workersGetOccupancy,
      (event) => {
        assertTrustedSender(event);
        return coreManager.getWorkerOccupancy();
      },
    ],
    [
      IPC_CHANNELS.workersGetConcurrency,
      (event) => {
        assertTrustedSender(event);
        return coreManager.getWorkerConcurrency();
      },
    ],
    [
      IPC_CHANNELS.workersUpdateConcurrency,
      (event, rawInput) => {
        assertTrustedSender(event);
        return coreManager.updateWorkerConcurrency(
          assertWorkerConcurrencyUpdateInput(rawInput),
        );
      },
    ],
    [
      IPC_CHANNELS.workersListAdapters,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listWorkerAdapters();
      },
    ],
    [
      IPC_CHANNELS.workersListRetainedWorktrees,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listRetainedWorktrees();
      },
    ],
    [
      IPC_CHANNELS.workersCleanupRetainedWorktree,
      (event, id, rawOptions) => {
        assertTrustedSender(event);
        const safeId = assertSafePathSegment(id, 'worktreeId');
        const opts = assertRetainedWorktreeCleanupOptions(rawOptions);
        return coreManager.cleanupRetainedWorktree(safeId, opts);
      },
    ],
    [
      IPC_CHANNELS.swarmList,
      (event) => {
        assertTrustedSender(event);
        return coreManager.listSwarms();
      },
    ],
    [
      IPC_CHANNELS.swarmStart,
      (event, rawInput) => {
        assertTrustedSender(event);
        return coreManager.startSwarm(assertSwarmStartInput(rawInput));
      },
    ],
    [
      IPC_CHANNELS.swarmGet,
      (event, id) => {
        assertTrustedSender(event);
        return coreManager.getSwarm(assertSafePathSegment(id, 'swarmId'));
      },
    ],
    [
      IPC_CHANNELS.swarmListMessages,
      (event, id, sinceSeq, limit) => {
        assertTrustedSender(event);
        const safeId = assertSafePathSegment(id, 'swarmId');
        const query = assertSwarmMessagesQuery(sinceSeq, limit);
        return coreManager.listSwarmMessages(safeId, query);
      },
    ],
    [
      IPC_CHANNELS.swarmPostMessage,
      (event, id, text, options) => {
        assertTrustedSender(event);
        const safeId = assertSafePathSegment(id, 'swarmId');
        const payload = assertSwarmPostMessagePayload(text, options);
        return coreManager.postSwarmMessage(safeId, payload);
      },
    ],
    [
      IPC_CHANNELS.swarmStop,
      (event, id) => {
        assertTrustedSender(event);
        return coreManager.stopSwarm(assertSafePathSegment(id, 'swarmId'));
      },
    ],
    [
      IPC_CHANNELS.swarmFinish,
      (event, id, rawSummary) => {
        assertTrustedSender(event);
        const safeId = assertSafePathSegment(id, 'swarmId');
        const summary = assertSwarmFinishSummary(rawSummary);
        return coreManager.finishSwarm(safeId, summary);
      },
    ],
    [
      IPC_CHANNELS.swarmMemberStop,
      (event, swarmId, memberId) => {
        assertTrustedSender(event);
        const safeSwarmId = assertSafePathSegment(swarmId, 'swarmId');
        const safeMemberId = assertSafePathSegment(memberId, 'memberId');
        return coreManager.stopSwarmMember(safeSwarmId, safeMemberId);
      },
    ],
    [
      IPC_CHANNELS.swarmMemberKill,
      (event, swarmId, memberId) => {
        assertTrustedSender(event);
        const safeSwarmId = assertSafePathSegment(swarmId, 'swarmId');
        const safeMemberId = assertSafePathSegment(memberId, 'memberId');
        return coreManager.killSwarmMember(safeSwarmId, safeMemberId);
      },
    ],
    [
      IPC_CHANNELS.swarmDelete,
      (event, id, rawOptions) => {
        assertTrustedSender(event);
        const safeId = assertSafePathSegment(id, 'swarmId');
        const opts = assertSwarmDeleteOptions(rawOptions);
        return coreManager.deleteSwarm(safeId, opts);
      },
    ],
    [
      IPC_CHANNELS.swarmListDecisions,
      (event, id, rawOptions) => {
        assertTrustedSender(event);
        const safeId = assertSafePathSegment(id, 'swarmId');
        const opts = assertSwarmDecisionsOptions(rawOptions);
        return coreManager.listSwarmDecisions(safeId, opts);
      },
    ],
    [
      IPC_CHANNELS.swarmReplyDecision,
      (event, swarmId, decisionId, decision) => {
        assertTrustedSender(event);
        const safeSwarmId = assertSafePathSegment(swarmId, 'swarmId');
        const safeDecisionId = assertSafePathSegment(decisionId, 'decisionId');
        const validReply = assertSwarmDecisionReply(decision);
        return coreManager.replySwarmDecision(
          safeSwarmId,
          safeDecisionId,
          validReply,
        );
      },
    ],
  ];

  const advancedIpcEnabled =
    options.advancedIpcEnabled ?? isAdvancedIpcEnabled();
  const activeInvokeHandlers = filterIpcInvokeHandlers(
    invokeHandlers,
    advancedIpcEnabled,
  );

  for (const [channel, handler] of activeInvokeHandlers) {
    ipcMain.handle(channel, handler);
  }

  const onSubscribe = (
    event: IpcMainEvent,
    payload: { subscriptionId?: unknown; afterCursor?: unknown },
  ) => {
    try {
      assertTrustedSender(event);
    } catch {
      return;
    }
    const subscriptionId =
      typeof payload?.subscriptionId === 'string' &&
      payload.subscriptionId.trim().length > 0
        ? payload.subscriptionId.trim()
        : undefined;
    if (!subscriptionId) return;

    const afterCursor =
      typeof payload?.afterCursor === 'string' &&
      payload.afterCursor.trim().length > 0
        ? payload.afterCursor.trim()
        : undefined;

    const sender = event.sender;
    const contentsMap = ensureSubscriptionMapForContents(sender);

    // Replace existing subscription with the same ID if re-registered.
    contentsMap.get(subscriptionId)?.();

    const unsubscribe = coreManager.subscribeEvents(
      afterCursor ? { afterCursor } : {},
      (coreEvent: CoreEvent) => {
        if (sender.isDestroyed()) {
          unsubscribe();
          return;
        }
        sender.send(IPC_CHANNELS.eventsData, {
          subscriptionId,
          event: coreEvent,
        });
      },
      {
        onResyncRequired: (signal: CoreResyncRequiredEvent) => {
          if (sender.isDestroyed()) {
            unsubscribe();
            return;
          }
          sender.send(IPC_CHANNELS.eventsResyncRequired, {
            subscriptionId,
            event: signal,
          });
        },
      },
    );
    contentsMap.set(subscriptionId, unsubscribe);
  };

  const onUnsubscribe = (event: IpcMainEvent, subscriptionId: unknown) => {
    try {
      assertTrustedSender(event);
    } catch {
      return;
    }
    if (typeof subscriptionId !== 'string') return;
    const contentsMap = subscriptionsByContents.get(event.sender.id);
    const unsubscribe = contentsMap?.get(subscriptionId);
    if (unsubscribe) {
      contentsMap?.delete(subscriptionId);
      unsubscribe();
    }
  };

  const onQueueSubscribe = (
    event: IpcMainEvent,
    payload: {
      subscriptionId?: unknown;
      conversationId?: unknown;
      afterCursor?: unknown;
    },
  ) => {
    try {
      assertTrustedSender(event);
    } catch {
      return;
    }
    const subscriptionId =
      typeof payload?.subscriptionId === 'string' &&
      payload.subscriptionId.trim().length > 0
        ? payload.subscriptionId.trim()
        : undefined;
    const conversationId =
      typeof payload?.conversationId === 'string' &&
      payload.conversationId.trim().length > 0
        ? payload.conversationId.trim()
        : undefined;
    if (!subscriptionId || !conversationId) return;

    const afterCursor =
      typeof payload?.afterCursor === 'string' &&
      payload.afterCursor.trim().length > 0
        ? payload.afterCursor.trim()
        : undefined;

    const sender = event.sender;
    const contentsMap = ensureSubscriptionMapForContents(sender);

    const key = `queue:${subscriptionId}`;
    contentsMap.get(key)?.();

    const unsubscribe = coreManager.subscribeQueue(
      conversationId,
      afterCursor ? { afterCursor } : {},
      (queueEvent: ConversationQueueEvent) => {
        if (sender.isDestroyed()) {
          unsubscribe();
          return;
        }
        sender.send(IPC_CHANNELS.realtimeQueueData, {
          subscriptionId,
          event: queueEvent,
        });
      },
    );
    contentsMap.set(key, unsubscribe);
  };

  const onQueueUnsubscribe = (event: IpcMainEvent, subscriptionId: unknown) => {
    try {
      assertTrustedSender(event);
    } catch {
      return;
    }
    if (typeof subscriptionId !== 'string') return;
    const contentsMap = subscriptionsByContents.get(event.sender.id);
    const key = `queue:${subscriptionId}`;
    const unsubscribe = contentsMap?.get(key);
    if (unsubscribe) {
      contentsMap?.delete(key);
      unsubscribe();
    }
  };

  const onLayoutMode = (event: IpcMainEvent, mode: unknown) => {
    try {
      assertTrustedSender(event);
    } catch {
      return;
    }
    if (
      typeof mode === 'string' &&
      VALID_LAYOUT_MODES.has(mode as ShellLayoutMode)
    ) {
      onLayoutModeChange?.(mode as ShellLayoutMode);
    }
  };

  ipcMain.on(IPC_CHANNELS.eventsSubscribe, onSubscribe);
  ipcMain.on(IPC_CHANNELS.eventsUnsubscribe, onUnsubscribe);
  ipcMain.on(IPC_CHANNELS.realtimeQueueSubscribe, onQueueSubscribe);
  ipcMain.on(IPC_CHANNELS.realtimeQueueUnsubscribe, onQueueUnsubscribe);
  ipcMain.on(IPC_CHANNELS.shellLayoutMode, onLayoutMode);

  return () => {
    drafts.dispose();
    for (const [channel] of activeInvokeHandlers) {
      ipcMain.removeHandler(channel);
    }
    ipcMain.removeListener(IPC_CHANNELS.eventsSubscribe, onSubscribe);
    ipcMain.removeListener(IPC_CHANNELS.eventsUnsubscribe, onUnsubscribe);
    ipcMain.removeListener(
      IPC_CHANNELS.realtimeQueueSubscribe,
      onQueueSubscribe,
    );
    ipcMain.removeListener(
      IPC_CHANNELS.realtimeQueueUnsubscribe,
      onQueueUnsubscribe,
    );
    ipcMain.removeListener(IPC_CHANNELS.shellLayoutMode, onLayoutMode);
    for (const contentsId of [...subscriptionsByContents.keys()]) {
      cleanupSubscriptionsForContents(contentsId);
    }
    for (const disposeLifecycle of lifecycleCleanupsByContents.values()) {
      disposeLifecycle();
    }
    lifecycleCleanupsByContents.clear();
    resolvedFolders.clear();
    credentialManager.dispose();
    mcpConfigManager.dispose();
    hookConfigManager.dispose();
    localPluginStore.dispose();
  };
}
