import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import {
  getActiveMiniAppLoopbackCredential,
  getDefaultLocalRuntimeConfig,
  getMiniAppAgentHostBridge,
  getMiniAppLoopbackCredential,
  type MiniAppAgentHostBridge,
  setMiniAppAgentHostBridge,
} from '@mavis/local-runtime-v2';
import type { SessionStreamFrameView } from '@mavis/local-runtime-v2/cli-service';
import type { CreateLocalRuntimeHostOptions } from '@mavis/local-runtime-v2/process-local';
import type {
  MCodeOAuthEndpointEnvironment,
  OAuthClient,
} from '@mavis/oauth-core';
import {
  type AttachmentInput,
  type QuestionnaireReplyAnswer,
  type QueuedMessageItemView,
  type ReplyPermissionInput,
  type ReplyPermissionResult,
  type ReplyQuestionnaireInput,
  type ReplyQuestionnaireResult,
  type RequestCompactionInput,
  type RequestCompactionResult,
  PermissionReply as RuntimePermissionReply,
} from '@mavis/protocol/local';
import type {
  CoreSnapshot,
  FolderGrantInput,
  MiniAppAgentAccessScope,
  MiniAppAgentAgentOption,
  MiniAppAgentAgents,
  MiniAppAgentAnswerGatewayRequest,
  MiniAppAgentCancelGatewayRequest,
  MiniAppAgentCreateGatewayRequest,
  MiniAppAgentCreateResult,
  MiniAppAgentModelOption,
  MiniAppAgentModelSelection,
  MiniAppAgentModels,
  MiniAppAgentOpenGatewayRequest,
  MiniAppAgentReplyGatewayRequest,
  MiniAppAgentRunEvent,
  MiniAppAgentRunGatewayRequest,
  MiniAppAgentRunResult,
  MiniAppAgentSessionInfo,
  MiniAppAgentSessionsResult,
  MiniAppCall,
  MiniAppLaunchCoordinates,
  MiniAppOpenResponse,
  MiniAppSurfaceWindowSpec,
  RegisterAttachmentsInput,
} from '@tiny-bunny/core-contract';
import type {
  ActiveMiniAppArtifact,
  AgentStatus,
  ArtifactRef,
  ArtifactRole,
  Attachment,
  AttachmentRef,
  BackgroundNotice,
  ChatMessage,
  CompactionInput,
  CompactionResult,
  ConfirmTurnOverInput,
  Conversation,
  ConversationId,
  ConversationQueue,
  Cursor,
  DeleteQueuedMessageInput,
  DetailState,
  DetailTurnOver,
  FolderRef,
  HistoryEntry,
  HistoryEntryContext,
  HistoryEntryKind,
  HistorySearchOptions,
  HistorySearchPage,
  HistoryTerminationReason,
  InlineCard,
  LibraryItem,
  MiniApp,
  ModelRef,
  PermissionCard,
  PermissionReply,
  PermissionResponse,
  PluginSelection,
  Question,
  QuestionCard,
  QuestionResponse,
  QueuedMessage,
  ReorderQueuedMessagesInput,
  SendConversationInput,
  SendConversationResult,
  Settings,
  SettingsChange,
  ShellState,
  Source,
  Task,
  TurnOverConfirmation,
  TurnOverReason,
  TurnOverResult,
  UpdateQueuedMessageInput,
  WorkerTaskState,
} from '@tiny-bunny/shared-contract';

import {
  type AgentModelSpec,
  type FourTierModelConfig,
  type MiniAppDetailDescriptor,
  normalizeAppDetailAgentName,
  TINY_BUNNY_ROLE_AGENT_NAMES,
} from '../agents/index.js';
import {
  assertSafeIsolatedDataDir,
  canonicalizePathWithExistingAncestor,
  enforceZeroTelemetryEnvironment,
} from '../data-dir.js';
import { writeJsonAtomic } from '../fs/atomic-write.js';
import {
  createTerminationHistoryEntry,
  extractPureHistoryEntries,
  type PureHistoryExtractMetadata,
  PureHistoryStore,
  sanitizeHistoryEntry,
  sanitizePureHistoryText,
} from '../history/pure-history-store.js';
import {
  MiniAppAgentGateway,
  MiniAppAgentOutcomeUnknownError,
  type MiniAppAgentTurnExecutor,
  MiniAppGateway,
  TinyBunnyMiniAppPresenter,
} from '../miniapp/index.js';
import type {
  TinyBunnyCapabilityTiersState,
  TinyBunnyRuntimeConfig,
  TinyBunnyRuntimeHost,
} from '../runtime-host.js';
import {
  type SwarmCompletionReflowPayload,
  SwarmService,
} from '../swarm/index.js';
import type { WorkerPermissionRequest } from '../workers/contracts.js';
import type { BuiltinPiCliServiceLike } from '../workers/drivers/builtin-pi-driver.js';
import { WorkerService } from '../workers/service.js';
import {
  ARTIFACT_BOUNDARY_BATCH_CONCURRENCY,
  type AuthorizedArtifactOpenResult,
  buildArtifactSummary,
  buildVerifiedMiniAppArtifact,
  type CoreArtifactRecord,
  isLibraryItemEqual,
  matchMiniAppForArtifact,
  prepareArtifactBoundaryRoots,
  resolveAuthorizedArtifactOpen,
  stripArtifactStatusSuffix,
  syncArtifactCatalogFromRuntime,
  toArtifactRef,
  verifyLocalFileBoundary,
  verifyLocalFileBoundaryAsync,
  yieldToEventLoop,
} from './artifact-catalog.js';
import {
  AttachmentRegistry,
  type ResolvedAttachment,
} from './attachment-registry.js';
import {
  BOARD_TASK_FETCH_LIMIT,
  isTaskRecordEqual,
  projectBoardTasksFromRuntime,
} from './board-projection.js';
import { CliAccountService } from './cli-account-service.js';
import { CliBridgesService } from './cli-bridges-service.js';
import {
  CliChatService,
  type SendConversationRuntimeExtras,
} from './cli-chat-service.js';
import { CliExtensionsService } from './cli-extensions-service.js';
import {
  type CliSandboxEnforcementAdapter,
  CliSecurityService,
} from './cli-security-service.js';
import { ConversationQueueEventHub, CoreEventLog } from './event-log.js';
import {
  buildCompleteUpstreamReorderIds,
  buildInFlightOpId,
  collectUserApiQueueItemIdsForTurnOver,
  computeAttachmentSignatureFromInputs,
  computeAttachmentSignatureFromUpstream,
  extractUpstreamQueueErrorCode,
  hasRawHostPromptMarkers,
  hasStructuredHostFolderSuffix,
  isUserManageableNativeQueueItem,
  type JournaledClearedQueueItem,
  mapUpstreamQueueError,
  type NativeQueueItemMeta,
  NativeQueueProjectionStore,
  type PendingNativeQueueEdit,
  type PendingTurnOverQueueClear,
  type PersistedInFlightOperation,
  sanitizeFallbackNativeQueueText,
} from './native-queue.js';
import {
  assertSessionWritable,
  evaluateSessionAccess,
  formatReadOnlyTerminalNotice,
  projectReadOnlySessionMessages,
  type RawRuntimeMessageRecord,
  type ReadOnlyTerminalStatus,
  type SessionAccessContext,
  type SessionAccessDecision,
} from './session-access.js';
import { SettingsStore } from './settings-store.js';
import { HttpError } from './validation.js';

export type CoreRuntimeMode = 'auto' | 'offline' | 'live';

export interface RuntimeReplyBridge {
  replyPermission(input: ReplyPermissionInput): Promise<ReplyPermissionResult>;
  replyQuestionnaire(
    input: ReplyQuestionnaireInput,
  ): Promise<ReplyQuestionnaireResult>;
}

function readExplicitConfigYamlFlags(dataDir: string): {
  readonly hasDefaultModel: boolean;
  readonly hasMiniMaxModelSource: boolean;
} {
  const configPath = path.join(dataDir, 'config.yaml');
  if (!existsSync(configPath)) {
    return { hasDefaultModel: false, hasMiniMaxModelSource: false };
  }
  try {
    const raw = readFileSync(configPath, 'utf8');
    const defaultModelMatch =
      /^['"]?defaultModel['"]?[ \t]*:[ \t]*([^\r\n#]*)/mu.exec(raw);
    const defaultModelVal =
      defaultModelMatch?.[1]?.trim().replace(/^['"]|['"]$/gu, '') ?? '';
    const hasDefaultModel =
      defaultModelVal.length > 0 &&
      defaultModelVal !== 'null' &&
      defaultModelVal !== '~';
    const hasMiniMaxModelSource =
      /^['"]?minimaxModelSource['"]?[ \t]*:[ \t]*['"]?(?:token_plan|minimax_api_key)['"]?(?:[ \t]*(?:#.*)?)$/mu.test(
        raw,
      );
    return { hasDefaultModel, hasMiniMaxModelSource };
  } catch {
    return { hasDefaultModel: false, hasMiniMaxModelSource: false };
  }
}

/** Optional test/override hook for runtime compaction, reset, queue clearing, and hidden session creation. */
export interface RuntimeLifecycleBridge {
  requestCompaction?(
    input: RequestCompactionInput,
  ): Promise<RequestCompactionResult>;
  clearSessionQueue?(sessionId: string): Promise<void>;
  createHiddenSession?(input: {
    readonly appId: string;
    readonly agentName: string;
    readonly workspaceDir: string;
  }): Promise<{ readonly sessionId: string }>;
  /** Optional fault-injection hook invoked immediately before persisting `private-runtime-sessions.json`. */
  beforePersistRuntimeSessions?(): void;
}

export interface TinyBunnyCoreEngineOptions {
  readonly dataDir: string;
  readonly runtimeMode?: CoreRuntimeMode;
  readonly enableLiveMcp?: boolean;
  readonly defaultWorkspaceDir?: string;
  readonly maxRetainedEvents?: number;
  readonly runtimeReplyBridge?: RuntimeReplyBridge;
  readonly runtimeLifecycleBridge?: RuntimeLifecycleBridge;
  /** Offline simulated chunk delay in ms (default 10; override in deterministic concurrency tests). */
  readonly offlineTurnDelayMs?: number;
  /** Turn-over confirmation receipt TTL in ms (default 60_000). */
  readonly turnOverConfirmationTtlMs?: number;
  /**
   * Explicitly enables the deterministic offline test executor for MiniApp Agent Gateway
   * (also enabled in `runtimeMode: 'offline'` or when `TINY_BUNNY_OFFLINE_TEST_EXECUTOR=1`).
   */
  readonly allowOfflineMiniAppAgentExecutor?: boolean;
  /**
   * Explicitly enables the deterministic offline conversation simulator for Bunny & MiniApp
   * detail chats (also enabled in `runtimeMode: 'offline'`). Never enabled by default in
   * production `auto` or `live` mode.
   */
  readonly allowOfflineConversationExecutor?: boolean;
  /** Optional test hook for deterministic offline MiniMax OAuth verification. */
  readonly miniMaxOAuthClientFactory?: (region: 'cn' | 'en') => OAuthClient;
  readonly miniMaxOAuthEndpointEnvironment?: MCodeOAuthEndpointEnvironment;
  /** Optional platform/sandbox adapter override for cross-platform sandbox verification. */
  readonly platform?: NodeJS.Platform;
  readonly sandboxAdapter?: CliSandboxEnforcementAdapter;
  /** Optional process-local host tool contributor (U8) forwarded to local-runtime-v2. */
  readonly hostToolContributor?: CreateLocalRuntimeHostOptions['hostToolContributor'];
}

interface RuntimeCardMeta {
  readonly kind: 'permission' | 'question';
  readonly agentName: string;
  readonly sessionId: string;
  readonly allowAlwaysSupported?: boolean;
}

interface LocalMiniAppManifestMeta {
  readonly id: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly category?: string;
  readonly surfaceWindow?: MiniAppSurfaceWindowSpec;
  readonly agentAccess?: readonly MiniAppAgentAccessScope[];
  readonly agentConcurrency?: number;
}

function readJsonObjectSafe(
  filePath: string,
): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

interface FileStatSignature {
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
  readonly ino: number;
}

interface CachedLocalMiniAppManifestEntry {
  readonly pluginJsonStat: FileStatSignature | undefined;
  readonly miniAppJsonStat: FileStatSignature | undefined;
  readonly liveboardJsonStat: FileStatSignature | undefined;
  readonly meta: LocalMiniAppManifestMeta | undefined;
}

const localMiniAppManifestCache = new Map<
  string,
  Map<string, CachedLocalMiniAppManifestEntry>
>();

function statSignatureSafe(filePath: string): FileStatSignature | undefined {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return undefined;
    return {
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
      ino: st.ino,
    };
  } catch {
    return undefined;
  }
}

function isStatSignatureEqual(
  a: FileStatSignature | undefined,
  b: FileStatSignature | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.size === b.size &&
    a.ino === b.ino
  );
}

function parseLocalMiniAppManifestEntry(
  dirName: string,
  pluginJsonPath: string,
  miniAppJsonPath: string,
  liveboardJsonPath: string,
): LocalMiniAppManifestMeta | undefined {
  const pluginJson = readJsonObjectSafe(pluginJsonPath);
  const miniAppJson =
    readJsonObjectSafe(miniAppJsonPath) ??
    readJsonObjectSafe(liveboardJsonPath);
  if (!pluginJson || !miniAppJson) return undefined;

  const id =
    typeof pluginJson.name === 'string' && pluginJson.name.trim()
      ? pluginJson.name.trim()
      : dirName;
  const displayName =
    typeof pluginJson.displayName === 'string' && pluginJson.displayName.trim()
      ? pluginJson.displayName.trim()
      : undefined;
  const description =
    typeof pluginJson.description === 'string' && pluginJson.description.trim()
      ? pluginJson.description.trim()
      : undefined;
  const category =
    typeof pluginJson.category === 'string' && pluginJson.category.trim()
      ? pluginJson.category.trim()
      : undefined;

  const rawSurface =
    miniAppJson.surface && typeof miniAppJson.surface === 'object'
      ? (miniAppJson.surface as Record<string, unknown>)
      : undefined;
  const rawWindow =
    rawSurface?.window &&
    typeof rawSurface.window === 'object' &&
    !Array.isArray(rawSurface.window)
      ? (rawSurface.window as MiniAppSurfaceWindowSpec)
      : undefined;
  const rawAgentAccess = Array.isArray(miniAppJson.agentAccess)
    ? miniAppJson.agentAccess.filter(
        (item): item is MiniAppAgentAccessScope =>
          item === 'session.run' || item === 'session.read',
      )
    : undefined;
  const rawAgentConcurrency =
    typeof miniAppJson.agentConcurrency === 'number' &&
    Number.isInteger(miniAppJson.agentConcurrency) &&
    miniAppJson.agentConcurrency >= 1 &&
    miniAppJson.agentConcurrency <= 32
      ? miniAppJson.agentConcurrency
      : undefined;

  return {
    id,
    ...(displayName ? { displayName } : {}),
    ...(description ? { description } : {}),
    ...(category ? { category } : {}),
    ...(rawWindow ? { surfaceWindow: { ...rawWindow } } : {}),
    ...(rawAgentAccess && rawAgentAccess.length > 0
      ? { agentAccess: rawAgentAccess }
      : {}),
    ...(rawAgentConcurrency !== undefined
      ? { agentConcurrency: rawAgentConcurrency }
      : {}),
  };
}

function readLocalMiniAppManifestMetadata(
  dataDir: string,
): Map<string, LocalMiniAppManifestMeta> {
  const result = new Map<string, LocalMiniAppManifestMeta>();
  const pluginsRoot = path.join(dataDir, 'plugins');
  if (!existsSync(pluginsRoot)) {
    localMiniAppManifestCache.delete(pluginsRoot);
    return result;
  }

  let entries: Dirent[];
  try {
    entries = readdirSync(pluginsRoot, { withFileTypes: true });
  } catch {
    localMiniAppManifestCache.delete(pluginsRoot);
    return result;
  }

  let dirCache = localMiniAppManifestCache.get(pluginsRoot);
  if (!dirCache) {
    dirCache = new Map<string, CachedLocalMiniAppManifestEntry>();
    localMiniAppManifestCache.set(pluginsRoot, dirCache);
  }

  const activeDirNames = new Set<string>();

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    activeDirNames.add(entry.name);

    const pkgRoot = path.join(pluginsRoot, entry.name);
    const pluginJsonPath = path.join(pkgRoot, '.minimax-plugin', 'plugin.json');
    const miniAppJsonPath = path.join(pkgRoot, 'miniapp', 'miniapp.json');
    const liveboardJsonPath = path.join(pkgRoot, 'liveboard', 'liveboard.json');

    const pluginJsonStat = statSignatureSafe(pluginJsonPath);
    const miniAppJsonStat = statSignatureSafe(miniAppJsonPath);
    const liveboardJsonStat = statSignatureSafe(liveboardJsonPath);

    const cached = dirCache.get(entry.name);
    let meta: LocalMiniAppManifestMeta | undefined;
    if (
      cached &&
      isStatSignatureEqual(cached.pluginJsonStat, pluginJsonStat) &&
      isStatSignatureEqual(cached.miniAppJsonStat, miniAppJsonStat) &&
      isStatSignatureEqual(cached.liveboardJsonStat, liveboardJsonStat)
    ) {
      meta = cached.meta;
    } else {
      if (pluginJsonStat && (miniAppJsonStat || liveboardJsonStat)) {
        meta = parseLocalMiniAppManifestEntry(
          entry.name,
          pluginJsonPath,
          miniAppJsonPath,
          liveboardJsonPath,
        );
      }
      dirCache.set(entry.name, {
        pluginJsonStat,
        miniAppJsonStat,
        liveboardJsonStat,
        meta,
      });
    }

    if (meta) {
      result.set(meta.id, meta);
    }
  }

  for (const cachedDirName of [...dirCache.keys()]) {
    if (!activeDirNames.has(cachedDirName)) {
      dirCache.delete(cachedDirName);
    }
  }

  return result;
}

function isMiniAppEqual(a: MiniApp, b: MiniApp): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.purpose === b.purpose &&
    a.category === b.category &&
    a.state === b.state &&
    a.lastUsedAt === b.lastUsedAt &&
    a.errorMessage === b.errorMessage
  );
}

function mapSurfaceRuntimeState(
  rawStatus: string | undefined,
): MiniApp['state'] {
  switch (rawStatus) {
    case 'running':
      return 'running';
    case 'starting':
      return 'starting';
    case 'stopping':
      return 'stopping';
    case 'failed':
      return 'failed';
    default:
      return 'stopped';
  }
}

function formatRoleModelSpec(ref: {
  readonly providerId: string;
  readonly modelId: string;
}): AgentModelSpec | undefined {
  const provider = ref.providerId.trim();
  const model = ref.modelId.trim();
  if (!provider || !model) return undefined;
  return { model: `${provider}/${model}` };
}

const BUNNY_CONVERSATION_ID: ConversationId = 'bunny';
const BUNNY_CONTEXT_RESET_REASON = 'bunny_user_reset';
const DEFAULT_OFFLINE_TURN_DELAY_MS = 10;
const DEFAULT_TURN_OVER_CONFIRMATION_TTL_MS = 60_000;
const MAX_REQUEST_DEDUPE_PER_CONVERSATION = 200;
const MAX_RETIRED_RUNTIME_SESSIONS = 200;
const FORBIDDEN_APP_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function getOwn<T>(
  record: Record<string, T> | undefined,
  key: string,
): T | undefined {
  if (!record || FORBIDDEN_APP_KEYS.has(key)) return undefined;
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

interface PersistedConversationQueue {
  revisionSeq: number;
  messages: QueuedMessage[];
}

interface PendingTurnOverConfirmation {
  readonly confirmationId: string;
  readonly conversationId: ConversationId;
  readonly segmentId: string;
  readonly expiresAtMs: number;
  used: boolean;
}

interface RequestDedupeEntry {
  readonly requestId: string;
  readonly fingerprint: string;
  readonly result: SendConversationResult;
  readonly queuedMessageId?: string;
}

interface MiniAppHiddenRuntimeSession {
  readonly runtimeSessionId: string;
  readonly segmentId: string;
  readonly agentName: string;
  /** Set when a segment's persisted hidden session was lost and recreated so the next turn replays prior segment dialogue. */
  readonly needsContextReplay?: boolean;
}

interface PrivateRuntimeSessionsFile {
  schemaVersion: 1;
  active: Record<string, MiniAppHiddenRuntimeSession>;
  /**
   * Segment-indexed bindings (`${appId}::${segmentId}`) holding both committed active bindings
   * and any staged next-segment candidate during two-phase MiniApp turn-over.
   */
  bySegment?: Record<string, MiniAppHiddenRuntimeSession>;
  retired: Record<
    string,
    { readonly appId: string; readonly segmentId: string }
  >;
}

const MAX_CONTEXT_REPLAY_TURNS = 24;
const MAX_CONTEXT_REPLAY_CHARS = 8_000;
const MAX_CONTEXT_REPLAY_ENTRY_CHARS = 1_200;

function toSegmentBindingKey(appId: string, segmentId: string): string {
  return `${appId}::${segmentId}`;
}

function parseHiddenRuntimeSessionRecord(
  raw: unknown,
): MiniAppHiddenRuntimeSession | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.runtimeSessionId !== 'string' ||
    !rec.runtimeSessionId.trim() ||
    typeof rec.segmentId !== 'string' ||
    !rec.segmentId.trim() ||
    typeof rec.agentName !== 'string' ||
    !rec.agentName.trim()
  ) {
    return undefined;
  }
  return {
    runtimeSessionId: rec.runtimeSessionId.trim(),
    segmentId: rec.segmentId.trim(),
    agentName: rec.agentName.trim(),
    ...(rec.needsContextReplay === true ? { needsContextReplay: true } : {}),
  };
}

function isConfirmedSessionNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as {
    status?: unknown;
    statusCode?: unknown;
    key?: unknown;
    code?: unknown;
    reason?: unknown;
  };
  if (rec.status === 404 || rec.statusCode === 404) return true;
  if (rec.reason === 'session-not-found') return true;
  const normalizedCode = extractErrorCode(error).toLowerCase();
  return (
    normalizedCode === 'session_not_found' ||
    normalizedCode === 'session-not-found' ||
    normalizedCode === 'not_found' ||
    normalizedCode === 'local_session_not_found' ||
    normalizedCode === 'enoent'
  );
}

function hasReplayableSegmentHistory(
  messages: readonly ChatMessage[],
  excludeMessageId?: string,
): boolean {
  return messages.some(
    (m) =>
      m.id !== excludeMessageId &&
      (m.kind === 'user' || m.kind === 'assistant') &&
      m.text.trim().length > 0,
  );
}

function buildSegmentContextReplayPrefix(
  messages: readonly ChatMessage[],
  excludeMessageId?: string,
): string | undefined {
  const entries: string[] = [];
  let totalChars = 0;

  // Walk newest-first so we always preserve the most recent public dialogue within bounds.
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.id === excludeMessageId) continue;
    if (msg.kind !== 'user' && msg.kind !== 'assistant') continue;
    const trimmed = msg.text.trim();
    if (!trimmed) continue;

    const clipped =
      trimmed.length > MAX_CONTEXT_REPLAY_ENTRY_CHARS
        ? `${trimmed.slice(0, MAX_CONTEXT_REPLAY_ENTRY_CHARS - 1)}…`
        : trimmed;
    const line = `${msg.kind === 'user' ? '用户' : '助手'}：${clipped}`;
    if (
      entries.length > 0 &&
      totalChars + line.length + 1 > MAX_CONTEXT_REPLAY_CHARS
    ) {
      break;
    }
    entries.push(line);
    totalChars += line.length + 1;
    if (entries.length >= MAX_CONTEXT_REPLAY_TURNS) break;
  }

  if (entries.length === 0) return undefined;
  entries.reverse();
  return [
    '[上下文恢复：本段此前对话记录]',
    ...entries,
    '[以上为本段此前对话记录，请结合上述上下文继续回复以下最新消息]',
  ].join('\n');
}

interface PendingStartupSteer {
  readonly requestId: string;
  readonly messageId: string;
  readonly text: string;
  readonly attachments: readonly ResolvedAttachment[];
  readonly folders: readonly FolderRef[];
}

function toMiniAppConversationId(appId: string): ConversationId {
  return `miniapp:${appId}`;
}

function toPublicConversationId(source: Conversation): ConversationId {
  return source.kind === 'bunny'
    ? BUNNY_CONVERSATION_ID
    : toMiniAppConversationId(source.appId);
}

function toLegacyAttachments(refs: readonly AttachmentRef[]): Attachment[] {
  return refs.map((ref) => ({
    id: ref.id,
    name: ref.name,
    kind: ref.kind === 'image' ? 'image' : 'file',
  }));
}

function extractErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const rec = error as { code?: unknown; key?: unknown };
  if (typeof rec.key === 'string' && rec.key.trim()) return rec.key.trim();
  if (typeof rec.code === 'string' && rec.code.trim()) return rec.code.trim();
  return '';
}

interface PersistedCoreState {
  schemaVersion: 1;
  mode: ShellState['mode'];
  bunnySegmentSeq: number;
  bunnyCreatedAtMs: number;
  bunnyUpdatedAtMs: number;
  bunny: ShellState['bunny'];
  board: {
    tasks: Task[];
    library: LibraryItem[];
    miniapps: MiniApp[];
  };
  details: Record<string, DetailState>;
  miniAppSegmentSeq: Record<string, number>;
  miniAppDrafts: Record<string, string>;
  miniAppSessionTimestamps: Record<
    string,
    { createdAtMs: number; updatedAtMs: number }
  >;
  queues: Record<string, PersistedConversationQueue>;
  requestDedupe: Record<string, RequestDedupeEntry[]>;
  cards: InlineCard[];
  notices: BackgroundNotice[];
  sessionMessages: Record<string, ChatMessage[]>;
  /** Durably projected upstream Bunny runtime message IDs (dedupe across restarts & turn-overs). */
  bunnyProjectedRuntimeMessageIds: string[];
  /** Durably handled upstream Bunny runtime turn IDs (user turns, silent turns, projected wakes). */
  bunnyProjectedRuntimeTurnIds: string[];
  /** Durably tombstoned Pure History entry IDs so deleted active-segment entries never resurrect. */
  deletedHistoryEntryIds: string[];
  /** Durably staged allowlisted Pure History entries awaiting commit to `pure-history.jsonl`. */
  pendingHistoryEntries: HistoryEntry[];
  /** Durably persisted startup steer message IDs awaiting runtime admission (excluded from Pure History until admitted). */
  unadmittedStartupSteerMessageIds: string[];
  /**
   * Pinned projectId for the active Bunny segment (`undefined` = not yet pinned;
   * `null` = explicitly pinned to isolated default workspace with no projectId;
   * `string` = pinned to that projectId) so folder-grant changes never split or hijack a segment.
   */
  bunnySegmentProjectId?: string | null;
  /** Pinned projectId per active MiniApp segment keyed by appId (`null` = pinned isolated default workspace). */
  miniAppSegmentProjectIds: Record<string, string | null>;
  /** Persisted Bunny root session IDs across turn-overs & restarts so old-root tasks stay visible (#29). */
  knownBunnyRootSessionIds: string[];
}

const IDLE_STATUS: AgentStatus = { state: 'idle', label: '我在' };
const WORKING_STATUS: AgentStatus = { state: 'working', label: '正在思考' };
const BACKGROUND_STATUS: AgentStatus = {
  state: 'background',
  label: '后台处理中',
};
const WAITING_STATUS: AgentStatus = { state: 'waiting', label: '等你决定' };
const STOPPED_STATUS: AgentStatus = { state: 'stopped', label: '已停下' };
const FAILED_STATUS: AgentStatus = { state: 'failed', label: '需要你帮忙' };
const UNKNOWN_EXECUTION_STATUS: AgentStatus = {
  state: 'failed',
  label: '上次执行结果未知，请核对后再决定是否重试',
};

function createInitialPersistedState(): PersistedCoreState {
  const nowMs = Date.now();
  return {
    schemaVersion: 1,
    mode: { kind: 'bunny' },
    bunnySegmentSeq: 1,
    bunnyCreatedAtMs: nowMs,
    bunnyUpdatedAtMs: nowMs,
    bunny: {
      conversationId: BUNNY_CONVERSATION_ID,
      source: { kind: 'bunny' },
      segmentId: 'bunny-seg-1',
      status: { ...IDLE_STATUS },
      messages: [],
    },
    board: {
      tasks: [],
      library: [],
      miniapps: [],
    },
    details: {},
    miniAppSegmentSeq: {},
    miniAppDrafts: {},
    miniAppSessionTimestamps: {},
    queues: {},
    requestDedupe: {},
    cards: [],
    notices: [],
    sessionMessages: {},
    bunnyProjectedRuntimeMessageIds: [],
    bunnyProjectedRuntimeTurnIds: [],
    deletedHistoryEntryIds: [],
    pendingHistoryEntries: [],
    unadmittedStartupSteerMessageIds: [],
    miniAppSegmentProjectIds: {},
    knownBunnyRootSessionIds: [],
  };
}

const MAX_PROJECTED_BUNNY_RUNTIME_IDS = 500;
const MAX_PENDING_HISTORY_ENTRIES = 2_000;
const MAX_NON_RECONSTRUCTABLE_PENDING_HISTORY_ENTRIES = 10_000;
const MAX_DELETED_HISTORY_ENTRY_IDS = 4_000;
const MAX_KNOWN_BUNNY_ROOT_IDS = 100;
const MSG_TYPE_SYSTEM_EVENT = 3;

const INTERNAL_RUNTIME_XML_TAGS = [
  'task-report',
  'wake',
  'mcode-state',
  'system-reminder',
  'task_notification',
  'background-task-report',
] as const;

const INTERNAL_RUNTIME_XML_TAG_PATTERN = INTERNAL_RUNTIME_XML_TAGS.join('|');
const INTERNAL_XML_OPEN_TAG_RE = new RegExp(
  `^<(${INTERNAL_RUNTIME_XML_TAG_PATTERN})(?=\\s|\\/|>)([^>]*)>`,
  'iu',
);
const INTERNAL_XML_CLOSE_TAG_RE = new RegExp(
  `^<\\/(${INTERNAL_RUNTIME_XML_TAG_PATTERN})\\s*>`,
  'iu',
);

function couldBeInternalXmlTagPrefix(pending: string): boolean {
  if (!pending.startsWith('<') || pending.includes('>')) return false;
  if (pending === '<' || pending === '</') return true;
  const isClosing = pending.startsWith('</');
  const body = (isClosing ? pending.slice(2) : pending.slice(1)).toLowerCase();
  if (!body) return true;
  for (const tag of INTERNAL_RUNTIME_XML_TAGS) {
    if (tag.startsWith(body)) return true;
    if (body.startsWith(tag)) {
      const rest = body.slice(tag.length);
      if (isClosing) {
        if (/^\s*$/u.test(rest)) return true;
      } else {
        const nextCh = rest.charAt(0);
        if (nextCh === '' || /\s/u.test(nextCh) || nextCh === '/') return true;
      }
    }
  }
  return false;
}

/**
 * Unified single-pass O(n) stack-based XML control-block filter shared by both streaming
 * `message.delta` filtering and full-message visibility extraction.
 * - Handles nested same-name and cross-name blocks (`<wake><wake>...</wake>...</wake>`)
 * - Distinguishes self-closing tags with attributes (`<task-report id="1"/>`)
 * - Operates directly on raw UTF-16 string indices (immune to Unicode case-folding length changes)
 */
function createInternalXmlStreamFilter(): {
  push(chunk: string): string;
  flush(): string;
} {
  let pending = '';
  const tagStack: string[] = [];

  return {
    push(chunk: string): string {
      if (!chunk) return '';
      pending += chunk;
      let out = '';

      while (pending.length > 0) {
        const ltIdx = pending.indexOf('<');
        if (ltIdx < 0) {
          if (tagStack.length === 0) {
            out += pending;
          }
          pending = '';
          break;
        }
        if (ltIdx > 0) {
          if (tagStack.length === 0) {
            out += pending.slice(0, ltIdx);
          }
          pending = pending.slice(ltIdx);
        }

        const openMatch = INTERNAL_XML_OPEN_TAG_RE.exec(pending);
        if (openMatch) {
          const tag = (openMatch[1] ?? '').toLowerCase();
          const attrPart = openMatch[2] ?? '';
          const selfClosing = attrPart.trimEnd().endsWith('/');
          pending = pending.slice(openMatch[0].length);
          if (!selfClosing) {
            tagStack.push(tag);
          }
          continue;
        }

        const closeMatch = INTERNAL_XML_CLOSE_TAG_RE.exec(pending);
        if (closeMatch) {
          const closingTag = (closeMatch[1] ?? '').toLowerCase();
          pending = pending.slice(closeMatch[0].length);
          const matchIdx = tagStack.lastIndexOf(closingTag);
          if (matchIdx >= 0) {
            tagStack.splice(matchIdx);
          }
          continue;
        }

        if (couldBeInternalXmlTagPrefix(pending)) {
          break;
        }

        if (tagStack.length === 0) {
          out += '<';
        }
        pending = pending.slice(1);
      }

      return out;
    },
    flush(): string {
      if (tagStack.length > 0) {
        pending = '';
        tagStack.length = 0;
        return '';
      }
      if (!pending) return '';
      const remainder = pending;
      pending = '';
      return remainder;
    },
  };
}

/**
 * Strips internal runtime XML control blocks (`<task-report>`, `<wake>`, `<mcode-state>`,
 * `<system-reminder>`, `<task_notification>`, `<background-task-report>`) anywhere inside
 * a message while preserving any surrounding user-visible assistant text.
 */
function stripInternalRuntimeXml(text: string): string {
  if (!text) return '';
  const filter = createInternalXmlStreamFilter();
  return (filter.push(text) + filter.flush()).trim();
}

function isSystemErrorRawJson(rawJson: string | undefined): boolean {
  if (!rawJson?.includes('system_error')) return false;
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    return (
      parsed.msg_content_source === 'system_error' ||
      parsed.msgContentSource === 'system_error'
    );
  } catch {
    return false;
  }
}

function extractVisibleAssistantReportText(message: {
  readonly role?: string;
  readonly kind?: string;
  readonly msgType?: number;
  readonly finishReason?: string;
  readonly msgContent?: string;
  readonly rawJson?: string;
}): string | undefined {
  if (message.role !== 'assistant') return undefined;
  if (typeof message.kind === 'string' && message.kind.trim().length > 0)
    return undefined;
  if (message.msgType === MSG_TYPE_SYSTEM_EVENT) return undefined;
  if (message.finishReason === 'error') return undefined;
  if (isSystemErrorRawJson(message.rawJson)) return undefined;
  const visible = stripInternalRuntimeXml(message.msgContent ?? '');
  return visible.length > 0 ? visible : undefined;
}

function normalizeRuntimeMessageTimestampMs(
  timestamp: number | undefined,
): number {
  if (
    typeof timestamp === 'number' &&
    Number.isFinite(timestamp) &&
    timestamp > 0
  ) {
    return timestamp < 1_000_000_000_000
      ? Math.trunc(timestamp * 1_000)
      : Math.trunc(timestamp);
  }
  return 0;
}

function normalizeRuntimeMessageTimestamp(
  timestamp: number | undefined,
): string {
  const ms = normalizeRuntimeMessageTimestampMs(timestamp);
  return ms > 0 ? new Date(ms).toISOString() : new Date().toISOString();
}

/**
 * Builds a window-independent idempotency key for an upstream Bunny runtime message.
 * Uses `msg.msgId` when present; otherwise derives a deterministic key from `turnId` (or
 * normalized timestamp), SHA-256 of visible text, and per-scope occurrence index so key
 * stability never depends on sliding-window array positions across `limit: 100` / `limit: 200`.
 */
function buildBunnyRuntimeMessageDedupeKey(
  message: {
    readonly msgId?: string;
    readonly turnId?: string;
    readonly timestamp?: number;
  },
  visibleText: string,
  occurrenceCounter: Map<string, number>,
): string {
  const explicitId = message.msgId?.trim();
  if (explicitId) return explicitId;
  const turnId = message.turnId?.trim();
  const scope = turnId
    ? `turn:${turnId}`
    : `ts:${normalizeRuntimeMessageTimestampMs(message.timestamp)}`;
  const digest = createHash('sha256')
    .update(visibleText, 'utf8')
    .digest('hex')
    .slice(0, 16);
  const baseKey = `no-id:${scope}:h:${digest}`;
  const occ = occurrenceCounter.get(baseKey) ?? 0;
  occurrenceCounter.set(baseKey, occ + 1);
  return `${baseKey}:occ:${occ}`;
}

function extractStreamFrameUpdate(frame: SessionStreamFrameView): {
  textDelta?: string;
  finalAssistantText?: string;
  rejectedMessageId?: string;
  rejectedAnonymousMessage?: boolean;
  messageId?: string;
  turnId?: string;
  error?: string;
  done?: boolean;
} {
  const payload = frame.dataJson?.trim();
  if (!payload) return {};
  if (payload === '[DONE]') return { done: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const event = parsed as Record<string, unknown>;

  if (event.type === 'error') {
    const msg =
      typeof event.error === 'string'
        ? event.error
        : typeof event.message === 'string'
          ? event.message
          : 'Runtime stream error';
    return { error: msg };
  }

  const eventTurnId =
    (typeof event.turn_id === 'string' && event.turn_id.trim()) ||
    (typeof event.turnId === 'string' && event.turnId.trim()) ||
    undefined;

  if (event.type === 6 || event.type === 'agent_message_chunk') {
    const chunk = (event.agent_message_chunk ?? event.agentMessageChunk) as
      | Record<string, unknown>
      | undefined;
    if (chunk && typeof chunk === 'object') {
      const chunkKind = typeof chunk.kind === 'string' ? chunk.kind.trim() : '';
      const chunkRole = typeof chunk.role === 'string' ? chunk.role : undefined;
      if (chunkRole === 'user' || chunkKind.length > 0) {
        return eventTurnId ? { turnId: eventTurnId } : {};
      }
      const chunkTurnId =
        (typeof chunk.turn_id === 'string' && chunk.turn_id.trim()) ||
        (typeof chunk.turnId === 'string' && chunk.turnId.trim()) ||
        eventTurnId;
      const chunkMsgId =
        (typeof chunk.msg_id === 'string' && chunk.msg_id.trim()) ||
        (typeof chunk.msgId === 'string' && chunk.msgId.trim()) ||
        undefined;
      const content = chunk.msg_content ?? chunk.msgContent ?? chunk.content;
      if (typeof content === 'string' && content.length > 0) {
        return {
          textDelta: content,
          ...(chunkMsgId ? { messageId: chunkMsgId } : {}),
          ...(chunkTurnId ? { turnId: chunkTurnId } : {}),
        };
      }
    }
  }

  if (event.type === 2 || event.type === 'agent_message') {
    const msg = (event.agent_message ?? event.agentMessage) as
      | Record<string, unknown>
      | undefined;
    if (msg && typeof msg === 'object' && msg.role === 'assistant') {
      const msgId =
        (typeof msg.msg_id === 'string' && msg.msg_id.trim()) ||
        (typeof msg.msgId === 'string' && msg.msgId.trim()) ||
        undefined;
      const turnId =
        (typeof msg.turn_id === 'string' && msg.turn_id.trim()) ||
        (typeof msg.turnId === 'string' && msg.turnId.trim()) ||
        eventTurnId;
      const content = msg.msg_content ?? msg.msgContent ?? msg.content;
      const contentSource = msg.msg_content_source ?? msg.msgContentSource;
      if (
        msg.finish_reason === 'error' ||
        msg.finishReason === 'error' ||
        contentSource === 'system_error'
      ) {
        return {
          error:
            typeof content === 'string' && content.trim()
              ? content.trim()
              : 'Assistant turn failed',
          ...(msgId ? { messageId: msgId } : {}),
          ...(turnId ? { turnId } : {}),
        };
      }
      const msgKind = typeof msg.kind === 'string' ? msg.kind.trim() : '';
      const msgType = msg.msg_type ?? msg.msgType;
      if (msgKind.length > 0 || msgType === MSG_TYPE_SYSTEM_EVENT) {
        return {
          ...(msgId
            ? { rejectedMessageId: msgId, messageId: msgId }
            : { rejectedAnonymousMessage: true }),
          ...(turnId ? { turnId } : {}),
        };
      }
      if (typeof content === 'string') {
        const visible = stripInternalRuntimeXml(content);
        if (visible.length > 0) {
          return {
            finalAssistantText: visible,
            ...(msgId ? { messageId: msgId } : {}),
            ...(turnId ? { turnId } : {}),
          };
        }
      }
      return {
        ...(msgId
          ? { rejectedMessageId: msgId, messageId: msgId }
          : { rejectedAnonymousMessage: true }),
        ...(turnId ? { turnId } : {}),
      };
    }
  }

  return eventTurnId ? { turnId: eventTurnId } : {};
}

function sanitizeInlinePromptLabel(value: string): string {
  return value.replace(/[\r\n]+/gu, ' ').trim();
}

function formatWishPrompt(
  text: string,
  folders: readonly FolderRef[],
  resolveFolderPath: (id: string) => string | undefined,
  legacyUnresolvedAttachments: readonly Attachment[] = [],
): string {
  const lines: string[] = [];
  if (text) {
    lines.push(text);
  }
  if (legacyUnresolvedAttachments.length > 0) {
    lines.push(
      `[Attachments: ${legacyUnresolvedAttachments
        .map((a) => `${sanitizeInlinePromptLabel(a.name)} (${a.kind})`)
        .join(', ')}]`,
    );
  }
  if (folders.length > 0) {
    lines.push(
      `[Folders: ${folders
        .map((f) => {
          const safeName = sanitizeInlinePromptLabel(f.name);
          const resolved = resolveFolderPath(f.id);
          return resolved
            ? `${safeName} (${f.kind}: ${sanitizeInlinePromptLabel(resolved)})`
            : `${safeName} (${f.kind})`;
        })
        .join(', ')}]`,
    );
  }
  return lines.join('\n');
}

export class TinyBunnyCoreEngine {
  readonly dataDir: string;
  readonly statePath: string;
  readonly history: PureHistoryStore;
  readonly settings: SettingsStore;
  readonly attachments: AttachmentRegistry;
  readonly cliAccount: CliAccountService;
  readonly cliSecurity: CliSecurityService;
  readonly cliChat: CliChatService;
  readonly cliExtensions: CliExtensionsService;
  readonly cliBridges: CliBridgesService;
  readonly workers: WorkerService;
  readonly swarm: SwarmService;
  readonly events: CoreEventLog;
  readonly queueEvents: ConversationQueueEventHub;
  readonly nativeQueue: NativeQueueProjectionStore;
  readonly miniAppGateway: MiniAppGateway;
  readonly miniAppAgentGateway: MiniAppAgentGateway;
  readonly miniAppPresenter: TinyBunnyMiniAppPresenter;

  private readonly runtimeMode: CoreRuntimeMode;
  private readonly allowOfflineConversationExecutor: boolean;
  private readonly enableLiveMcp: boolean;
  private readonly defaultWorkspaceDir?: string;
  private readonly pinnedDefaultWorkspaceDir?: string;
  private readonly pinnedManagedWorkspaceDir?: string;
  private readonly workspaceAliases = new Map<string, string>();
  private readonly activeMiniAppArtifacts = new Map<
    string,
    ActiveMiniAppArtifact
  >();
  private readonly runtimeReplyBridgeOverride?: RuntimeReplyBridge;
  private readonly runtimeLifecycleBridgeOverride?: RuntimeLifecycleBridge;
  private readonly hostToolContributor?: CreateLocalRuntimeHostOptions['hostToolContributor'];
  private workersEventsReady = false;
  private readonly cancellingTaskOverlays = new Map<
    string,
    {
      readonly token: symbol;
      readonly at: string;
      promise?: Promise<void>;
    }
  >();
  private readonly workerSessionPermissionHandlers = new Map<
    string,
    {
      readonly token: symbol;
      readonly handler: (
        request: WorkerPermissionRequest,
        signal?: AbortSignal,
      ) => Promise<PermissionReply>;
    }
  >();
  private readonly pendingWorkerPermissionTasks = new Map<
    string,
    Promise<void>
  >();
  private lastWorkerCatalogSummary: string | undefined;
  private workerCatalogSyncInFlight: Promise<void> | undefined;
  private workerCatalogSyncRequested = false;
  private workerCatalogSyncForce = false;
  private readonly offlineTurnDelayMs: number;
  private readonly turnOverConfirmationTtlMs: number;

  private state: PersistedCoreState;
  /** Latest known live processGeneration per pluginId for rotation detection. */
  private readonly activeMiniAppGenerations = new Map<string, string>();
  /** Cached manifest `surface.window` limits per pluginId for bridge policy checks. */
  private readonly miniAppSurfaceWindows = new Map<
    string,
    MiniAppSurfaceWindowSpec
  >();
  /** Cached manifest `agentAccess` declarations per pluginId. */
  private readonly miniAppAgentAccess = new Map<
    string,
    readonly MiniAppAgentAccessScope[]
  >();
  /** Cached manifest `agentConcurrency` declarations per pluginId. */
  private readonly miniAppAgentConcurrency = new Map<string, number>();
  /** Dedicated hidden runtime sessions bound to each MiniApp detail conversation segment. */
  private readonly miniAppRuntimeSessions = new Map<
    string,
    MiniAppHiddenRuntimeSession
  >();
  /** In-flight staged next-segment hidden bindings keyed by `${appId}::${segmentId}` during two-phase turn-over. */
  private readonly stagedMiniAppRuntimeSessions = new Map<
    string,
    MiniAppHiddenRuntimeSession
  >();
  /** Retired MiniApp hidden runtime session IDs so late upstream prompts never become worker cards. */
  private readonly retiredMiniAppRuntimeSessions = new Map<
    string,
    { readonly appId: string; readonly segmentId: string }
  >();
  /** Singleflight map preventing concurrent hidden session creation for the same MiniApp. */
  private readonly pendingMiniAppSessionCreates = new Map<
    string,
    Promise<MiniAppHiddenRuntimeSession>
  >();
  /** Tracks which persisted hidden session IDs have been verified against the active runtime host. */
  private readonly verifiedLiveSessionIds = new Set<string>();
  private readonly runtimeSessionsFilePath: string;
  private readonly privateArtifactsFilePath: string;
  private readonly registeredAgentHostBridge: MiniAppAgentHostBridge;
  /** Dedupes redundant `syncAppDetails` writes when MiniApp metadata/models/plugins are unchanged. */
  private lastAppDetailsSyncFingerprint?: string;
  private readonly runtimeCardMeta = new Map<string, RuntimeCardMeta>();
  private readonly conversationLocks = new Map<string, Promise<void>>();
  private readonly activeTurnControllers = new Map<string, AbortController>();
  private readonly activeObserverControllersByKey = new Map<
    string,
    Set<AbortController>
  >();
  private readonly activeTurnPromisesByKey = new Map<string, Promise<void>>();
  private readonly activeObserverPromisesByKey = new Map<
    string,
    Set<Promise<void>>
  >();
  private readonly pendingQueueMetaCommits = new Map<string, Promise<void>>();
  private readonly turnOverInProgressByKey = new Map<string, Promise<void>>();
  private readonly abortReasons = new WeakMap<
    AbortController,
    'close' | 'stop-pending' | 'stop-confirmed' | 'turn-over'
  >();
  private readonly activeTurnExecutionKind = new Map<
    string,
    'live' | 'offline'
  >();
  private readonly activeTurnPromises = new Set<Promise<void>>();
  private readonly pendingDrainPromises = new Set<Promise<void>>();
  private readonly pendingHistoryArchives = new Set<Promise<void>>();
  private readonly pendingHistoryRetryEntries = new Map<string, HistoryEntry>();
  private readonly deletedHistoryEntryIds = new Set<string>();
  private readonly activeTurnArchiveContext = new Map<
    string,
    {
      readonly source: Conversation;
      readonly userMessage: ChatMessage;
      readonly userMessageIds: Set<string>;
      readonly userMessages: Map<string, ChatMessage>;
      readonly pendingStartupSteerIds: Set<string>;
      readonly assistantId: string;
      readonly segmentId: string;
      readonly folders: readonly FolderRef[];
      readonly projectId?: string;
      readonly sessionId?: string;
      turnId?: string;
      archivedSnapshotTaken: boolean;
      terminationArchived: boolean;
    }
  >();
  private readonly unadmittedStartupSteerMessageIds = new Set<string>();
  private readonly activeTurnSteers = new Map<string, string[]>();
  private readonly pendingStartupSteers = new Map<
    string,
    PendingStartupSteer[]
  >();
  private readonly pausedQueueConversations = new Set<ConversationId>();
  private readonly requestDedupe = new Map<
    ConversationId,
    Map<string, RequestDedupeEntry>
  >();
  private readonly pendingTurnOverConfirmations = new Map<
    string,
    PendingTurnOverConfirmation
  >();

  private runtimeHost?: TinyBunnyRuntimeHost;
  private runtimeInitPromise?: Promise<TinyBunnyRuntimeHost | undefined>;
  private bunnyGlobalSyncPending = false;
  private modelsSettingsChain: Promise<void> = Promise.resolve();
  private bunnyReplySyncChain: Promise<void> = Promise.resolve();
  private taskSyncChain: Promise<void> = Promise.resolve();
  private bunnyTurnOverInProgress = false;
  private pendingBunnyTurnOverDeferredSyncs: Array<{
    readonly finishedTurnId?: string;
    readonly silent?: boolean;
  }> = [];
  private readonly activeBunnyUserTurnIds = new Set<string>();
  private readonly activeOwnedLiveTurnIds = new Set<string>();
  private readonly observedRuntimeTurnIds = new Set<string>();
  private readonly observedQueueItemIds = new Set<string>();
  private readonly activeRuntimeTurnBySession = new Map<
    string,
    {
      readonly turnId: string;
      readonly source?: string;
      readonly queueItemIds?: readonly string[];
    }
  >();
  private readonly externalWakeTurnStatusBySession = new Map<
    string,
    {
      readonly turnId: string;
      readonly segmentId: string;
      priorStatus: AgentStatus;
    }
  >();
  private readonly deferredExternalWakeRestoreByTurnKey = new Map<
    string,
    {
      readonly resolved: NonNullable<
        ReturnType<TinyBunnyCoreEngine['resolveConversationByRuntimeSessionId']>
      >;
      readonly wake: {
        readonly turnId: string;
        readonly segmentId: string;
        readonly priorStatus: AgentStatus;
      };
    }
  >();
  private readonly activeNativeTurnObservers = new Set<Promise<void>>();
  private readonly nativeQueueRefreshChains = new Map<
    ConversationId,
    Promise<ConversationQueue>
  >();
  private readonly activeSubmittingOpIds = new Set<string>();
  private bunnyMainSessionId?: string;
  private bunnyAgentName?: string;
  private activeOwnerToken?: string;
  private readonly knownTaskSessionIds = new Set<string>();
  private readonly knownChildSessionIds = new Set<string>();
  private readonly childToTaskId = new Map<string, string>();
  private readonly spaceNamesById = new Map<string, string>();
  private readonly artifactRecordsById = new Map<string, CoreArtifactRecord>();
  private readonly catalogManagedArtifactIds = new Set<string>();
  private folderAuthVersion = 0;
  private miniAppCatalogVersion = 0;
  private artifactStatusRevision = 0;
  private readonly artifactStatusRevisionById = new Map<string, number>();
  private boardProjectionIncomplete = false;
  private artifactCatalogResumeCursor?: string;
  private artifactCatalogStatus: {
    readonly supported: boolean;
    readonly incomplete: boolean;
    readonly indexing: boolean;
    readonly indexErrorCount: number;
    readonly unsupportedReason?: string;
  } = {
    supported: false,
    incomplete: false,
    indexing: false,
    indexErrorCount: 0,
  };
  private runtimeEventAbort?: AbortController;
  private runtimeEventPump?: Promise<void>;
  private statePersistPending = false;
  private closed = false;

  constructor(options: TinyBunnyCoreEngineOptions) {
    enforceZeroTelemetryEnvironment();
    this.dataDir = assertSafeIsolatedDataDir(options.dataDir);
    mkdirSync(this.dataDir, { recursive: true });

    this.runtimeMode = options.runtimeMode ?? 'auto';
    this.allowOfflineConversationExecutor =
      (typeof __TINY_BUNNY_CORE_VERIFY_BUILD__ === 'undefined' ||
        __TINY_BUNNY_CORE_VERIFY_BUILD__) &&
      (this.runtimeMode === 'offline' ||
        options.allowOfflineConversationExecutor === true);
    this.enableLiveMcp = options.enableLiveMcp !== false;
    const rawDefaultWs = options.defaultWorkspaceDir?.trim();
    if (rawDefaultWs) {
      const canonicalDefaultWs =
        canonicalizePathWithExistingAncestor(rawDefaultWs);
      this.defaultWorkspaceDir = canonicalDefaultWs;
      this.pinnedDefaultWorkspaceDir = canonicalDefaultWs;
      const resolvedRawDefaultWs = path.resolve(rawDefaultWs);
      const normRaw =
        process.platform === 'win32'
          ? resolvedRawDefaultWs.toLowerCase()
          : resolvedRawDefaultWs;
      const normCanonical =
        process.platform === 'win32'
          ? canonicalDefaultWs.toLowerCase()
          : canonicalDefaultWs;
      if (normRaw !== normCanonical) {
        this.workspaceAliases.set(resolvedRawDefaultWs, canonicalDefaultWs);
      }
    }
    const canonicalDataDir = canonicalizePathWithExistingAncestor(this.dataDir);
    const expectedManagedWs = path.join(canonicalDataDir, 'workspace');
    const normalizeWsCompare = (p: string): string =>
      process.platform === 'win32'
        ? path.resolve(p).toLowerCase()
        : path.resolve(p);
    try {
      if (!existsSync(expectedManagedWs)) {
        mkdirSync(expectedManagedWs, { recursive: true });
      }
      const lst = lstatSync(expectedManagedWs);
      if (!lst.isSymbolicLink() && lst.isDirectory()) {
        const realManagedWs = realpathSync(expectedManagedWs);
        if (
          normalizeWsCompare(realManagedWs) ===
          normalizeWsCompare(expectedManagedWs)
        ) {
          this.pinnedManagedWorkspaceDir = realManagedWs;
        }
      }
    } catch {
      // Refuse to auto-authorize a redirected or inaccessible managed workspace directory.
      this.pinnedManagedWorkspaceDir = undefined;
    }
    this.runtimeReplyBridgeOverride = options.runtimeReplyBridge;
    this.runtimeLifecycleBridgeOverride = options.runtimeLifecycleBridge;
    this.hostToolContributor = options.hostToolContributor;
    this.offlineTurnDelayMs =
      typeof options.offlineTurnDelayMs === 'number' &&
      options.offlineTurnDelayMs >= 0
        ? options.offlineTurnDelayMs
        : DEFAULT_OFFLINE_TURN_DELAY_MS;
    this.turnOverConfirmationTtlMs =
      typeof options.turnOverConfirmationTtlMs === 'number' &&
      options.turnOverConfirmationTtlMs > 0
        ? options.turnOverConfirmationTtlMs
        : DEFAULT_TURN_OVER_CONFIRMATION_TTL_MS;

    this.statePath = path.join(this.dataDir, 'state.json');
    this.runtimeSessionsFilePath = path.join(
      this.dataDir,
      'private-runtime-sessions.json',
    );
    this.privateArtifactsFilePath = path.join(
      this.dataDir,
      'private-artifacts.json',
    );
    this.history = new PureHistoryStore({ dataDir: this.dataDir });
    this.settings = new SettingsStore(this.dataDir);
    this.attachments = new AttachmentRegistry(this.dataDir);
    this.nativeQueue = new NativeQueueProjectionStore(this.dataDir);
    this.cliAccount = new CliAccountService({
      dataDir: this.dataDir,
      ensureLiveRuntime: () => this.ensureLiveRuntime(),
      getLiveRuntimeHost: () => this.runtimeHost,
      resolveConversationRuntimeSessionId: async (conversationId) => {
        const resolved = this.resolvePublicConversation(conversationId);
        if (resolved.source.kind === 'bunny') {
          await this.ensureLiveRuntime();
          return this.bunnyMainSessionId;
        }
        const hidden = await this.ensureMiniAppHiddenRuntimeSession(
          resolved.source.appId,
        );
        return hidden?.runtimeSessionId;
      },
      onModelsOrProvidersChanged: async (change) => {
        if (change?.reason === 'global-model-selected') {
          this.settings.setBunnyRoleModel(change.globalDefaultModel);
          this.bunnyGlobalSyncPending = false;
        }
        if (this.runtimeHost) {
          // Only fall back Bunny's main session on provider/credential changes, and ONLY when
          // the main session's actual active model is no longer runnable — never clobber a
          // freshly selected per-session model or a still-runnable session override.
          const isProviderChange =
            !change || change.reason === 'providers-changed';
          if (isProviderChange && this.bunnyMainSessionId) {
            const sessionModels = await this.runtimeHost.cliService
              .listModels({ sessionId: this.bunnyMainSessionId })
              .catch(() => null);
            // Only fall back when listModels succeeded and confirmed the session's active model
            // is missing or no longer runnable; never overwrite on transient read failures.
            if (Array.isArray(sessionModels)) {
              const activeSelected = sessionModels.find(
                (entry) =>
                  entry &&
                  typeof entry === 'object' &&
                  (entry as Record<string, unknown>).selected === true,
              ) as Record<string, unknown> | undefined;
              const activeRef: ModelRef | undefined =
                activeSelected &&
                typeof activeSelected.providerId === 'string' &&
                typeof activeSelected.modelId === 'string'
                  ? {
                      providerId: activeSelected.providerId,
                      modelId: activeSelected.modelId,
                    }
                  : undefined;
              const sessionCurrentlyRunnable = Boolean(
                activeRef && this.isModelRefDirectlyRunnable(activeRef),
              );
              if (!sessionCurrentlyRunnable) {
                const currentBunnyRole =
                  this.settings.getSettings().models.roles.bunny;
                const fallback =
                  this.resolveEffectiveRunnableModelRef(currentBunnyRole);
                if (this.isModelRefDirectlyRunnable(fallback)) {
                  await this.runtimeHost.cliService
                    .selectModel({
                      providerId: fallback.providerId,
                      modelId: fallback.modelId,
                      sessionId: this.bunnyMainSessionId,
                    })
                    .catch(() => undefined);
                }
              }
            }
          }
          if (change?.reason !== 'session-model-selected') {
            await this.runtimeHost
              .syncCapabilityRoles(this.buildFourTierModelConfig())
              .catch(() => undefined);
            await this.syncAppDetailsWithSettings(this.runtimeHost).catch(
              () => undefined,
            );
          }
        }
      },
      ...(options.miniMaxOAuthClientFactory
        ? { miniMaxOAuthClientFactory: options.miniMaxOAuthClientFactory }
        : {}),
      ...(options.miniMaxOAuthEndpointEnvironment
        ? {
            miniMaxOAuthEndpointEnvironment:
              options.miniMaxOAuthEndpointEnvironment,
          }
        : {}),
    });
    this.cliSecurity = new CliSecurityService({
      dataDir: this.dataDir,
      settings: this.settings,
      getLiveRuntimeHost: () => this.runtimeHost,
      getActiveReplyBridge: () => this.getActiveReplyBridge(),
      resolveAuthorizedFolderPath: (folderId) =>
        this.resolveAuthorizedFolderPath(folderId),
      getPendingPermissionCard: (requestId) => {
        const card = this.state.cards.find(
          (c) => c.id === requestId && c.kind === 'permission',
        );
        if (card?.kind !== 'permission') return undefined;
        const meta = this.runtimeCardMeta.get(requestId);
        return {
          requestId,
          state: card.state,
          ...(meta?.agentName ? { agentName: meta.agentName } : {}),
          allowAlwaysSupported: meta?.allowAlwaysSupported === true,
        };
      },
      markPermissionCardAnswered: (requestId, reply) => {
        const currentIdx = this.state.cards.findIndex(
          (c) => c.id === requestId && c.kind === 'permission',
        );
        if (currentIdx < 0) return;
        const currentCard = this.state.cards[currentIdx];
        if (currentCard?.kind !== 'permission') return;
        const resolved: InlineCard = {
          ...currentCard,
          state: 'answered',
          reply,
        };
        this.state.cards[currentIdx] = resolved;
        this.runtimeCardMeta.delete(requestId);
        this.persistState();
        this.events.emit({ type: 'card.changed', card: resolved });
        this.refreshStatusAfterCardChange(currentCard.source);
      },
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.sandboxAdapter
        ? { sandboxAdapter: options.sandboxAdapter }
        : {}),
    });
    this.cliChat = new CliChatService({
      dataDir: this.dataDir,
      getLiveRuntimeHost: () => this.runtimeHost,
      ensureLiveRuntime: () => this.ensureLiveRuntime(),
      getBunnyMainSessionId: () => this.bunnyMainSessionId,
      getBunnyAgentName: () => this.bunnyAgentName ?? 'bunny',
      isHiddenRuntimeSessionId: (runtimeSessionId) => {
        if (
          this.bunnyMainSessionId &&
          runtimeSessionId === this.bunnyMainSessionId
        )
          return true;
        if (this.retiredMiniAppRuntimeSessions.has(runtimeSessionId))
          return true;
        if (this.isKnownBackgroundTaskSession(runtimeSessionId)) return true;
        for (const binding of this.miniAppRuntimeSessions.values()) {
          if (binding.runtimeSessionId === runtimeSessionId) return true;
        }
        return false;
      },
      isBackgroundTaskSessionId: (runtimeSessionId) =>
        this.isKnownBackgroundTaskSession(runtimeSessionId),
      resolveConversationRuntimeSessionId: async (conversationId) => {
        const resolved = this.resolvePublicConversation(conversationId);
        if (resolved.source.kind === 'bunny') {
          if (!this.runtimeHost && this.runtimeMode !== 'offline') {
            await this.ensureLiveRuntime();
          }
          if (!this.bunnyMainSessionId) return undefined;
          return {
            sessionId: this.bunnyMainSessionId,
            agentName: this.bunnyAgentName ?? 'bunny',
          };
        }
        const hidden = await this.ensureMiniAppHiddenRuntimeSession(
          resolved.source.appId,
        );
        if (!hidden) return undefined;
        return {
          sessionId: hidden.runtimeSessionId,
          agentName: hidden.agentName,
        };
      },
      isConversationBusy: (conversationId) => {
        if (conversationId.startsWith('session:')) return false;
        const { turnKey } = this.resolvePublicConversation(conversationId);
        return this.isConversationBusy(turnKey);
      },
      getConversationQueueCount: (conversationId) => {
        if (conversationId.startsWith('session:')) return 0;
        const { conversationId: normalized } =
          this.resolvePublicConversation(conversationId);
        return this.toConversationQueue(normalized).messages.length;
      },
      isMiniMaxSignedIn: () =>
        Boolean(this.cliAccount.getRuntimeAuthContext()?.accessToken),
      sendConversationMessage: (conversationId, input, extras) =>
        this.sendConversationMessage(conversationId, input, extras),
      compactConversation: (conversationId, input) =>
        this.compactConversation(conversationId, input),
      getConversationMessages: (conversationId) => {
        if (conversationId.startsWith('session:')) return [];
        const { source } = this.resolvePublicConversation(conversationId);
        return source.kind === 'bunny'
          ? [...this.state.bunny.messages]
          : [...this.ensureMiniAppDetail(source.appId).messages];
      },
      resolveConversationSkillScope: async (rawConversationId) => {
        const trimmed = rawConversationId.trim();
        if (trimmed.startsWith('miniapp:')) {
          const appId = trimmed.slice('miniapp:'.length).trim();
          if (appId && !FORBIDDEN_APP_KEYS.has(appId)) {
            const hidden = this.miniAppRuntimeSessions.get(appId);
            let agentName =
              hidden?.agentName || normalizeAppDetailAgentName(appId);
            let workspaceDir = this.defaultWorkspaceDir;
            if (hidden?.runtimeSessionId && this.runtimeHost) {
              const info = await this.runtimeHost.cliService
                .getSession({ id: hidden.runtimeSessionId })
                .catch(() => undefined);
              if (info?.session?.agentName) agentName = info.session.agentName;
              if (info?.session?.workspaceDir)
                workspaceDir = info.session.workspaceDir;
            }
            return {
              agentName,
              ...(workspaceDir ? { workspaceDir } : {}),
            };
          }
        }
        const resolved = await this.resolveVisibleConversationSessionContext(
          trimmed,
        ).catch(() => undefined);
        if (resolved) {
          return {
            ...(resolved.agentName ? { agentName: resolved.agentName } : {}),
            ...(resolved.workspaceDir
              ? { workspaceDir: resolved.workspaceDir }
              : {}),
          };
        }
        return {
          agentName: this.bunnyAgentName ?? 'bunny',
          ...(this.defaultWorkspaceDir
            ? { workspaceDir: this.defaultWorkspaceDir }
            : {}),
        };
      },
    });
    this.cliExtensions = new CliExtensionsService({
      dataDir: this.dataDir,
      isOfflineMode: () => this.runtimeMode === 'offline',
      getLiveRuntimeHost: () => this.runtimeHost,
      ensureLiveRuntime: () => this.ensureLiveRuntime(),
      getBunnyMainSessionId: () => this.bunnyMainSessionId,
      getBunnyAgentName: () => this.bunnyAgentName ?? 'bunny',
      resolveVisibleConversationSession: (rawConversationId) =>
        this.resolveVisibleConversationSessionContext(rawConversationId),
      stopMiniAppIfRunning: async (appId) => {
        const active = this.state.board.miniapps.find((a) => a.id === appId);
        const detailBusy =
          getOwn(this.state.details, appId)?.status.state === 'working';
        const turnActive = this.activeTurnControllers.has(`miniapp:${appId}`);
        if (
          active?.state === 'running' ||
          active?.state === 'starting' ||
          this.activeMiniAppGenerations.has(appId) ||
          detailBusy ||
          turnActive
        ) {
          try {
            await this.stopMiniApp(appId);
          } catch (error) {
            // Only ignore idempotent NOT_FOUND (already absent/stopped); propagate real stop errors!
            if (error instanceof HttpError && error.status === 404) {
              return;
            }
            throw error;
          }
        }
      },
      removeMiniAppFromBoard: (appId) => {
        this.removeMiniAppFromBoard(appId);
      },
      refreshRuntimeCapabilities: async () => {
        if (!this.runtimeHost) return;
        await this.syncMiniAppsFromLiveRuntime(this.runtimeHost).catch(
          () => undefined,
        );
        await this.syncAppDetailsWithSettings(this.runtimeHost, {
          force: true,
        }).catch(() => undefined);
      },
    });
    this.cliBridges = new CliBridgesService({
      dataDir: this.dataDir,
      isOfflineMode: () => this.runtimeMode === 'offline',
      getLiveRuntimeHost: () => this.runtimeHost,
      ensureLiveRuntime: () => this.ensureLiveRuntime(),
      getBunnyAgentName: () => this.bunnyAgentName ?? 'bunny',
      getBunnyMainSessionId: () => this.bunnyMainSessionId,
      resolveVisibleConversationSession: (rawConversationId) =>
        this.resolveVisibleConversationSessionContext(rawConversationId),
      toVisiblePublicSessionHandle: async (runtimeSessionId) => {
        const trimmed = runtimeSessionId.trim();
        if (!trimmed) return undefined;
        if (this.bunnyMainSessionId && trimmed === this.bunnyMainSessionId)
          return 'bunny';
        if (this.retiredMiniAppRuntimeSessions.has(trimmed)) return undefined;
        for (const binding of this.miniAppRuntimeSessions.values()) {
          if (binding.runtimeSessionId === trimmed) return undefined;
        }
        const host = this.runtimeHost;
        if (!host) return undefined;
        try {
          const info = await host.cliService.getSession({ id: trimmed });
          if (
            !info?.session ||
            !this.cliChat.isVisibleSessionRecord(
              info.session as unknown as Record<string, unknown>,
            )
          ) {
            return undefined;
          }
          return this.cliChat.toPublicSessionHandle(trimmed);
        } catch (error) {
          if (isConfirmedSessionNotFoundError(error)) {
            return undefined;
          }
          // Never expose raw filesystem/DB exception messages (which may contain host paths) to Shell.
          throw new HttpError(
            502,
            'SESSION_LOOKUP_FAILED',
            '暂时无法校验目标会话可见性，请稍后重试。',
          );
        }
      },
      resolveAuthorizedFolderPath: (folderId) =>
        this.resolveAuthorizedFolderPath(folderId),
      getFolderGrantAccess: (folderId) =>
        this.settings
          .getSettings()
          .files.folders.find((g) => g.folder.id === folderId)?.access,
      getFolderGrantGeneration: (folderId) =>
        this.settings.getFolderGrantGeneration(folderId),
      toRuntimeProviderId: (providerId) => providerId.trim(),
    });
    this.workers = new WorkerService({
      dataDir: this.dataDir,
      getModelRoles: () => this.settings.getSettings().models.roles,
      getWorkerSettings: () => this.settings.getWorkerSettings(),
      persistWorkerSettings: (next) => {
        this.settings.setWorkerSettings(next);
      },
      updateWorkerSettings: (updater) =>
        this.settings.updateWorkerSettings(updater),
      getRunnableCliModelCatalog: () =>
        this.cliAccount.getRunnableCliModelCatalog(),
      getLiveRuntimeHost: () => this.runtimeHost,
      ensureLiveRuntime: () => this.ensureLiveRuntime(),
      resolveRuntimeProviderId: (providerId) => {
        const trimmed = providerId.trim();
        return trimmed === 'minimax_api' ? 'minimax' : trimmed;
      },
      bindSessionPermissionHandler: (sessionId, handler) =>
        this.bindWorkerSessionPermissionHandler(sessionId, handler),
      onProfilesUpdated: async () => {
        if (this.runtimeHost) {
          await this.syncWorkerCapabilityCatalog(this.runtimeHost).catch(
            () => undefined,
          );
        }
      },
      schedulerOptions: {
        onOccupancyChanged: (occupancy) => {
          if (!this.workersEventsReady) return;
          this.events.broadcastEphemeral({
            type: 'worker.occupancy.changed',
            occupancy,
          });
        },
      },
    });
    this.swarm = new SwarmService({
      dataDir: this.dataDir,
      workerService: this.workers,
      getDefaultWorkspaceDir: () =>
        this.defaultWorkspaceDir ??
        this.pinnedManagedWorkspaceDir ??
        this.dataDir,
      getLiveCliService: () =>
        this.runtimeHost?.cliService as unknown as
          | BuiltinPiCliServiceLike
          | undefined,
      onCompletionReflow: (payload) =>
        this.handleSwarmCompletionReflow(payload),
      onSwarmEvent: (event) => {
        if (!this.workersEventsReady) return;
        const { cursor: _ignoredCursor, at, ...payload } = event;
        this.events.emit(payload, at);
      },
    });
    this.settings.setOnSettingsReloaded((reloaded) => {
      if (reloaded.workers) {
        this.workers.syncConcurrencyFromSettings(reloaded.workers.concurrency);
      }
      if (this.runtimeHost) {
        void this.syncWorkerCapabilityCatalog(this.runtimeHost).catch(
          () => undefined,
        );
      }
    });
    this.events = new CoreEventLog(this.dataDir, {
      ...(options.maxRetainedEvents !== undefined
        ? { maxRetainedEvents: options.maxRetainedEvents }
        : {}),
    });
    this.queueEvents = new ConversationQueueEventHub();
    this.miniAppGateway = new MiniAppGateway({
      isGenerationCurrent: (coords) => {
        if (!this.runtimeHost) return true;
        const cred = getMiniAppLoopbackCredential(
          coords.appId,
          coords.generation,
        );
        return Boolean(
          cred &&
            cred.origin === coords.origin &&
            cred.token === coords.loopbackHeader.value,
        );
      },
    });
    this.miniAppPresenter = new TinyBunnyMiniAppPresenter({
      onOpen: async ({ pluginId, signal }) => {
        const opened = await this.openMiniApp(pluginId, {
          signal,
          fromPresenter: true,
        });
        return {
          viewToken: opened.viewToken,
          generation: this.activeMiniAppGenerations.get(pluginId),
        };
      },
      onClose: async ({ pluginId }) => {
        this.miniAppGateway.revokeApp(pluginId);
        this.miniAppAgentGateway.cancelProcessRuns(pluginId);
        this.activeMiniAppGenerations.delete(pluginId);
        this.miniAppSurfaceWindows.delete(pluginId);
        this.miniAppAgentAccess.delete(pluginId);
        this.miniAppAgentConcurrency.delete(pluginId);
        const existing = this.state.board.miniapps.find(
          (item) => item.id === pluginId,
        );
        if (existing && existing.state !== 'stopped') {
          const stopped = this.upsertMiniAppRecord({
            ...existing,
            state: 'stopped',
          });
          this.events.emit({ type: 'miniapp.changed', app: stopped });
        }
      },
    });
    const allowOfflineAgentExecutor =
      this.runtimeMode === 'offline' ||
      options.allowOfflineMiniAppAgentExecutor === true ||
      process.env.TINY_BUNNY_OFFLINE_TEST_EXECUTOR === '1' ||
      process.env.TINY_BUNNY_FORCE_OFFLINE_AGENT_EXECUTOR === '1';
    this.miniAppAgentGateway = new MiniAppAgentGateway({
      dataDir: this.dataDir,
      allowOfflineTestExecutor: allowOfflineAgentExecutor,
      callbacks: {
        getManifestMeta: (appId) => this.resolveMiniAppAgentManifestMeta(appId),
        getActiveGeneration: (appId) =>
          this.activeMiniAppGenerations.get(appId),
        getModels: (input) => this.buildMiniAppAgentModels(input),
        getAgents: (input) => this.buildMiniAppAgentOptions(input),
        resolveHostWorkspaceDir: (input) =>
          this.resolveHostChatWorkspaceDir(input),
        getCurrentHostSession: (input) =>
          this.resolveCurrentHostSessionInfo(input),
        getUserSessionById: (sessionId) =>
          this.findVisibleUserSessionById(sessionId),
        listUserSessions: () => this.listVisibleUserSessions(),
        onOpenSessionInSidePanel: () => {
          // Recorded idempotently on MiniAppAgentGateway without triggering a Presenter view reload.
        },
        getLiveExecutor: () => this.buildLiveMiniAppAgentExecutor(),
      },
    });
    this.registeredAgentHostBridge =
      this.miniAppAgentGateway.createHostBridge();
    setMiniAppAgentHostBridge(this.registeredAgentHostBridge);

    this.state = this.loadState();
    for (const deletedId of this.state.deletedHistoryEntryIds) {
      this.deletedHistoryEntryIds.add(deletedId);
    }
    for (const pendingEntry of this.state.pendingHistoryEntries) {
      if (this.deletedHistoryEntryIds.has(pendingEntry.id)) continue;
      if (
        this.pendingHistoryRetryEntries.size >=
        MAX_NON_RECONSTRUCTABLE_PENDING_HISTORY_ENTRIES
      )
        break;
      if (!this.pendingHistoryRetryEntries.has(pendingEntry.id)) {
        this.pendingHistoryRetryEntries.set(pendingEntry.id, pendingEntry);
      }
    }
    for (const unadmittedId of this.state.unadmittedStartupSteerMessageIds) {
      this.unadmittedStartupSteerMessageIds.add(unadmittedId);
    }
    this.trimDeletedHistoryEntryIdsPreservingActive();
    this.state.deletedHistoryEntryIds = [...this.deletedHistoryEntryIds];
    this.hydrateBoardIndicesFromState();
    this.loadPrivateArtifactIndex();
    this.hydrateRequestDedupeFromState();
    this.loadRuntimeSessionBindings();
    for (const [appId, draft] of Object.entries(this.state.miniAppDrafts)) {
      if (draft) {
        this.miniAppGateway.restoreDraft(appId, draft);
      }
    }
    // Crash-recovery backfill: replay durably staged pendingHistoryEntries FIRST (preserving
    // terminationReason, entryKind:'report', taskId, turnId, and pinned projectId), then
    // backfill any persisted active-segment messages not yet committed to pure-history.jsonl.
    this.scheduleHistoryArchiveTask(() =>
      this.archiveActiveSegmentsBestEffort(),
    );
    this.workersEventsReady = true;
  }

  private loadRuntimeSessionBindings(): void {
    if (!existsSync(this.runtimeSessionsFilePath)) return;
    try {
      const parsed = JSON.parse(
        readFileSync(this.runtimeSessionsFilePath, 'utf8'),
      ) as Partial<PrivateRuntimeSessionsFile>;

      if (
        parsed.retired &&
        typeof parsed.retired === 'object' &&
        !Array.isArray(parsed.retired)
      ) {
        for (const [sessionId, meta] of Object.entries(parsed.retired)) {
          if (
            sessionId.trim() &&
            meta &&
            typeof meta === 'object' &&
            typeof meta.appId === 'string' &&
            typeof meta.segmentId === 'string'
          ) {
            this.retiredMiniAppRuntimeSessions.set(sessionId.trim(), {
              appId: meta.appId,
              segmentId: meta.segmentId,
            });
          }
        }
      }

      // Collect candidate bindings from both `active` and segment-indexed `bySegment`.
      // Only activate bindings whose `segmentId` strictly matches the committed `state.json`
      // detail segment; quarantine any mismatched or uncommitted records into `retired`.
      const candidates: Array<{
        readonly appId: string;
        readonly rec: MiniAppHiddenRuntimeSession;
      }> = [];
      const seenSessionIds = new Set<string>();
      const collect = (appId: string, raw: unknown) => {
        if (!appId || FORBIDDEN_APP_KEYS.has(appId)) return;
        const rec = parseHiddenRuntimeSessionRecord(raw);
        if (!rec || seenSessionIds.has(rec.runtimeSessionId)) return;
        seenSessionIds.add(rec.runtimeSessionId);
        candidates.push({ appId, rec });
      };

      if (
        parsed.active &&
        typeof parsed.active === 'object' &&
        !Array.isArray(parsed.active)
      ) {
        for (const [appId, raw] of Object.entries(parsed.active)) {
          collect(appId, raw);
        }
      }
      if (
        parsed.bySegment &&
        typeof parsed.bySegment === 'object' &&
        !Array.isArray(parsed.bySegment)
      ) {
        for (const [key, raw] of Object.entries(parsed.bySegment)) {
          const sep = key.indexOf('::');
          if (sep <= 0) continue;
          const appId = key.slice(0, sep);
          collect(appId, raw);
        }
      }

      for (const { appId, rec } of candidates) {
        const committedDetail = getOwn(this.state.details, appId);
        if (committedDetail && committedDetail.segmentId === rec.segmentId) {
          const prevActive = this.miniAppRuntimeSessions.get(appId);
          if (
            prevActive &&
            prevActive.runtimeSessionId !== rec.runtimeSessionId
          ) {
            this.retiredMiniAppRuntimeSessions.set(
              prevActive.runtimeSessionId,
              {
                appId,
                segmentId: prevActive.segmentId,
              },
            );
          }
          this.miniAppRuntimeSessions.set(appId, rec);
        } else {
          this.retiredMiniAppRuntimeSessions.set(rec.runtimeSessionId, {
            appId,
            segmentId: rec.segmentId,
          });
        }
      }

      while (
        this.retiredMiniAppRuntimeSessions.size > MAX_RETIRED_RUNTIME_SESSIONS
      ) {
        const oldest = this.retiredMiniAppRuntimeSessions.keys().next().value;
        if (oldest === undefined) break;
        this.retiredMiniAppRuntimeSessions.delete(oldest);
      }
    } catch {
      // Ignore corrupt private runtime session cache.
    }
  }

  private persistRuntimeSessionBindings(): void {
    this.runtimeLifecycleBridgeOverride?.beforePersistRuntimeSessions?.();
    const bySegment: Record<string, MiniAppHiddenRuntimeSession> = {};
    for (const [appId, rec] of this.miniAppRuntimeSessions.entries()) {
      bySegment[toSegmentBindingKey(appId, rec.segmentId)] = rec;
    }
    for (const [key, rec] of this.stagedMiniAppRuntimeSessions.entries()) {
      bySegment[key] = rec;
    }
    const file: PrivateRuntimeSessionsFile = {
      schemaVersion: 1,
      active: Object.fromEntries(this.miniAppRuntimeSessions.entries()),
      bySegment,
      retired: Object.fromEntries(this.retiredMiniAppRuntimeSessions.entries()),
    };
    writeJsonAtomic(this.runtimeSessionsFilePath, file);
    try {
      chmodSync(this.runtimeSessionsFilePath, 0o600);
    } catch {
      // Best-effort on Windows.
    }
  }

  /**
   * Phase 1 of two-phase MiniApp turn-over: durably persist the candidate next-segment
   * binding in `bySegment` while keeping the previous segment's `active` binding intact.
   * If writing `private-runtime-sessions.json` fails, memory is rolled back and `state.json`
   * remains untouched.
   */
  private stageCandidateMiniAppHiddenSession(
    appId: string,
    candidate: MiniAppHiddenRuntimeSession,
  ): void {
    const key = toSegmentBindingKey(appId, candidate.segmentId);
    const prevStaged = this.stagedMiniAppRuntimeSessions.get(key);
    this.stagedMiniAppRuntimeSessions.set(key, candidate);
    try {
      this.persistRuntimeSessionBindings();
    } catch (error) {
      if (prevStaged) {
        this.stagedMiniAppRuntimeSessions.set(key, prevStaged);
      } else {
        this.stagedMiniAppRuntimeSessions.delete(key);
      }
      throw error;
    }
  }

  /** Best-effort cleanup of an uncommitted staged candidate if `state.json` write fails. */
  private unstageCandidateMiniAppHiddenSessionBestEffort(
    appId: string,
    segmentId: string,
  ): void {
    const key = toSegmentBindingKey(appId, segmentId);
    if (!this.stagedMiniAppRuntimeSessions.delete(key)) return;
    try {
      this.persistRuntimeSessionBindings();
    } catch {
      // Even if cleanup write fails or process crashes, startup strictly matches `detail.segmentId`.
    }
  }

  /**
   * Phase 3 of two-phase MiniApp turn-over (invoked strictly AFTER `state.json` succeeds):
   * promotes the staged binding in memory, retires the old binding, and refreshes the private
   * session file best-effort (crash-safe because Phase 1 already persisted `bySegment[next]`).
   */
  private promoteMiniAppHiddenSessionAfterStateCommit(
    appId: string,
    candidate: MiniAppHiddenRuntimeSession | undefined,
    nextSegmentId: string,
  ): void {
    this.stagedMiniAppRuntimeSessions.delete(
      toSegmentBindingKey(appId, nextSegmentId),
    );
    const previous = this.miniAppRuntimeSessions.get(appId);
    if (
      previous &&
      (!candidate || previous.runtimeSessionId !== candidate.runtimeSessionId)
    ) {
      this.externalWakeTurnStatusBySession.delete(previous.runtimeSessionId);
      this.retiredMiniAppRuntimeSessions.set(previous.runtimeSessionId, {
        appId,
        segmentId: previous.segmentId,
      });
      while (
        this.retiredMiniAppRuntimeSessions.size > MAX_RETIRED_RUNTIME_SESSIONS
      ) {
        const oldest = this.retiredMiniAppRuntimeSessions.keys().next().value;
        if (oldest === undefined) break;
        this.retiredMiniAppRuntimeSessions.delete(oldest);
      }
    }
    if (candidate) {
      this.miniAppRuntimeSessions.set(appId, candidate);
      this.verifiedLiveSessionIds.add(candidate.runtimeSessionId);
    } else {
      this.miniAppRuntimeSessions.delete(appId);
    }
    if (candidate || previous) {
      try {
        this.persistRuntimeSessionBindings();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(
          `[tiny-bunny-core] Best-effort runtime session cleanup failed after state commit for "${appId}": ${message}`,
        );
      }
    }
  }

  private clearMiniAppContextReplayFlag(
    appId: string,
    runtimeSessionId: string,
  ): void {
    const current = this.miniAppRuntimeSessions.get(appId);
    if (
      !current ||
      current.runtimeSessionId !== runtimeSessionId ||
      !current.needsContextReplay
    ) {
      return;
    }
    const updated: MiniAppHiddenRuntimeSession = {
      runtimeSessionId: current.runtimeSessionId,
      segmentId: current.segmentId,
      agentName: current.agentName,
    };
    this.miniAppRuntimeSessions.set(appId, updated);
    try {
      this.persistRuntimeSessionBindings();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[tiny-bunny-core] Failed to persist cleared context replay flag for "${appId}": ${message}`,
      );
    }
  }

  private commitMiniAppHiddenSession(
    appId: string,
    binding: MiniAppHiddenRuntimeSession,
  ): void {
    const previous = this.miniAppRuntimeSessions.get(appId);
    if (previous && previous.runtimeSessionId !== binding.runtimeSessionId) {
      this.retiredMiniAppRuntimeSessions.set(previous.runtimeSessionId, {
        appId,
        segmentId: previous.segmentId,
      });
      while (
        this.retiredMiniAppRuntimeSessions.size > MAX_RETIRED_RUNTIME_SESSIONS
      ) {
        const oldest = this.retiredMiniAppRuntimeSessions.keys().next().value;
        if (oldest === undefined) break;
        this.retiredMiniAppRuntimeSessions.delete(oldest);
      }
    }
    this.miniAppRuntimeSessions.set(appId, binding);
    this.verifiedLiveSessionIds.add(binding.runtimeSessionId);
    this.persistRuntimeSessionBindings();
  }

  private hydrateRequestDedupeFromState(): void {
    this.requestDedupe.clear();
    for (const [convId, entries] of Object.entries(this.state.requestDedupe)) {
      if (!Array.isArray(entries)) continue;
      const map = new Map<string, RequestDedupeEntry>();
      for (const entry of entries) {
        if (
          entry &&
          typeof entry.requestId === 'string' &&
          entry.requestId &&
          typeof entry.fingerprint === 'string' &&
          entry.result &&
          typeof entry.result === 'object'
        ) {
          map.set(entry.requestId, entry);
        }
      }
      if (map.size > 0) {
        this.requestDedupe.set(convId, map);
      }
    }
  }

  get isLiveRuntimeActive(): boolean {
    return this.runtimeHost !== undefined;
  }

  /** Core-internal snapshot of active capability tiers (never exposed to Renderer). */
  get capabilityTiers(): TinyBunnyCapabilityTiersState | undefined {
    return this.runtimeHost?.capabilityTiers;
  }

  /** Core-internal accessor for the Bunny upstream session ID (never exposed to Renderer). */
  getBunnyRuntimeSessionId(): string | undefined {
    return this.bunnyMainSessionId;
  }

  /** Core-internal accessor for a MiniApp's hidden runtime session ID (never exposed to Renderer). */
  getMiniAppHiddenRuntimeSessionId(appId: string): string | undefined {
    return this.miniAppRuntimeSessions.get(appId)?.runtimeSessionId;
  }

  /** Core-internal accessor for a MiniApp's hidden runtime session binding (for verification tests only). */
  getMiniAppHiddenRuntimeSessionBinding(
    appId: string,
  ): MiniAppHiddenRuntimeSession | undefined {
    const rec = this.miniAppRuntimeSessions.get(appId);
    return rec ? { ...rec } : undefined;
  }

  /** Core-internal accessor for the active live runtime host (for verification tests only). */
  getLiveRuntimeHost(): TinyBunnyRuntimeHost | undefined {
    return this.runtimeHost;
  }

  /** Core-internal accessor for the latest app-details sync fingerprint (for verification tests only). */
  getLastAppDetailsSyncFingerprint(): string | undefined {
    return this.lastAppDetailsSyncFingerprint;
  }

  private loadState(): PersistedCoreState {
    if (!existsSync(this.statePath)) {
      return createInitialPersistedState();
    }
    try {
      const parsed = JSON.parse(
        readFileSync(this.statePath, 'utf8'),
      ) as Partial<PersistedCoreState>;
      const initial = createInitialPersistedState();
      const loadedQueues: Record<string, PersistedConversationQueue> = {};
      if (
        parsed.queues &&
        typeof parsed.queues === 'object' &&
        !Array.isArray(parsed.queues)
      ) {
        for (const [convId, rawQueue] of Object.entries(parsed.queues)) {
          if (
            rawQueue &&
            typeof rawQueue === 'object' &&
            typeof rawQueue.revisionSeq === 'number' &&
            Array.isArray(rawQueue.messages)
          ) {
            loadedQueues[convId] = {
              revisionSeq: Math.max(0, Math.floor(rawQueue.revisionSeq)),
              messages: [...rawQueue.messages],
            };
          }
        }
      }
      const loadedRequestDedupe: Record<string, RequestDedupeEntry[]> = {};
      if (
        parsed.requestDedupe &&
        typeof parsed.requestDedupe === 'object' &&
        !Array.isArray(parsed.requestDedupe)
      ) {
        for (const [convId, rawEntries] of Object.entries(
          parsed.requestDedupe,
        )) {
          if (Array.isArray(rawEntries)) {
            loadedRequestDedupe[convId] = rawEntries.filter(
              (e): e is RequestDedupeEntry =>
                Boolean(
                  e &&
                    typeof e === 'object' &&
                    typeof e.requestId === 'string' &&
                    typeof e.fingerprint === 'string' &&
                    e.result &&
                    typeof e.result === 'object',
                ),
            );
          }
        }
      }
      const loadedDetails: Record<string, DetailState> = {};
      if (
        parsed.details &&
        typeof parsed.details === 'object' &&
        !Array.isArray(parsed.details)
      ) {
        for (const [appId, detail] of Object.entries(parsed.details)) {
          if (
            FORBIDDEN_APP_KEYS.has(appId) ||
            !detail ||
            typeof detail !== 'object' ||
            !Array.isArray(detail.plugins) ||
            !Array.isArray(detail.messages)
          ) {
            continue;
          }
          loadedDetails[appId] = {
            ...detail,
            conversationId: toMiniAppConversationId(appId),
          };
        }
      }
      return {
        schemaVersion: 1,
        mode: parsed.mode ?? initial.mode,
        bunnySegmentSeq:
          typeof parsed.bunnySegmentSeq === 'number' &&
          parsed.bunnySegmentSeq >= 1
            ? parsed.bunnySegmentSeq
            : 1,
        bunnyCreatedAtMs:
          typeof parsed.bunnyCreatedAtMs === 'number' &&
          parsed.bunnyCreatedAtMs > 0
            ? parsed.bunnyCreatedAtMs
            : initial.bunnyCreatedAtMs,
        bunnyUpdatedAtMs:
          typeof parsed.bunnyUpdatedAtMs === 'number' &&
          parsed.bunnyUpdatedAtMs > 0
            ? parsed.bunnyUpdatedAtMs
            : initial.bunnyUpdatedAtMs,
        bunny: parsed.bunny
          ? {
              conversationId: BUNNY_CONVERSATION_ID,
              source: { kind: 'bunny' },
              segmentId:
                typeof parsed.bunny.segmentId === 'string' &&
                parsed.bunny.segmentId
                  ? parsed.bunny.segmentId
                  : 'bunny-seg-1',
              status: parsed.bunny.status ?? { ...IDLE_STATUS },
              messages: Array.isArray(parsed.bunny.messages)
                ? [...parsed.bunny.messages]
                : [],
            }
          : initial.bunny,
        board: {
          tasks: Array.isArray(parsed.board?.tasks)
            ? [...parsed.board.tasks]
            : [],
          library: Array.isArray(parsed.board?.library)
            ? [...parsed.board.library]
            : [],
          miniapps: Array.isArray(parsed.board?.miniapps)
            ? [...parsed.board.miniapps]
            : [],
        },
        details: loadedDetails,
        miniAppSegmentSeq:
          parsed.miniAppSegmentSeq &&
          typeof parsed.miniAppSegmentSeq === 'object' &&
          !Array.isArray(parsed.miniAppSegmentSeq)
            ? Object.fromEntries(
                Object.entries(parsed.miniAppSegmentSeq).filter(
                  ([k]) => !FORBIDDEN_APP_KEYS.has(k),
                ),
              )
            : {},
        miniAppDrafts:
          parsed.miniAppDrafts &&
          typeof parsed.miniAppDrafts === 'object' &&
          !Array.isArray(parsed.miniAppDrafts)
            ? Object.fromEntries(
                Object.entries(parsed.miniAppDrafts).filter(
                  ([k, value]) =>
                    !FORBIDDEN_APP_KEYS.has(k) &&
                    typeof value === 'string' &&
                    value.length > 0,
                ),
              )
            : {},
        miniAppSessionTimestamps:
          parsed.miniAppSessionTimestamps &&
          typeof parsed.miniAppSessionTimestamps === 'object' &&
          !Array.isArray(parsed.miniAppSessionTimestamps)
            ? Object.fromEntries(
                Object.entries(parsed.miniAppSessionTimestamps).filter(
                  ([k]) => !FORBIDDEN_APP_KEYS.has(k),
                ),
              )
            : {},
        queues: loadedQueues,
        requestDedupe: loadedRequestDedupe,
        cards: Array.isArray(parsed.cards) ? [...parsed.cards] : [],
        notices: Array.isArray(parsed.notices) ? [...parsed.notices] : [],
        sessionMessages:
          parsed.sessionMessages &&
          typeof parsed.sessionMessages === 'object' &&
          !Array.isArray(parsed.sessionMessages)
            ? { ...parsed.sessionMessages }
            : {},
        bunnyProjectedRuntimeMessageIds: Array.isArray(
          parsed.bunnyProjectedRuntimeMessageIds,
        )
          ? parsed.bunnyProjectedRuntimeMessageIds
              .filter(
                (id): id is string =>
                  typeof id === 'string' && id.trim().length > 0,
              )
              .slice(-MAX_PROJECTED_BUNNY_RUNTIME_IDS)
          : [],
        bunnyProjectedRuntimeTurnIds: Array.isArray(
          parsed.bunnyProjectedRuntimeTurnIds,
        )
          ? parsed.bunnyProjectedRuntimeTurnIds
              .filter(
                (id): id is string =>
                  typeof id === 'string' && id.trim().length > 0,
              )
              .slice(-MAX_PROJECTED_BUNNY_RUNTIME_IDS)
          : [],
        deletedHistoryEntryIds: Array.isArray(parsed.deletedHistoryEntryIds)
          ? parsed.deletedHistoryEntryIds.filter(
              (id): id is string =>
                typeof id === 'string' && id.trim().length > 0,
            )
          : [],
        pendingHistoryEntries: Array.isArray(parsed.pendingHistoryEntries)
          ? parsed.pendingHistoryEntries
              .map((raw) => sanitizeHistoryEntry(raw))
              .filter((entry): entry is HistoryEntry => Boolean(entry))
              .slice(-MAX_NON_RECONSTRUCTABLE_PENDING_HISTORY_ENTRIES)
          : [],
        unadmittedStartupSteerMessageIds: Array.isArray(
          parsed.unadmittedStartupSteerMessageIds,
        )
          ? parsed.unadmittedStartupSteerMessageIds.filter(
              (id): id is string =>
                typeof id === 'string' && id.trim().length > 0,
            )
          : [],
        ...(parsed.bunnySegmentProjectId === null
          ? { bunnySegmentProjectId: null }
          : typeof parsed.bunnySegmentProjectId === 'string' &&
              parsed.bunnySegmentProjectId.trim().length > 0
            ? { bunnySegmentProjectId: parsed.bunnySegmentProjectId.trim() }
            : {}),
        miniAppSegmentProjectIds:
          parsed.miniAppSegmentProjectIds &&
          typeof parsed.miniAppSegmentProjectIds === 'object' &&
          !Array.isArray(parsed.miniAppSegmentProjectIds)
            ? Object.fromEntries(
                Object.entries(parsed.miniAppSegmentProjectIds)
                  .filter(
                    ([k, v]) =>
                      !FORBIDDEN_APP_KEYS.has(k) &&
                      (v === null ||
                        (typeof v === 'string' && v.trim().length > 0)),
                  )
                  .map(([k, v]) => [
                    k,
                    v === null ? null : (v as string).trim(),
                  ]),
              )
            : {},
        knownBunnyRootSessionIds: Array.isArray(parsed.knownBunnyRootSessionIds)
          ? [
              ...new Set(
                parsed.knownBunnyRootSessionIds
                  .filter(
                    (id): id is string =>
                      typeof id === 'string' && id.trim().length > 0,
                  )
                  .map((id) => id.trim()),
              ),
            ].slice(-MAX_KNOWN_BUNNY_ROOT_IDS)
          : [],
      };
    } catch {
      return createInitialPersistedState();
    }
  }

  private persistState(): void {
    this.statePersistPending = true;
    writeJsonAtomic(this.statePath, this.state);
    this.statePersistPending = false;
  }

  private hasInstalledLocalMiniApps(): boolean {
    return readLocalMiniAppManifestMetadata(this.dataDir).size > 0;
  }

  private hasAnyRunnableLiveModelSource(): boolean {
    return this.cliAccount.hasRunnableRuntimeSource();
  }

  private isModelRefDirectlyRunnable(ref: ModelRef): boolean {
    const providerId = ref.providerId.trim();
    const modelId = ref.modelId.trim();
    if (!providerId || !modelId) return false;
    const cliCatalog = this.cliAccount.getRunnableCliModelCatalog();
    if (providerId === 'minimax' || providerId === 'minimax_api') {
      return (
        cliCatalog.minimaxReady && cliCatalog.minimaxModels.includes(modelId)
      );
    }
    return cliCatalog.providers.some(
      (p) => p.id === providerId && p.models.includes(modelId),
    );
  }

  /**
   * Single-source runnable model resolution backed exclusively by `CliAccountService`
   * (MiniMax OAuth / MiniMax API key / BYOK env / enabled 4-protocol custom providers / Codex OAuth).
   * Keeps `preferred` when directly runnable; otherwise falls back cleanly to `cliCatalog.defaultModel`.
   */
  private resolveEffectiveRunnableModelRef(preferred: ModelRef): ModelRef {
    const providerId = preferred.providerId.trim();
    const modelId = preferred.modelId.trim();
    const cliCatalog = this.cliAccount.getRunnableCliModelCatalog();

    if (providerId && modelId) {
      if (
        (providerId === 'minimax' || providerId === 'minimax_api') &&
        cliCatalog.minimaxReady &&
        cliCatalog.minimaxModels.includes(modelId)
      ) {
        return { providerId: 'minimax', modelId };
      }
      const cliMatch = cliCatalog.providers.find(
        (p) => p.id === providerId && p.models.includes(modelId),
      );
      if (cliMatch) {
        return { providerId, modelId };
      }
    }

    if (cliCatalog.defaultModel) {
      return cliCatalog.defaultModel;
    }
    return preferred;
  }

  private shouldRunLiveRuntime(): boolean {
    if (this.closed || this.runtimeMode === 'offline') return false;
    const hasLiveProvider = this.hasAnyRunnableLiveModelSource();
    const forceRuntime =
      this.runtimeMode === 'live' ||
      process.env.TINY_BUNNY_ENABLE_RUNTIME === '1';
    const hasMiniApps = this.hasInstalledLocalMiniApps();
    return hasLiveProvider || forceRuntime || hasMiniApps;
  }

  private applyRuntimeProviderConfig(
    config: TinyBunnyRuntimeConfig,
  ): TinyBunnyRuntimeConfig {
    const envProjected = this.cliAccount.applyRuntimeEnvCredentials(config);
    const roles = this.settings.getSettings().models.roles;
    const effectiveBunny = this.resolveEffectiveRunnableModelRef(roles.bunny);
    const fallbackDefaultModel =
      this.isModelRefDirectlyRunnable(effectiveBunny) &&
      effectiveBunny.providerId &&
      effectiveBunny.modelId
        ? `${effectiveBunny.providerId}/${effectiveBunny.modelId}`
        : undefined;
    // Preserve any defaultModel persisted in config.yaml via `cliAccount.selectModel`.
    const defaultModel =
      envProjected.defaultModel?.trim() || fallbackDefaultModel;
    // Preserve explicit `permissionMode: acceptEdits` written to config.yaml (which @mavis/config's
    // legacy parser otherwise falls back to 'auto'), so runtime permission evaluation and
    // `syncAcceptEditsSeed()` observe the real persisted mode with zero upstream patches.
    const explicitYamlMode =
      this.cliSecurity.readExplicitConfigYamlPermissionMode();
    const permissionMode =
      explicitYamlMode === 'acceptEdits'
        ? 'acceptEdits'
        : envProjected.permissionMode;
    const explicitPtc = this.cliChat.getPersistedPtcEnabled();
    const explicitPromptSuggestion =
      this.cliChat.getPersistedPromptSuggestionEnabled();

    return {
      ...envProjected,
      ...(permissionMode ? { permissionMode } : {}),
      ...(explicitPtc !== undefined
        ? {
            beta: {
              ...((envProjected.beta ??
                getDefaultLocalRuntimeConfig().beta ??
                {}) as NonNullable<TinyBunnyRuntimeConfig['beta']>),
              ptc: explicitPtc,
            },
          }
        : {}),
      ...(explicitPromptSuggestion !== undefined
        ? {
            promptSuggestion: {
              ...((
                envProjected as { promptSuggestion?: Record<string, unknown> }
              ).promptSuggestion ?? {}),
              enabled: explicitPromptSuggestion,
            },
          }
        : {}),
      ...(defaultModel ? { defaultModel } : {}),
    };
  }

  /**
   * Initializes live runtime host if requested (`live` mode, `auto` mode with any configured
   * live provider or persisted MiniMax OAuth session, or `auto` mode when local MiniApps are
   * already staged under `<dataDir>/plugins`). In offline mode, starts immediately.
   */
  async init(): Promise<void> {
    if (this.closed) return;
    await this.workers.processManager
      .recoverOrphanedRuns()
      .catch(() => undefined);
    if (this.runtimeMode === 'offline') return;
    await this.cliAccount.ensureRestoredAuthState();
    if (!this.shouldRunLiveRuntime()) return;
    await this.ensureLiveRuntime();
  }

  private buildFourTierModelConfig(): FourTierModelConfig {
    if (!this.hasAnyRunnableLiveModelSource()) {
      return {};
    }
    const roles = this.settings.getSettings().models.roles;
    const bunny = this.formatRuntimeRoleModelSpec(
      this.resolveEffectiveRunnableModelRef(roles.bunny),
    );
    const planner = this.formatRuntimeRoleModelSpec(
      this.resolveEffectiveRunnableModelRef(roles.planner),
    );
    const worker = this.formatRuntimeRoleModelSpec(
      this.resolveEffectiveRunnableModelRef(roles.worker),
    );
    const detailOverride = !roles.detail.inheritWorker
      ? this.formatRuntimeRoleModelSpec(
          this.resolveEffectiveRunnableModelRef(roles.detail.model),
        )
      : undefined;

    const appDetailOverrides: Record<string, AgentModelSpec> = {};
    if (detailOverride) {
      for (const appId of Object.keys(this.state.details)) {
        appDetailOverrides[appId] = detailOverride;
      }
      for (const app of this.state.board.miniapps) {
        appDetailOverrides[app.id] = detailOverride;
      }
      for (const appId of readLocalMiniAppManifestMetadata(
        this.dataDir,
      ).keys()) {
        appDetailOverrides[appId] = detailOverride;
      }
    }

    return {
      ...(bunny ? { bunny } : {}),
      ...(planner ? { planner } : {}),
      ...(worker ? { worker, workerFull: worker } : {}),
      ...(Object.keys(appDetailOverrides).length > 0
        ? { appDetailOverrides }
        : {}),
    };
  }

  private async ensureLiveRuntime(): Promise<TinyBunnyRuntimeHost | undefined> {
    if (this.closed || this.runtimeMode === 'offline') return undefined;
    if (this.runtimeHost) return this.runtimeHost;
    if (this.runtimeInitPromise) return this.runtimeInitPromise;

    this.runtimeInitPromise = (async () => {
      try {
        await this.cliAccount.ensureRestoredAuthState();
        // Inspect the raw persisted `<dataDir>/config.yaml` file directly BEFORE configTransform
        // synthesizes fallback values (and independent of @mavis/config defaults or process.argv).
        const explicitConfigFlags = readExplicitConfigYamlFlags(this.dataDir);
        const rawHadExplicitDefaultModel = explicitConfigFlags.hasDefaultModel;

        const { createTinyBunnyRuntimeHost } = await import(
          '../runtime-host.js'
        );
        const host = await createTinyBunnyRuntimeHost({
          dataDir: this.dataDir,
          profile: 'desktop',
          enableLiveMcp: this.enableLiveMcp,
          enableCapabilityTiers: true,
          defaultTaskAgent: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
          enablePtc: true,
          models: this.buildFourTierModelConfig(),
          capabilityCatalogOptions: {
            workerProfilesSummary: this.workers.renderAgentsMdSummary(),
          },
          miniAppSurface: this.miniAppPresenter,
          authContextGetter: () => this.cliAccount.getRuntimeAuthContext(),
          authContextInvalidator: (rejectedToken, loginEpoch) =>
            this.cliAccount.invalidateRuntimeAuthContext(
              rejectedToken,
              loginEpoch,
            ),
          hostToolContributor: this.createComposedHostToolContributor(),
          configTransform: (config) => this.applyRuntimeProviderConfig(config),
          ...(this.defaultWorkspaceDir
            ? { defaultWorkspaceDir: this.defaultWorkspaceDir }
            : {}),
        });
        if (this.closed) {
          await host.close().catch(() => undefined);
          return undefined;
        }
        const root = await host.cliService.getBunnyRoot();
        if (this.closed) {
          await host.close().catch(() => undefined);
          return undefined;
        }
        this.runtimeHost = host;
        this.bunnyMainSessionId = root.mainSessionId;
        this.bunnyAgentName = root.agentName;
        this.recordKnownBunnyRootSessionId(root.mainSessionId);

        // Only push Bunny role model when raw config.yaml has no explicit defaultModel yet
        // and the resolved model is genuinely runnable.
        if (!rawHadExplicitDefaultModel) {
          const persistedBunnyModel = this.resolveEffectiveRunnableModelRef(
            this.settings.getSettings().models.roles.bunny,
          );
          if (this.isModelRefDirectlyRunnable(persistedBunnyModel)) {
            await host.cliService
              .selectModel({
                providerId: persistedBunnyModel.providerId,
                modelId: persistedBunnyModel.modelId,
                sessionId: root.mainSessionId,
              })
              .catch(() => undefined);
          }
        }

        this.startRuntimeEventPump(host);
        await this.cliSecurity.syncPersistedModeToLiveHost(host);
        await this.cliSecurity.syncPersistedSandboxToLiveHost(host);
        await this.cliChat.syncPersistedFlagsToLiveHost(host);
        await this.syncFromLiveRuntime(host);
        await this.cliExtensions
          .refreshPluginConnectionsProjection()
          .catch(() => undefined);
        return host;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(
          `[tiny-bunny-core] Live runtime unavailable, staying in offline mode: ${message}`,
        );
        return undefined;
      } finally {
        this.runtimeInitPromise = undefined;
      }
    })();

    return this.runtimeInitPromise;
  }

  private startRuntimeEventPump(host: TinyBunnyRuntimeHost): void {
    this.runtimeEventAbort?.abort();
    const abort = new AbortController();
    this.runtimeEventAbort = abort;

    this.runtimeEventPump = (async () => {
      try {
        for await (const event of host.cliService.watchEvents(abort.signal)) {
          if (abort.signal.aborted) break;
          await this.handleRuntimeGlobalEvent(event).catch(() => undefined);
        }
      } catch {
        // Expected on abort during shutdown.
      }
    })();
  }

  private resolveRuntimeSource(sessionId: string): Source {
    if (
      !sessionId ||
      (this.bunnyMainSessionId && sessionId === this.bunnyMainSessionId)
    ) {
      return { kind: 'bunny' };
    }
    for (const [appId, binding] of this.miniAppRuntimeSessions.entries()) {
      if (binding.runtimeSessionId === sessionId) {
        return { kind: 'miniapp', appId };
      }
    }
    const retired = this.retiredMiniAppRuntimeSessions.get(sessionId);
    if (retired) {
      return { kind: 'miniapp', appId: retired.appId };
    }
    const parentTaskId = this.childToTaskId.get(sessionId);
    return { kind: 'worker', taskId: parentTaskId ?? sessionId };
  }

  private createComposedHostToolContributor(): NonNullable<
    CreateLocalRuntimeHostOptions['hostToolContributor']
  > {
    const swarmContributor = this.swarm.createHostToolContributor();
    const customContributor = this.hostToolContributor;
    return async (context) => {
      const swarmTools = await swarmContributor(context);
      const customTools = customContributor
        ? await customContributor(context)
        : [];
      return [...swarmTools, ...customTools];
    };
  }

  private handleSwarmCompletionReflow(
    payload: SwarmCompletionReflowPayload,
  ): void {
    if (this.closed) return;
    const now = new Date().toISOString();
    const segmentId = this.state.bunny.segmentId;
    const message: ChatMessage = {
      id: `msg-swarm-${payload.swarmId}`,
      at: now,
      kind: 'assistant',
      phase: 'final',
      text: payload.formattedMessage,
      artifacts: [],
    };
    this.appendConversationMessage({ kind: 'bunny' }, message, {
      persist: false,
      emit: false,
    });
    const reportEntries = extractPureHistoryEntries(
      { kind: 'bunny' },
      segmentId,
      [message],
      this.buildHistoryMetadata(
        { kind: 'bunny' },
        {
          taskIdsByMessageId: { [message.id]: payload.swarmId },
          entryKindsByMessageId: { [message.id]: 'report' },
          persistProjectPin: false,
        },
      ),
    );
    this.stagePendingHistoryEntries(reportEntries, { persist: false });
    this.persistState();
    this.events.emit({
      type: 'message.upsert',
      source: { kind: 'bunny' },
      segmentId,
      message,
    });
    this.scheduleHistoryArchiveTask(() =>
      this.archiveHistoryEntriesResilient(reportEntries),
    );
    const label = payload.mode === 'direct-worker' ? 'Worker' : 'Swarm';
    this.publishNotice({
      id: `notice-swarm-${payload.swarmId}`,
      at: now,
      text: `${label} "${payload.title}" ${payload.status === 'completed' ? '已完成' : '执行失败'}`,
      target: {
        kind: payload.status === 'completed' ? 'completed' : 'failed',
        taskId: payload.swarmId,
      },
    });
  }

  private getPendingCardIdsForConversation(source: Conversation): Set<string> {
    const ids = new Set<string>();
    for (const c of this.state.cards) {
      if (c.state !== 'pending') continue;
      // E1 isolation: Swarm decision cards live in SwarmDecisionInbox and MUST NEVER block Bunny/MiniApp queues.
      if (c.swarmMeta) continue;
      if (source.kind === 'bunny') {
        if (c.source.kind === 'bunny' || c.source.kind === 'worker') {
          ids.add(c.id);
        }
      } else if (
        c.source.kind === 'miniapp' &&
        c.source.appId === source.appId
      ) {
        ids.add(c.id);
      }
    }
    return ids;
  }

  /** Pending cards directly owned by this conversation (excludes unrelated background worker cards). */
  private getDirectPendingCardIdsForConversation(
    source: Conversation,
  ): Set<string> {
    const ids = new Set<string>();
    for (const c of this.state.cards) {
      if (c.state !== 'pending') continue;
      if (c.swarmMeta) continue;
      if (source.kind === 'bunny') {
        if (c.source.kind === 'bunny') {
          ids.add(c.id);
        }
      } else if (
        c.source.kind === 'miniapp' &&
        c.source.appId === source.appId
      ) {
        ids.add(c.id);
      }
    }
    return ids;
  }

  private hasPendingCardsForConversation(source: Conversation): boolean {
    return this.getPendingCardIdsForConversation(source).size > 0;
  }

  private refreshStatusAfterCardChange(affectedSource?: Source): void {
    const target: Conversation =
      affectedSource?.kind === 'miniapp' ? affectedSource : { kind: 'bunny' };
    const turnKey =
      target.kind === 'bunny'
        ? BUNNY_CONVERSATION_ID
        : `miniapp:${target.appId}`;
    const conversationId = toPublicConversationId(target);

    if (this.hasPendingCardsForConversation(target)) {
      this.setConversationStatus(target, WAITING_STATUS);
      return;
    }
    if (this.isConversationBusy(turnKey)) {
      this.setConversationStatus(target, WORKING_STATUS);
      return;
    }
    const hasOpenTasks =
      target.kind === 'bunny' &&
      this.state.board.tasks.some(
        (t) =>
          t.state === 'running' ||
          t.state === 'queued' ||
          t.state === 'waiting',
      );
    this.setConversationStatus(
      target,
      hasOpenTasks ? BACKGROUND_STATUS : IDLE_STATUS,
    );

    if (this.pausedQueueConversations.delete(conversationId)) {
      const drainPromise = this.drainNextQueuedMessage(
        conversationId,
        target,
        turnKey,
      ).finally(() => {
        this.pendingDrainPromises.delete(drainPromise);
      });
      this.pendingDrainPromises.add(drainPromise);
    }
  }

  /**
   * Projects upstream runtime GlobalEvent records (assignments, permissions, questionnaires)
   * into Core ShellState cards, notices, tasks, and SSE events.
   */
  async handleRuntimeGlobalEvent(event: {
    readonly type: string;
    readonly payload?: unknown;
  }): Promise<void> {
    if (
      event.type === 'plugin.updated' ||
      event.type === 'plugins.updated' ||
      event.type.startsWith('miniapp.')
    ) {
      if (this.runtimeHost) {
        await this.syncMiniAppsFromLiveRuntime(this.runtimeHost).catch(
          () => undefined,
        );
      }
      return;
    }

    if (
      event.type === 'assignment.updated' ||
      event.type === 'workline.updated' ||
      event.type === 'artifact.updated'
    ) {
      if (this.runtimeHost) {
        await this.syncTasksFromLiveRuntime(this.runtimeHost).catch(
          () => undefined,
        );
      }
      return;
    }

    if (event.type === 'session.start') {
      const payload =
        event.payload &&
        typeof event.payload === 'object' &&
        !Array.isArray(event.payload)
          ? (event.payload as Record<string, unknown>)
          : undefined;
      const sessionId =
        typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : '';
      const turnId =
        typeof payload?.turnId === 'string' ? payload.turnId.trim() : '';
      const runSource =
        typeof payload?.source === 'string' ? payload.source.trim() : undefined;
      const queueItemIds = Array.isArray(payload?.queueItemIds)
        ? payload.queueItemIds.filter(
            (id): id is string =>
              typeof id === 'string' && id.trim().length > 0,
          )
        : undefined;
      if (sessionId && turnId) {
        const resolved = this.resolveConversationByRuntimeSessionId(sessionId);
        if (resolved && runSource !== 'thread-goal') {
          this.deferredExternalWakeRestoreByTurnKey.delete(resolved.turnKey);
          this.activeRuntimeTurnBySession.set(sessionId, {
            turnId,
            ...(runSource ? { source: runSource } : {}),
            ...(queueItemIds && queueItemIds.length > 0
              ? { queueItemIds }
              : {}),
          });
          if (
            this.usesNativeRuntimeQueue() &&
            this.runtimeHost &&
            runSource === 'queued-drain' &&
            !this.activeOwnedLiveTurnIds.has(turnId)
          ) {
            this.externalWakeTurnStatusBySession.delete(sessionId);
            this.launchNativeRuntimeTurnObserver({
              host: this.runtimeHost,
              conversationId: resolved.conversationId,
              source: resolved.source,
              turnKey: resolved.turnKey,
              sessionId,
              turnId,
              ...(queueItemIds && queueItemIds.length > 0
                ? { queueItemIds }
                : {}),
              deliveryMode: 'queued-drain',
            });
          } else if (
            !this.activeOwnedLiveTurnIds.has(turnId) &&
            !this.observedRuntimeTurnIds.has(turnId)
          ) {
            // Upstream-initiated wake turn (e.g. background `<task-report>`, communication,
            // verdict, or background-task-delivery): transition status to `waiting` (when cards
            // are pending) or `working` immediately so snapshot/SSE consumers see `busy === true`
            // and route concurrent input through `enqueue`/`steer` instead of `send` (409).
            const segmentId = this.currentSegmentId(resolved.source);
            const existingWake =
              this.externalWakeTurnStatusBySession.get(sessionId);
            const currentStatus = this.getConversationStatus(resolved.source);
            const priorStatus =
              existingWake && existingWake.segmentId === segmentId
                ? existingWake.priorStatus
                : { ...currentStatus };
            this.externalWakeTurnStatusBySession.set(sessionId, {
              turnId,
              segmentId,
              priorStatus,
            });
            const targetBusyStatus = this.hasPendingCardsForConversation(
              resolved.source,
            )
              ? WAITING_STATUS
              : WORKING_STATUS;
            if (currentStatus.state !== targetBusyStatus.state) {
              this.setConversationStatus(resolved.source, targetBusyStatus, {
                persist: false,
              });
            }
          } else {
            this.externalWakeTurnStatusBySession.delete(sessionId);
          }
        }
      }
      return;
    }

    if (
      event.type === 'session.finish' ||
      event.type === 'session.error' ||
      event.type === 'session.abort'
    ) {
      const payload =
        event.payload &&
        typeof event.payload === 'object' &&
        !Array.isArray(event.payload)
          ? (event.payload as Record<string, unknown>)
          : undefined;
      const sessionId =
        typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : '';
      const turnId =
        typeof payload?.turnId === 'string' && payload.turnId.trim()
          ? payload.turnId.trim()
          : undefined;
      let resolved: ReturnType<
        TinyBunnyCoreEngine['resolveConversationByRuntimeSessionId']
      >;
      let matchedExternalWake:
        | {
            readonly turnId: string;
            readonly segmentId: string;
            priorStatus: AgentStatus;
          }
        | undefined;
      if (sessionId) {
        const tracked = this.activeRuntimeTurnBySession.get(sessionId);
        const trackedWake = this.externalWakeTurnStatusBySession.get(sessionId);
        let allowTurnlessClear = true;
        if (!turnId && (tracked || trackedWake) && this.runtimeHost) {
          const liveActive = await this.runtimeHost.cliService
            .getActiveTurn(sessionId)
            .catch(() => undefined);
          if (
            liveActive?.turnId &&
            (liveActive.turnId === tracked?.turnId ||
              liveActive.turnId === trackedWake?.turnId)
          ) {
            allowTurnlessClear = false;
          }
        }
        const currentTracked = this.activeRuntimeTurnBySession.get(sessionId);
        if (
          currentTracked &&
          (turnId
            ? currentTracked.turnId === turnId
            : allowTurnlessClear && currentTracked === tracked)
        ) {
          this.activeRuntimeTurnBySession.delete(sessionId);
        }
        const currentWake = this.externalWakeTurnStatusBySession.get(sessionId);
        if (
          currentWake &&
          (turnId
            ? currentWake.turnId === turnId
            : allowTurnlessClear && currentWake === trackedWake)
        ) {
          // Keep `matchedExternalWake` in `externalWakeTurnStatusBySession` across async syncs
          // below so `close()` can still restore `priorStatus` if shutdown races mid-await;
          // delete strictly by identity after settlement when `!this.closed`.
          matchedExternalWake = currentWake;
        }
        resolved = this.resolveConversationByRuntimeSessionId(sessionId);
        if (resolved && this.usesNativeRuntimeQueue() && this.runtimeHost) {
          if (
            this.nativeQueue.listPendingInvalidCancellations(sessionId).length >
            0
          ) {
            void this.cancelNativeQueuedItemsForInvalidFolders(
              this.runtimeHost,
            ).catch(() => undefined);
          }
          void this.refreshNativeQueueProjection(
            resolved.conversationId,
            this.runtimeHost,
            sessionId,
          ).catch(() => undefined);
        }
      }
      const clearMatchedExternalWakeIfUnchanged = (): void => {
        if (
          !this.closed &&
          sessionId &&
          matchedExternalWake &&
          this.externalWakeTurnStatusBySession.get(sessionId) ===
            matchedExternalWake
        ) {
          this.externalWakeTurnStatusBySession.delete(sessionId);
        }
      };
      if (event.type === 'session.finish') {
        if (
          this.runtimeHost &&
          sessionId &&
          sessionId !== this.bunnyMainSessionId &&
          this.isKnownBackgroundTaskSession(sessionId)
        ) {
          // Refresh task & artifact projection when a background task or child session finishes,
          // strictly without projecting worker messages into Bunny's main conversation stream.
          await this.syncTasksFromLiveRuntime(this.runtimeHost).catch(
            () => undefined,
          );
          clearMatchedExternalWakeIfUnchanged();
          return;
        }
        // Strict isolation: only project background replies from Bunny's own main session,
        // never from MiniApp hidden sessions or worker task sessions.
        if (
          this.runtimeHost &&
          this.bunnyMainSessionId &&
          sessionId === this.bunnyMainSessionId
        ) {
          const silent = payload?.silent === true;
          if (!turnId || !this.activeBunnyUserTurnIds.has(turnId)) {
            await this.syncTasksFromLiveRuntime(this.runtimeHost).catch(
              () => undefined,
            );
            const projected =
              await this.syncBunnyBackgroundRepliesFromLiveRuntime(
                this.runtimeHost,
                {
                  ...(turnId ? { finishedTurnId: turnId } : {}),
                  silent,
                },
              ).catch(() => 0);
            // Refresh Bunny status when a new visible report was projected; otherwise if this
            // turn was an upstream-initiated external wake turn, restore its pre-wake status
            // (so silent/duplicate finishes never stay stuck in `working` and never clobber
            // `failed` / `stopped`).
            if (
              projected > 0 &&
              !this.closed &&
              !this.isConversationBusy(BUNNY_CONVERSATION_ID)
            ) {
              clearMatchedExternalWakeIfUnchanged();
              this.refreshStatusAfterCardChange({ kind: 'bunny' });
              return;
            }
          }
        }
      } else if (
        matchedExternalWake &&
        this.runtimeHost &&
        this.bunnyMainSessionId &&
        sessionId === this.bunnyMainSessionId
      ) {
        await this.syncTasksFromLiveRuntime(this.runtimeHost).catch(
          () => undefined,
        );
      }
      clearMatchedExternalWakeIfUnchanged();
      this.restoreStatusAfterExternalWakeExit(resolved, matchedExternalWake);
      return;
    }

    if (event.type === 'session.queue.updated') {
      if (!this.usesNativeRuntimeQueue() || !this.runtimeHost) return;
      const payload =
        event.payload &&
        typeof event.payload === 'object' &&
        !Array.isArray(event.payload)
          ? (event.payload as Record<string, unknown>)
          : undefined;
      const sessionId =
        typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : '';
      if (!sessionId) return;
      const resolved = this.resolveConversationByRuntimeSessionId(sessionId);
      if (!resolved) return;
      const itemId =
        typeof payload?.itemId === 'string' ? payload.itemId.trim() : '';
      const reason =
        typeof payload?.reason === 'string'
          ? payload.reason.trim().toLowerCase()
          : typeof payload?.status === 'string'
            ? payload.status.trim().toLowerCase()
            : '';
      if (
        itemId &&
        !this.observedQueueItemIds.has(itemId) &&
        (reason === 'cancelled' ||
          reason === 'expired' ||
          reason === 'rejected')
      ) {
        try {
          this.nativeQueue.deleteItemMeta(itemId);
          this.nativeQueue.clearPendingInvalidCancellation(itemId);
        } catch {
          // Best-effort cleanup on terminal event.
        }
      }
      if (
        this.nativeQueue.listPendingInvalidCancellations(sessionId).length > 0
      ) {
        await this.cancelNativeQueuedItemsForInvalidFolders(
          this.runtimeHost,
        ).catch(() => undefined);
      }
      await this.refreshNativeQueueProjection(
        resolved.conversationId,
        this.runtimeHost,
        sessionId,
      ).catch(() => undefined);
      return;
    }

    const payload =
      event.payload &&
      typeof event.payload === 'object' &&
      !Array.isArray(event.payload)
        ? (event.payload as Record<string, unknown>)
        : undefined;
    if (!payload) return;

    if (event.type === 'permission.ask') {
      const requestId =
        typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
      if (!requestId) return;
      const sessionId =
        typeof payload.sessionId === 'string' ? payload.sessionId : '';
      if (sessionId && this.retiredMiniAppRuntimeSessions.has(sessionId)) {
        // Drop late permission prompt from a retired MiniApp hidden session so it never becomes a worker card.
        return;
      }
      const agentName =
        typeof payload.agentName === 'string' && payload.agentName.trim()
          ? payload.agentName.trim()
          : this.bunnyAgentName || 'bunny';
      const toolName =
        typeof payload.toolName === 'string' && payload.toolName
          ? payload.toolName
          : '执行操作';
      const ruleContents = Array.isArray(payload.ruleContents)
        ? payload.ruleContents.map((item) => String(item)).filter(Boolean)
        : [];
      const target =
        (typeof payload.toolDescription === 'string' &&
          payload.toolDescription.trim()) ||
        ruleContents[0] ||
        toolName;
      const reason =
        typeof payload.reason === 'string' && payload.reason.trim()
          ? payload.reason.trim()
          : undefined;

      // Intercept permission requests belonging to an active Unified Worker session and route
      // EXCLUSIVELY through the worker's scoped permission gate asynchronously so a pending
      // worker human approval NEVER blocks Core's serial global event pump for other sessions.
      const normalizedSessionId = sessionId.trim();
      const workerPermissionEntry = normalizedSessionId
        ? this.workerSessionPermissionHandlers.get(normalizedSessionId)
        : undefined;
      if (workerPermissionEntry) {
        if (this.pendingWorkerPermissionTasks.has(requestId)) {
          return;
        }
        const permRequest: WorkerPermissionRequest = {
          requestId,
          toolName,
          target,
          action: toolName,
          ...(reason ? { reason } : {}),
          ...(ruleContents.length > 1 ? { items: ruleContents } : {}),
        };
        const dispatchTask = (async () => {
          let decision: PermissionReply = 'deny';
          try {
            const reply = await workerPermissionEntry.handler(permRequest);
            decision = reply === 'allow-once' ? 'allow-once' : 'deny';
          } catch {
            decision = 'deny';
          }
          // Re-check that this handler is still the active owner before sending allow-once.
          const currentOwner =
            this.workerSessionPermissionHandlers.get(normalizedSessionId);
          if (
            decision === 'allow-once' &&
            currentOwner?.token !== workerPermissionEntry.token
          ) {
            decision = 'deny';
          }
          const bridge = this.getActiveReplyBridge();
          if (bridge) {
            try {
              await bridge.replyPermission({
                name: agentName,
                requestId,
                reply:
                  decision === 'allow-once'
                    ? RuntimePermissionReply.AllowOnce
                    : RuntimePermissionReply.Deny,
              });
            } catch {
              // Ignore synchronous or asynchronous reply bridge failures; never crash the event pump.
            }
          }
        })()
          .catch(() => undefined)
          .finally(() => {
            if (
              this.pendingWorkerPermissionTasks.get(requestId) === dispatchTask
            ) {
              this.pendingWorkerPermissionTasks.delete(requestId);
            }
          });
        this.pendingWorkerPermissionTasks.set(requestId, dispatchTask);
        return;
      }

      const createdAtMs =
        typeof payload.createdAt === 'number' ? payload.createdAt : Date.now();
      const source = this.resolveRuntimeSource(sessionId);

      const card: PermissionCard = {
        id: requestId,
        at: new Date(createdAtMs).toISOString(),
        kind: 'permission',
        source,
        requester: agentName === this.bunnyAgentName ? 'Bunny' : agentName,
        target,
        action: toolName,
        ...(reason ? { reason } : {}),
        ...(ruleContents.length > 1 ? { items: ruleContents } : {}),
        state: 'pending',
      };
      const allowAlwaysSupported = payload.allowAlwaysSupported === true;
      this.runtimeCardMeta.set(requestId, {
        kind: 'permission',
        agentName,
        sessionId,
        allowAlwaysSupported,
      });
      this.publishCard(card);
      this.publishNotice({
        id: `notice-perm-${requestId}`,
        at: card.at,
        text: `${card.requester} 请求确认：${card.target}`,
        target: { kind: 'request', requestId },
      });
      return;
    }

    if (event.type === 'permission.resolved') {
      const requestId =
        typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
      if (!requestId) return;
      const idx = this.state.cards.findIndex(
        (c) => c.id === requestId && c.kind === 'permission',
      );
      let affectedSource: Source | undefined;
      if (idx >= 0 && this.state.cards[idx].state === 'pending') {
        const card = this.state.cards[idx];
        if (card.kind === 'permission') {
          affectedSource = card.source;
          const decision =
            typeof payload.decision === 'string' ? payload.decision : 'deny';
          const resolved: PermissionCard = {
            ...card,
            state: 'answered',
            reply: decision === 'deny' ? 'deny' : 'allow-once',
          };
          this.state.cards[idx] = resolved;
          this.persistState();
          this.events.emit({ type: 'card.changed', card: resolved });
        }
      }
      this.runtimeCardMeta.delete(requestId);
      this.refreshStatusAfterCardChange(affectedSource);
      return;
    }

    if (event.type === 'questionnaire.ask') {
      const requestId =
        typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
      const requestObj =
        payload.request &&
        typeof payload.request === 'object' &&
        !Array.isArray(payload.request)
          ? (payload.request as Record<string, unknown>)
          : undefined;
      if (!requestId || !requestObj) return;

      const sessionId =
        typeof payload.sessionId === 'string' ? payload.sessionId : '';
      if (sessionId && this.retiredMiniAppRuntimeSessions.has(sessionId)) {
        // Drop late questionnaire prompt from a retired MiniApp hidden session.
        return;
      }
      const requesterObj =
        requestObj.requester && typeof requestObj.requester === 'object'
          ? (requestObj.requester as Record<string, unknown>)
          : undefined;
      const agentName =
        (typeof payload.agentName === 'string' && payload.agentName.trim()) ||
        (typeof requesterObj?.agentName === 'string' &&
          requesterObj.agentName.trim()) ||
        this.bunnyAgentName ||
        'bunny';
      const rawSteps = Array.isArray(requestObj.steps) ? requestObj.steps : [];
      const questions: Question[] = [];
      for (const rawStep of rawSteps) {
        if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep))
          continue;
        const step = rawStep as Record<string, unknown>;
        const stepId = typeof step.id === 'string' ? step.id.trim() : '';
        const prompt =
          typeof step.question === 'string' ? step.question.trim() : '';
        if (!stepId || !prompt) continue;
        const required = step.required !== false;
        const rawOptions = Array.isArray(step.options) ? step.options : [];
        const options = rawOptions
          .filter((o): o is Record<string, unknown> =>
            Boolean(o && typeof o === 'object'),
          )
          .map((o) => ({
            id: typeof o.id === 'string' ? o.id : String(o.label ?? ''),
            label: typeof o.label === 'string' ? o.label : String(o.id ?? ''),
            ...(typeof o.description === 'string' && o.description.trim()
              ? { description: o.description.trim() }
              : {}),
          }))
          .filter((o) => o.id && o.label);

        if (options.length > 0) {
          const isMultiple =
            step.selectionMode === 'multiple' || step.selectionMode === 1;
          questions.push({
            id: stepId,
            kind: isMultiple ? 'multiple' : 'single',
            required,
            prompt,
            options,
          });
        } else {
          questions.push({
            id: stepId,
            kind: 'text',
            required,
            prompt,
            ...(typeof step.otherPlaceholder === 'string'
              ? { placeholder: step.otherPlaceholder }
              : {}),
          });
        }
      }

      if (questions.length === 0) return;

      const createdAtMs =
        typeof requestObj.createdAt === 'number'
          ? requestObj.createdAt
          : Date.now();
      const title =
        typeof requestObj.title === 'string' && requestObj.title.trim()
          ? requestObj.title.trim()
          : '需要你的确认';
      const source = this.resolveRuntimeSource(sessionId);

      const card: QuestionCard = {
        id: requestId,
        at: new Date(createdAtMs).toISOString(),
        kind: 'question',
        source,
        requester: agentName === this.bunnyAgentName ? 'Bunny' : agentName,
        target: title,
        action: questions[0]?.prompt || title,
        questions,
        state: 'pending',
      };
      this.runtimeCardMeta.set(requestId, {
        kind: 'question',
        agentName,
        sessionId,
      });
      this.publishCard(card);
      this.publishNotice({
        id: `notice-q-${requestId}`,
        at: card.at,
        text: `${card.requester} 有问题等你确认：${card.target}`,
        target: { kind: 'request', requestId },
      });
      return;
    }

    if (
      event.type === 'questionnaire.dismiss' ||
      event.type === 'questionnaire.superseded' ||
      event.type === 'questionnaire.state'
    ) {
      const requestId =
        typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
      if (!requestId) return;
      const stateObj =
        payload.state && typeof payload.state === 'object'
          ? (payload.state as Record<string, unknown>)
          : undefined;
      const statusStr =
        event.type === 'questionnaire.superseded'
          ? 'superseded'
          : typeof stateObj?.status === 'string'
            ? stateObj.status
            : typeof payload.status === 'string'
              ? payload.status
              : '';

      if (
        statusStr === 'dismissed' ||
        statusStr === 'expired' ||
        statusStr === 'superseded'
      ) {
        let affectedSource: Source | undefined;
        const idx = this.state.cards.findIndex(
          (c) => c.id === requestId && c.kind === 'question',
        );
        if (idx >= 0 && this.state.cards[idx].state === 'pending') {
          const card = this.state.cards[idx];
          if (card.kind === 'question') {
            affectedSource = card.source;
            const expired: QuestionCard = { ...card, state: 'expired' };
            this.state.cards[idx] = expired;
            this.persistState();
            this.events.emit({ type: 'card.changed', card: expired });
          }
        }
        this.runtimeCardMeta.delete(requestId);
        this.refreshStatusAfterCardChange(affectedSource);
      }
    }
  }

  private async syncFromLiveRuntime(host: TinyBunnyRuntimeHost): Promise<void> {
    await this.syncTasksFromLiveRuntime(host).catch(() => undefined);

    // Hydrate any already-pending runtime permissions and questionnaires.
    try {
      const pendingPerms = await host.cliService.listPendingPermissions({});
      for (const req of pendingPerms.requests ?? []) {
        await this.handleRuntimeGlobalEvent({
          type: 'permission.ask',
          payload: req,
        });
      }
    } catch {
      // Ignore permission hydration errors if runtime lacks permission service.
    }

    if (this.bunnyMainSessionId && this.bunnyAgentName) {
      try {
        const pendingQ = await host.cliService.getPendingQuestionnaire({
          sessionId: this.bunnyMainSessionId,
          name: this.bunnyAgentName,
        });
        if (pendingQ.request) {
          await this.handleRuntimeGlobalEvent({
            type: 'questionnaire.ask',
            payload: {
              requestId: pendingQ.request.id,
              sessionId: this.bunnyMainSessionId,
              agentName: this.bunnyAgentName,
              request: pendingQ.request,
            },
          });
        }
      } catch {
        // Ignore questionnaire hydration errors if runtime lacks questionnaire service.
      }
    }

    await this.syncMiniAppsFromLiveRuntime(host).catch(() => undefined);
    if (this.usesNativeRuntimeQueue()) {
      await this.reconcileNativeQueuesAndInFlightOperations(host).catch(
        () => undefined,
      );
    }
    const projected = await this.syncBunnyBackgroundRepliesFromLiveRuntime(
      host,
    ).catch(() => 0);
    // Reconcile stale transient `working` or orphaned `waiting` states left by an unclean
    // shutdown, while preserving persisted `failed` / `stopped` (including reconciled
    // unknown-execution failures) when no new reply was backfilled.
    if (!this.isConversationBusy(BUNNY_CONVERSATION_ID)) {
      const persistedState = this.state.bunny.status.state;
      const staleTransient =
        persistedState === 'working' ||
        (persistedState === 'waiting' &&
          !this.hasPendingCardsForConversation({ kind: 'bunny' }));
      if (projected > 0 || staleTransient) {
        this.refreshStatusAfterCardChange({ kind: 'bunny' });
      }
    }
  }

  private async syncMiniAppsFromLiveRuntime(
    host: TinyBunnyRuntimeHost,
  ): Promise<void> {
    const miniAppsApi = host.host.application?.miniApps;
    if (!miniAppsApi) return;

    const localMeta = readLocalMiniAppManifestMetadata(this.dataDir);
    const listed = await miniAppsApi.list();
    const seenIds = new Set<string>();
    let stateDirty = false;
    let loopError: unknown;
    let hasLoopError = false;
    let persistError: unknown;
    let hasPersistError = false;

    try {
      for (const item of listed.miniApps) {
        const id = item.pluginId?.trim();
        if (!id) continue;
        seenIds.add(id);

        const meta = localMeta.get(id);
        if (meta?.surfaceWindow) {
          this.miniAppSurfaceWindows.set(id, { ...meta.surfaceWindow });
        } else {
          this.miniAppSurfaceWindows.delete(id);
        }
        if (meta?.agentAccess && meta.agentAccess.length > 0) {
          this.miniAppAgentAccess.set(id, [...meta.agentAccess]);
        } else {
          this.miniAppAgentAccess.delete(id);
        }
        if (meta?.agentConcurrency !== undefined) {
          this.miniAppAgentConcurrency.set(id, meta.agentConcurrency);
        } else {
          this.miniAppAgentConcurrency.delete(id);
        }
        this.miniAppAgentGateway.syncGrant(id, meta);

        const existing = this.state.board.miniapps.find((a) => a.id === id);
        const prevState = existing?.state;
        const nextState = mapSurfaceRuntimeState(item.runtime?.status);
        const nextErrorMessage =
          nextState === 'failed' && item.runtime?.errorCode
            ? item.runtime.errorCode
            : undefined;

        const upsertResult = this.upsertMiniAppRecordInternal(
          {
            id,
            name: item.displayName || meta?.displayName || existing?.name || id,
            purpose:
              item.description || meta?.description || existing?.purpose || '',
            category: meta?.category || existing?.category || 'miniapp',
            state: nextState,
            ...(existing?.lastUsedAt
              ? { lastUsedAt: existing.lastUsedAt }
              : {}),
            ...(nextErrorMessage ? { errorMessage: nextErrorMessage } : {}),
          },
          { persist: false },
        );
        const updated = upsertResult.app;
        if (upsertResult.stateChanged) stateDirty = true;

        if (
          !existing ||
          existing.state !== updated.state ||
          existing.name !== updated.name ||
          existing.purpose !== updated.purpose ||
          existing.errorMessage !== updated.errorMessage
        ) {
          this.events.emit({ type: 'miniapp.changed', app: updated });
        }

        // Detect process generation rotation on running MiniApps and alert Electron Main.
        if (nextState === 'running') {
          const liveCred = getActiveMiniAppLoopbackCredential(id);
          const prevGen = this.activeMiniAppGenerations.get(id);
          if (liveCred) {
            this.activeMiniAppGenerations.set(id, liveCred.processGeneration);
            if (prevGen && prevGen !== liveCred.processGeneration) {
              this.miniAppAgentGateway.cancelProcessRuns(id, prevGen);
              this.miniAppPresenter.notifyGenerationChanged({
                appId: id,
                generation: liveCred.processGeneration,
              });
            }
          }
        } else if (nextState === 'stopped' || nextState === 'failed') {
          const wasActive =
            prevState === 'running' ||
            prevState === 'starting' ||
            this.activeMiniAppGenerations.has(id);
          if (wasActive) {
            this.activeMiniAppGenerations.delete(id);
            this.miniAppGateway.revokeApp(id);
            this.miniAppAgentGateway.cancelProcessRuns(id);
            this.miniAppPresenter.notifyClose(id);
          }
        }
      }

      // Evict cached capability bounds and close views for uninstalled/disabled MiniApps.
      for (const cachedId of [...this.miniAppSurfaceWindows.keys()]) {
        if (!seenIds.has(cachedId)) this.miniAppSurfaceWindows.delete(cachedId);
      }
      for (const cachedId of [...this.miniAppAgentAccess.keys()]) {
        if (!seenIds.has(cachedId)) this.miniAppAgentAccess.delete(cachedId);
      }
      for (const cachedId of [...this.miniAppAgentConcurrency.keys()]) {
        if (!seenIds.has(cachedId))
          this.miniAppAgentConcurrency.delete(cachedId);
      }
      for (const app of [...this.state.board.miniapps]) {
        if (seenIds.has(app.id)) continue;
        // Remove uninstalled/disabled MiniApps from the launchable board (and emit SSE state event)
        // while preserving `this.state.details[app.id]`, `this.state.miniAppDrafts[app.id]`, and archives.
        if (this.removeMiniAppFromBoard(app.id, { persist: false })) {
          stateDirty = true;
        }
      }
    } catch (error) {
      loopError = error;
      hasLoopError = true;
    } finally {
      if (stateDirty || this.statePersistPending) {
        try {
          this.persistState();
        } catch (error) {
          persistError = error;
          hasPersistError = true;
        }
      }
    }

    if (hasLoopError) {
      throw loopError;
    }
    if (hasPersistError) {
      throw persistError;
    }

    if (seenIds.size > 0) {
      await this.syncAppDetailsWithSettings(host).catch(() => undefined);
    }
  }

  private formatRuntimeRoleModelSpec(ref: {
    readonly providerId: string;
    readonly modelId: string;
  }): AgentModelSpec | undefined {
    const provider = ref.providerId.trim();
    const model = ref.modelId.trim();
    if (!provider || !model) return undefined;
    return formatRoleModelSpec({ providerId: provider, modelId: model });
  }

  private async syncAppDetailsWithSettings(
    host: TinyBunnyRuntimeHost,
    options: {
      readonly candidateAppId?: string;
      readonly candidatePlugins?: readonly PluginSelection[];
      readonly ensureAppId?: string;
      readonly force?: boolean;
    } = {},
  ): Promise<void> {
    const roles = this.settings.getSettings().models.roles;
    const workerModel = this.formatRuntimeRoleModelSpec(
      this.resolveEffectiveRunnableModelRef(roles.worker),
    );
    const detailOverrideModel = !roles.detail.inheritWorker
      ? this.formatRuntimeRoleModelSpec(
          this.resolveEffectiveRunnableModelRef(roles.detail.model),
        )
      : undefined;

    const effectivePluginsByApp = new Map<string, readonly PluginSelection[]>();
    for (const [appId, detail] of Object.entries(this.state.details)) {
      if (FORBIDDEN_APP_KEYS.has(appId)) continue;
      effectivePluginsByApp.set(appId, detail.plugins);
    }
    if (options.candidateAppId && options.candidatePlugins) {
      effectivePluginsByApp.set(
        options.candidateAppId,
        options.candidatePlugins,
      );
    }

    const extraMcpByPluginId: Record<string, readonly string[]> = {};
    const modelOverrides: Record<string, AgentModelSpec> = {};
    const allAppIds = new Set<string>([
      ...effectivePluginsByApp.keys(),
      ...this.state.board.miniapps.map((a) => a.id),
      ...(options.ensureAppId ? [options.ensureAppId] : []),
    ]);

    for (const appId of allAppIds) {
      const plugins = effectivePluginsByApp.get(appId);
      if (plugins) {
        const extras = plugins
          .filter((plugin) => !plugin.own && plugin.active)
          .map((plugin) => plugin.id)
          .sort();
        if (extras.length > 0) {
          extraMcpByPluginId[appId] = extras;
        }
      }
      if (detailOverrideModel) {
        modelOverrides[appId] = detailOverrideModel;
      }
    }

    const fingerprint = JSON.stringify({
      workerModel: workerModel ?? null,
      detailOverrideModel: detailOverrideModel ?? null,
      defaultWorkspaceDir: this.defaultWorkspaceDir ?? null,
      detailIds: [...allAppIds].sort(),
      modelOverrides: Object.entries(modelOverrides).sort(([a], [b]) =>
        a.localeCompare(b),
      ),
      miniapps: [...this.state.board.miniapps]
        .map((app) => ({
          id: app.id,
          name: app.name,
          purpose: app.purpose,
          category: app.category,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      extraMcpByPluginId: Object.entries(extraMcpByPluginId).sort(([a], [b]) =>
        a.localeCompare(b),
      ),
    });
    if (!options.force && fingerprint === this.lastAppDetailsSyncFingerprint) {
      // Even when MiniApp details are unchanged, refresh AGENTS.md if planner/bunny models,
      // credentials, routing policy, or external adapter health changed the worker catalog summary.
      await this.syncWorkerCapabilityCatalog(host).catch(() => undefined);
      return;
    }

    // Build unified MiniApp descriptor list merging runtime-installed MiniApps and Core-known apps
    // so syncing/ensuring one app never strips another app's extras or model override.
    let explicitMiniApps: MiniAppDetailDescriptor[] | undefined;
    if (options.ensureAppId || Object.keys(this.state.details).length > 0) {
      const descriptorsById = new Map<string, MiniAppDetailDescriptor>();
      const listed = await host.host.application?.miniApps
        ?.list()
        .catch(() => undefined);
      const localMetaMap = readLocalMiniAppManifestMetadata(this.dataDir);
      for (const item of listed?.miniApps ?? []) {
        if (!item.pluginId?.trim()) continue;
        descriptorsById.set(item.pluginId, {
          pluginId: item.pluginId,
          ...(item.displayName ? { displayName: item.displayName } : {}),
          ...(item.description ? { description: item.description } : {}),
        });
      }
      for (const appId of allAppIds) {
        if (descriptorsById.has(appId)) continue;
        const appRecord = this.state.board.miniapps.find((a) => a.id === appId);
        const localMeta = localMetaMap.get(appId);
        descriptorsById.set(appId, {
          pluginId: appId,
          displayName: appRecord?.name || localMeta?.displayName || appId,
          ...(appRecord?.purpose || localMeta?.description
            ? { description: appRecord?.purpose || localMeta?.description }
            : {}),
          mcpServers: [],
        });
      }
      explicitMiniApps = [...descriptorsById.values()];
    }

    // Always pass explicit `modelOverrides` (empty `{}` when inheriting worker) so startup overrides are cleared.
    await host.syncAppDetails({
      ...(explicitMiniApps !== undefined ? { miniApps: explicitMiniApps } : {}),
      ...(workerModel ? { workerModel } : {}),
      modelOverrides,
      extraMcpByPluginId,
      ...(this.defaultWorkspaceDir
        ? { defaultWorkspaceDir: this.defaultWorkspaceDir }
        : {}),
    });
    await this.syncWorkerCapabilityCatalog(host, { force: true }).catch(
      () => undefined,
    );
    this.lastAppDetailsSyncFingerprint = fingerprint;
  }

  private bindWorkerSessionPermissionHandler(
    sessionId: string,
    handler: (
      request: WorkerPermissionRequest,
      signal?: AbortSignal,
    ) => Promise<PermissionReply>,
  ): () => void {
    const cleanId = sessionId.trim();
    if (this.workerSessionPermissionHandlers.has(cleanId)) {
      throw new HttpError(
        409,
        'SESSION_PERMISSION_HANDLER_BUSY',
        `Session "${cleanId}" already has an active worker permission handler bound.`,
      );
    }
    const token = Symbol('worker-session-perm');
    this.workerSessionPermissionHandlers.set(cleanId, { token, handler });
    return () => {
      if (this.workerSessionPermissionHandlers.get(cleanId)?.token === token) {
        this.workerSessionPermissionHandlers.delete(cleanId);
      }
    };
  }

  private async syncWorkerCapabilityCatalog(
    host: TinyBunnyRuntimeHost,
    options?: { readonly force?: boolean },
  ): Promise<void> {
    this.workerCatalogSyncRequested = true;
    if (options?.force) {
      this.workerCatalogSyncForce = true;
    }
    if (this.workerCatalogSyncInFlight) {
      await this.workerCatalogSyncInFlight;
      return;
    }
    const runner = (async () => {
      while (this.workerCatalogSyncRequested) {
        this.workerCatalogSyncRequested = false;
        const force = this.workerCatalogSyncForce;
        this.workerCatalogSyncForce = false;
        const summary = this.workers.renderAgentsMdSummary();
        if (!force && summary === this.lastWorkerCatalogSummary) {
          continue;
        }
        await host.syncCapabilityCatalog(undefined, {
          workerProfilesSummary: summary,
        });
        this.lastWorkerCatalogSummary = summary;
      }
    })().finally(() => {
      if (this.workerCatalogSyncInFlight === runner) {
        this.workerCatalogSyncInFlight = undefined;
      }
    });
    this.workerCatalogSyncInFlight = runner;
    await runner;
  }

  private projectTaskForClient(task: Task): Task {
    const cancellingOverlay = this.cancellingTaskOverlays.get(task.id);
    if (
      cancellingOverlay &&
      (task.state === 'running' ||
        task.state === 'queued' ||
        task.state === 'waiting')
    ) {
      return {
        ...task,
        state: 'cancelling',
        label: '正在停止…',
        canStop: false,
        updatedAt: cancellingOverlay.at,
      };
    }
    return task;
  }

  private syncNativeBunnyOccupancyMirror(): void {
    const activeNativeCount = this.state.board.tasks.filter(
      (t) =>
        !t.stateUnknown && (t.state === 'running' || t.state === 'waiting'),
    ).length;
    this.workers.scheduler.setExternalOccupancy(
      'native-bunny',
      activeNativeCount > 0 ? { global: activeNativeCount } : {},
    );
  }

  private recordBunnyProjectedRuntimeIds(input: {
    readonly messageIds?: readonly string[];
    readonly turnIds?: readonly string[];
    readonly persist?: boolean;
  }): boolean {
    let changed = false;
    if (input.messageIds && input.messageIds.length > 0) {
      const existing = new Set(this.state.bunnyProjectedRuntimeMessageIds);
      for (const rawId of input.messageIds) {
        const id = rawId.trim();
        if (!id || existing.has(id)) continue;
        existing.add(id);
        this.state.bunnyProjectedRuntimeMessageIds.push(id);
        changed = true;
      }
      if (
        this.state.bunnyProjectedRuntimeMessageIds.length >
        MAX_PROJECTED_BUNNY_RUNTIME_IDS
      ) {
        this.state.bunnyProjectedRuntimeMessageIds =
          this.state.bunnyProjectedRuntimeMessageIds.slice(
            -MAX_PROJECTED_BUNNY_RUNTIME_IDS,
          );
      }
    }
    if (input.turnIds && input.turnIds.length > 0) {
      const existing = new Set(this.state.bunnyProjectedRuntimeTurnIds);
      for (const rawId of input.turnIds) {
        const id = rawId.trim();
        if (!id || existing.has(id)) continue;
        existing.add(id);
        this.state.bunnyProjectedRuntimeTurnIds.push(id);
        changed = true;
      }
      if (
        this.state.bunnyProjectedRuntimeTurnIds.length >
        MAX_PROJECTED_BUNNY_RUNTIME_IDS
      ) {
        this.state.bunnyProjectedRuntimeTurnIds =
          this.state.bunnyProjectedRuntimeTurnIds.slice(
            -MAX_PROJECTED_BUNNY_RUNTIME_IDS,
          );
      }
    }
    if (changed && input.persist !== false) {
      this.persistState();
    }
    return changed;
  }

  /**
   * Resolves structured background task IDs associated with wake turns returned by
   * `cliService.getMessages`, scanning `<task-report>` / `<background-task-report>` payloads
   * and `assignment_*` tool calls against known board tasks and upstream `mvs_*` session IDs.
   */
  private extractReportTaskIdsByTurnId(
    messages: ReadonlyArray<{
      readonly role?: string;
      readonly turnId?: string;
      readonly msgContent?: string;
      readonly rawJson?: string;
    }>,
  ): {
    readonly byTurnId: Map<string, string>;
    readonly byMessageIndex: Map<number, string>;
  } {
    const taskIdBySessionId = new Map<string, string>();
    const knownTaskIds = new Set<string>();
    for (const task of this.state.board.tasks) {
      knownTaskIds.add(task.id);
      taskIdBySessionId.set(task.id, task.id);
      if (task.sessionId?.trim()) {
        taskIdBySessionId.set(task.sessionId.trim(), task.id);
      }
    }

    const extractTaskIdFromBlob = (blob: string): string | undefined => {
      if (!blob) return undefined;
      // 1. Prefer explicit mvs_* upstream task session IDs mapped through board tasks.
      const mvsMatches = blob.match(/\bmvs_[A-Za-z0-9_-]+\b/gu);
      if (mvsMatches) {
        for (const candidate of mvsMatches) {
          const mapped = taskIdBySessionId.get(candidate);
          if (mapped) return mapped;
        }
        return mvsMatches[0];
      }
      // 2. Fallback to structured session_id / task_id attributes in XML or JSON tool payloads.
      const attrRe =
        /(?:session_id|sessionId|task_id|taskId)["']?\s*[:=]\s*["']?([A-Za-z0-9:_-]+)/gu;
      let match: RegExpExecArray | null = attrRe.exec(blob);
      while (match !== null) {
        const candidate = match[1]?.trim();
        if (candidate) {
          const mapped = taskIdBySessionId.get(candidate);
          if (mapped) return mapped;
          if (knownTaskIds.has(candidate)) return candidate;
        }
        match = attrRe.exec(blob);
      }
      return undefined;
    };

    const byTurnId = new Map<string, string>();
    const byMessageIndex = new Map<number, string>();
    let precedingReportTaskId: string | undefined;

    for (let idx = 0; idx < messages.length; idx += 1) {
      const msg = messages[idx];
      if (!msg) continue;
      const turnId = msg.turnId?.trim() || undefined;
      const content = msg.msgContent ?? '';
      const rawJson = msg.rawJson ?? '';
      const isReportSignal =
        content.includes('<task-report') ||
        content.includes('<background-task-report') ||
        rawJson.includes('task-report') ||
        rawJson.includes('background-task-report') ||
        rawJson.includes('assignment_summary');

      let ownAssistantTaskId: string | undefined;
      if (isReportSignal) {
        const resolved =
          extractTaskIdFromBlob(content) ?? extractTaskIdFromBlob(rawJson);
        if (resolved) {
          if (turnId && !byTurnId.has(turnId)) {
            byTurnId.set(turnId, resolved);
          }
          if (msg.role === 'assistant') {
            ownAssistantTaskId = resolved;
          } else {
            precedingReportTaskId = resolved;
          }
        }
      } else if (msg.role === 'user') {
        precedingReportTaskId = undefined;
      }

      if (msg.role === 'assistant') {
        const matched =
          ownAssistantTaskId ??
          (turnId ? byTurnId.get(turnId) : undefined) ??
          precedingReportTaskId;
        if (matched) {
          byMessageIndex.set(idx, matched);
        }
      }
    }

    return { byTurnId, byMessageIndex };
  }

  /**
   * Flushes any not-yet-projected visible Bunny background replies into the closing segment
   * and baselines all existing runtime message/turn IDs BEFORE archiving and committing
   * a turned-over Bunny segment, preventing report loss across turn-over.
   */
  private async flushAndBaselineBunnyRuntimeMessagesBeforeTurnOver(
    host: TinyBunnyRuntimeHost | undefined,
  ): Promise<void> {
    const sessionId = this.bunnyMainSessionId;
    if (!host || !sessionId) return;
    try {
      const resp = await host.cliService.getMessages({
        id: sessionId,
        limit: 200,
      });
      const messages = Array.isArray(resp.messages) ? resp.messages : [];
      const handledTurns = new Set(this.state.bunnyProjectedRuntimeTurnIds);
      const projectedMessages = new Set(
        this.state.bunnyProjectedRuntimeMessageIds,
      );
      const messageIds: string[] = [];
      const occurrenceCounter = new Map<string, number>();
      const reportTaskLookup = this.extractReportTaskIdsByTurnId(messages);
      const segmentBefore = this.state.bunny.segmentId;
      const newlyProjectedReports: Array<{
        readonly message: ChatMessage;
        readonly turnId?: string;
        readonly taskId?: string;
      }> = [];

      for (let idx = 0; idx < messages.length; idx += 1) {
        const msg = messages[idx];
        if (!msg) continue;
        const explicitMsgId = msg.msgId?.trim();
        const turnId = msg.turnId?.trim() || undefined;
        const visibleText = extractVisibleAssistantReportText(msg);

        if (visibleText) {
          const msgKey = buildBunnyRuntimeMessageDedupeKey(
            msg,
            visibleText,
            occurrenceCounter,
          );
          messageIds.push(msgKey);
          if (
            !(turnId && this.activeBunnyUserTurnIds.has(turnId)) &&
            !(turnId && handledTurns.has(turnId)) &&
            !projectedMessages.has(msgKey)
          ) {
            projectedMessages.add(msgKey);
            this.recordBunnyProjectedRuntimeIds({
              messageIds: [msgKey],
              persist: false,
            });
            const chatMessage: ChatMessage = {
              id: explicitMsgId
                ? `msg-rt-${explicitMsgId}`
                : `msg-a-${randomUUID().slice(0, 8)}`,
              at: normalizeRuntimeMessageTimestamp(msg.timestamp),
              kind: 'assistant',
              phase: 'final',
              text: visibleText,
              artifacts: [],
            };
            this.appendConversationMessage({ kind: 'bunny' }, chatMessage, {
              persist: false,
            });
            const taskId =
              (turnId ? reportTaskLookup.byTurnId.get(turnId) : undefined) ??
              reportTaskLookup.byMessageIndex.get(idx);
            newlyProjectedReports.push({
              message: chatMessage,
              ...(turnId ? { turnId } : {}),
              ...(taskId ? { taskId } : {}),
            });
          }
        } else if (explicitMsgId) {
          messageIds.push(explicitMsgId);
        }
      }
      if (newlyProjectedReports.length > 0) {
        const turnIdsByMessageId: Record<string, string> = {};
        const taskIdsByMessageId: Record<string, string> = {};
        const entryKindsByMessageId: Record<string, HistoryEntryKind> = {};
        for (const item of newlyProjectedReports) {
          entryKindsByMessageId[item.message.id] = 'report';
          if (item.turnId) turnIdsByMessageId[item.message.id] = item.turnId;
          if (item.taskId) taskIdsByMessageId[item.message.id] = item.taskId;
        }
        const reportEntries = extractPureHistoryEntries(
          { kind: 'bunny' },
          segmentBefore,
          newlyProjectedReports.map((item) => item.message),
          this.buildHistoryMetadata(
            { kind: 'bunny' },
            {
              turnIdsByMessageId,
              taskIdsByMessageId,
              entryKindsByMessageId,
              persistProjectPin: false,
            },
          ),
        );
        // Stage and persist projected messages + dedupe keys + report metadata atomically in ONE write!
        this.stagePendingHistoryEntries(reportEntries, { persist: false });
      }
      // Baseline ONLY observed message keys (never unconfirmed turnIds) so a multi-message
      // background wake turn still generating during reset never loses its subsequent messages.
      this.recordBunnyProjectedRuntimeIds({ messageIds, persist: false });
      if (newlyProjectedReports.length > 0) {
        this.persistState();
      }
    } catch {
      // Best-effort flush & baseline capture during turn-over.
    }
  }

  private replayDeferredBunnyReplySyncsAfterTurnOver(): void {
    if (this.pendingBunnyTurnOverDeferredSyncs.length === 0) return;
    const deferred = this.pendingBunnyTurnOverDeferredSyncs.splice(
      0,
      this.pendingBunnyTurnOverDeferredSyncs.length,
    );
    if (this.closed || !this.runtimeHost) return;
    const host = this.runtimeHost;
    for (const opts of deferred) {
      void this.syncBunnyBackgroundRepliesFromLiveRuntime(host, opts)
        .then((projected) => {
          if (
            projected > 0 &&
            !this.closed &&
            !this.isConversationBusy(BUNNY_CONVERSATION_ID)
          ) {
            this.refreshStatusAfterCardChange({ kind: 'bunny' });
          }
        })
        .catch(() => undefined);
    }
  }

  /**
   * Projects visible assistant replies produced by non-user-triggered Bunny turns (e.g.
   * background `<task-report>` wake turns) into Bunny's main conversation, SSE stream, and
   * durable state with idempotent deduplication across UI reconnects and Core restarts.
   */
  private syncBunnyBackgroundRepliesFromLiveRuntime(
    host: TinyBunnyRuntimeHost,
    options: {
      readonly finishedTurnId?: string;
      readonly silent?: boolean;
    } = {},
  ): Promise<number> {
    let projectedCount = 0;
    const run = async (): Promise<void> => {
      const sessionId = this.bunnyMainSessionId;
      if (this.closed || !sessionId || this.runtimeHost !== host) return;

      // Defer background reply projection while Bunny turn-over is archiving & committing
      // so late reports never land in a closing segment right before `bunny.messages` resets.
      if (this.bunnyTurnOverInProgress) {
        this.pendingBunnyTurnOverDeferredSyncs.push({
          ...(options.finishedTurnId
            ? { finishedTurnId: options.finishedTurnId }
            : {}),
          ...(options.silent !== undefined ? { silent: options.silent } : {}),
        });
        return;
      }

      if (options.silent === true) {
        if (
          options.finishedTurnId &&
          !this.activeBunnyUserTurnIds.has(options.finishedTurnId)
        ) {
          this.recordBunnyProjectedRuntimeIds({
            turnIds: [options.finishedTurnId],
            persist: true,
          });
        }
        return;
      }

      const segmentBefore = this.state.bunny.segmentId;
      const resp = await host.cliService.getMessages({
        id: sessionId,
        limit: 100,
      });
      if (
        this.closed ||
        this.runtimeHost !== host ||
        this.bunnyMainSessionId !== sessionId ||
        this.state.bunny.segmentId !== segmentBefore
      ) {
        return;
      }
      if (this.bunnyTurnOverInProgress) {
        this.pendingBunnyTurnOverDeferredSyncs.push({
          ...(options.finishedTurnId
            ? { finishedTurnId: options.finishedTurnId }
            : {}),
          ...(options.silent !== undefined ? { silent: options.silent } : {}),
        });
        return;
      }

      const messages = Array.isArray(resp.messages) ? resp.messages : [];
      const handledTurns = new Set(this.state.bunnyProjectedRuntimeTurnIds);
      const projectedMessages = new Set(
        this.state.bunnyProjectedRuntimeMessageIds,
      );
      const occurrenceCounter = new Map<string, number>();
      const reportTaskLookup = this.extractReportTaskIdsByTurnId(messages);
      const newlyProjectedReports: Array<{
        readonly message: ChatMessage;
        readonly turnId?: string;
        readonly taskId?: string;
      }> = [];

      for (let idx = 0; idx < messages.length; idx += 1) {
        const msg = messages[idx];
        if (!msg) continue;
        const turnId = msg.turnId?.trim() || undefined;
        if (turnId && this.activeBunnyUserTurnIds.has(turnId)) continue;
        if (turnId && handledTurns.has(turnId)) continue;

        const visibleText = extractVisibleAssistantReportText(msg);
        if (!visibleText) continue;

        const msgKey = buildBunnyRuntimeMessageDedupeKey(
          msg,
          visibleText,
          occurrenceCounter,
        );
        if (projectedMessages.has(msgKey)) continue;

        projectedMessages.add(msgKey);
        this.recordBunnyProjectedRuntimeIds({
          messageIds: [msgKey],
          persist: false,
        });

        const chatMessage: ChatMessage = {
          id: msg.msgId?.trim()
            ? `msg-rt-${msg.msgId.trim()}`
            : `msg-a-${randomUUID().slice(0, 8)}`,
          at: normalizeRuntimeMessageTimestamp(msg.timestamp),
          kind: 'assistant',
          phase: 'final',
          text: visibleText,
          artifacts: [],
        };
        // Defer persist so message + dedupe key + report pendingHistoryEntries commit atomically in ONE write.
        this.appendConversationMessage({ kind: 'bunny' }, chatMessage, {
          persist: false,
          emit: false,
        });
        const taskId =
          (turnId ? reportTaskLookup.byTurnId.get(turnId) : undefined) ??
          reportTaskLookup.byMessageIndex.get(idx);
        newlyProjectedReports.push({
          message: chatMessage,
          ...(turnId ? { turnId } : {}),
          ...(taskId ? { taskId } : {}),
        });
        projectedCount += 1;
      }

      if (newlyProjectedReports.length > 0) {
        const turnIdsByMessageId: Record<string, string> = {};
        const taskIdsByMessageId: Record<string, string> = {};
        const entryKindsByMessageId: Record<string, HistoryEntryKind> = {};
        for (const item of newlyProjectedReports) {
          entryKindsByMessageId[item.message.id] = 'report';
          if (item.turnId) {
            turnIdsByMessageId[item.message.id] = item.turnId;
          }
          if (item.taskId) {
            taskIdsByMessageId[item.message.id] = item.taskId;
          }
        }
        const reportEntries = extractPureHistoryEntries(
          { kind: 'bunny' },
          segmentBefore,
          newlyProjectedReports.map((item) => item.message),
          this.buildHistoryMetadata(
            { kind: 'bunny' },
            {
              turnIdsByMessageId,
              taskIdsByMessageId,
              entryKindsByMessageId,
              persistProjectPin: false,
            },
          ),
        );
        this.stagePendingHistoryEntries(reportEntries, { persist: false });
        this.persistState();
        for (const item of newlyProjectedReports) {
          this.events.emit({
            type: 'message.upsert',
            source: { kind: 'bunny' },
            segmentId: segmentBefore,
            message: item.message,
          });
        }
        this.scheduleHistoryArchiveTask(() =>
          this.archiveHistoryEntriesResilient(reportEntries),
        );
      }

      // Only mark explicitly finished turns in `bunnyProjectedRuntimeTurnIds` so an interim
      // sync during a multi-message background wake turn never blacklists later messages of that turn.
      if (
        options.finishedTurnId &&
        !this.activeBunnyUserTurnIds.has(options.finishedTurnId) &&
        !handledTurns.has(options.finishedTurnId)
      ) {
        this.recordBunnyProjectedRuntimeIds({
          turnIds: [options.finishedTurnId],
          persist: true,
        });
      }
    };

    const next = this.bunnyReplySyncChain.then(run, run);
    this.bunnyReplySyncChain = next.catch(() => undefined);
    return next.then(() => projectedCount);
  }

  private hydrateBoardIndicesFromState(): void {
    this.knownTaskSessionIds.clear();
    this.knownChildSessionIds.clear();
    this.childToTaskId.clear();
    this.spaceNamesById.clear();
    for (const task of this.state.board.tasks) {
      this.knownTaskSessionIds.add(task.id);
      if (task.sessionId) this.knownTaskSessionIds.add(task.sessionId);
      if (task.spaceId && task.spaceName) {
        this.spaceNamesById.set(task.spaceId, task.spaceName);
      }
      for (const child of task.childSessions ?? []) {
        this.knownChildSessionIds.add(child.sessionId);
        this.childToTaskId.set(child.sessionId, task.id);
      }
    }
  }

  private loadPrivateArtifactIndex(): void {
    this.artifactRecordsById.clear();
    this.catalogManagedArtifactIds.clear();
    this.artifactStatusRevisionById.clear();
    if (!existsSync(this.privateArtifactsFilePath)) return;
    try {
      const parsed = JSON.parse(
        readFileSync(this.privateArtifactsFilePath, 'utf8'),
      ) as {
        readonly version?: number;
        readonly records?: Record<
          string,
          {
            readonly resolvedHostPath?: string;
            readonly workspaceDir?: string;
            readonly originAppId?: string;
            readonly sessionTitle?: string;
            readonly upstreamUnavailable?: boolean;
            readonly managedByCatalog?: boolean;
          }
        >;
      };
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        !parsed.records ||
        typeof parsed.records !== 'object'
      ) {
        return;
      }
      const libraryById = new Map<string, LibraryItem>();
      for (const item of this.state.board.library) {
        libraryById.set(item.id, item);
      }
      for (const [id, entry] of Object.entries(parsed.records)) {
        if (FORBIDDEN_APP_KEYS.has(id) || !entry || typeof entry !== 'object')
          continue;
        const item = libraryById.get(id);
        if (!item) continue;
        const resolvedHostPath =
          typeof entry.resolvedHostPath === 'string' &&
          entry.resolvedHostPath.trim().length > 0
            ? entry.resolvedHostPath
            : undefined;
        const workspaceDir =
          typeof entry.workspaceDir === 'string' &&
          entry.workspaceDir.trim().length > 0
            ? entry.workspaceDir
            : undefined;
        const originAppId =
          typeof entry.originAppId === 'string' && entry.originAppId.trim()
            ? entry.originAppId.trim()
            : undefined;
        const sessionTitle =
          typeof entry.sessionTitle === 'string' && entry.sessionTitle.trim()
            ? entry.sessionTitle.trim()
            : undefined;
        this.artifactRecordsById.set(id, {
          item,
          ...(resolvedHostPath ? { resolvedHostPath } : {}),
          ...(workspaceDir ? { workspaceDir } : {}),
          ...(originAppId ? { originAppId } : {}),
          ...(sessionTitle ? { sessionTitle } : {}),
          ...(entry.upstreamUnavailable === true
            ? { upstreamUnavailable: true }
            : {}),
        });
        if (entry.managedByCatalog === true) {
          this.catalogManagedArtifactIds.add(id);
        }
      }
    } catch {
      // Ignore corrupt private artifact index; next catalog sync refreshes it cleanly.
    }
  }

  private persistPrivateArtifactIndex(): void {
    const records: Record<
      string,
      {
        readonly resolvedHostPath?: string;
        readonly workspaceDir?: string;
        readonly originAppId?: string;
        readonly sessionTitle?: string;
        readonly upstreamUnavailable?: boolean;
        readonly managedByCatalog: boolean;
      }
    > = {};
    for (const [id, record] of this.artifactRecordsById.entries()) {
      if (FORBIDDEN_APP_KEYS.has(id)) continue;
      records[id] = {
        ...(record.resolvedHostPath
          ? { resolvedHostPath: record.resolvedHostPath }
          : {}),
        ...(record.workspaceDir ? { workspaceDir: record.workspaceDir } : {}),
        ...(record.originAppId ? { originAppId: record.originAppId } : {}),
        ...(record.sessionTitle ? { sessionTitle: record.sessionTitle } : {}),
        ...(record.upstreamUnavailable ? { upstreamUnavailable: true } : {}),
        managedByCatalog: this.catalogManagedArtifactIds.has(id),
      };
    }
    writeJsonAtomic(
      this.privateArtifactsFilePath,
      { version: 1, records },
      { mode: 0o600 },
    );
  }

  private updateArtifactStatusInState(
    artifactId: string,
    nextStatus: 'available' | 'missing' | 'unavailable',
    reason: string | undefined,
    options?: { readonly persist?: boolean },
  ): boolean {
    let changed = false;
    let resolvedAppIdForRefs: string | undefined;
    let shouldSyncAppIdOnRefs = false;
    const libIdx = this.state.board.library.findIndex(
      (item) => item.id === artifactId,
    );
    const prev = libIdx >= 0 ? this.state.board.library[libIdx] : undefined;
    if (prev) {
      const existingRecord = this.artifactRecordsById.get(artifactId);
      const originAppId =
        existingRecord?.originAppId ??
        (prev.source.kind === 'miniapp' ? prev.source.appId : undefined);
      const matchedAppId =
        prev.kind === 'link'
          ? prev.appId
          : nextStatus === 'available'
            ? matchMiniAppForArtifact(
                prev.kind,
                prev.extension ?? '',
                originAppId,
                this.state.board.miniapps,
              )
            : originAppId;
      resolvedAppIdForRefs = matchedAppId;
      shouldSyncAppIdOnRefs = true;
      const nextOpenable =
        nextStatus !== 'available'
          ? 'unavailable'
          : prev.kind === 'link'
            ? 'link'
            : matchedAppId
              ? 'miniapp'
              : 'system';
      const nextReason = nextStatus === 'available' ? undefined : reason;
      const nextSummary =
        existingRecord?.sessionTitle ||
        prev.spaceName ||
        prev.role === 'evidence'
          ? buildArtifactSummary({
              kind: prev.kind,
              role: prev.role ?? 'deliverable',
              fileStatus: nextStatus,
              ...(existingRecord?.sessionTitle
                ? { sessionTitle: existingRecord.sessionTitle }
                : {}),
              ...(prev.spaceName ? { spaceName: prev.spaceName } : {}),
            })
          : nextStatus === 'available'
            ? stripArtifactStatusSuffix(prev.summary) ||
              (prev.kind === 'link' ? '在线链接' : '已核验交付物')
            : prev.summary;

      if (
        prev.fileStatus !== nextStatus ||
        prev.openable !== nextOpenable ||
        prev.unavailableReason !== nextReason ||
        prev.appId !== matchedAppId ||
        prev.summary !== nextSummary
      ) {
        const nextItem: LibraryItem = {
          ...prev,
          fileStatus: nextStatus,
          openable: nextOpenable,
          summary: nextSummary,
        };
        if (matchedAppId !== undefined) {
          nextItem.appId = matchedAppId;
        } else {
          delete nextItem.appId;
        }
        if (nextReason !== undefined) {
          nextItem.unavailableReason = nextReason;
        } else {
          delete nextItem.unavailableReason;
        }
        this.state.board.library[libIdx] = nextItem;
        if (existingRecord) {
          this.artifactRecordsById.set(artifactId, {
            ...existingRecord,
            item: nextItem,
          });
        }
        this.events.emit({ type: 'library.added', item: nextItem });
        this.artifactStatusRevision += 1;
        this.artifactStatusRevisionById.set(
          artifactId,
          this.artifactStatusRevision,
        );
        changed = true;
      }
    }

    if (nextStatus !== 'available') {
      for (const [appId, active] of this.activeMiniAppArtifacts.entries()) {
        if (active.artifactId === artifactId) {
          this.activeMiniAppArtifacts.delete(appId);
        }
      }
    }

    for (let i = 0; i < this.state.board.tasks.length; i += 1) {
      const task = this.state.board.tasks[i];
      if (!task) continue;
      let taskUpdated = false;
      const nextArtifacts = task.artifacts.map((ref) => {
        if (ref.id !== artifactId) return ref;
        const appDiffers =
          shouldSyncAppIdOnRefs && ref.appId !== resolvedAppIdForRefs;
        if (ref.fileStatus === nextStatus && !appDiffers) return ref;
        taskUpdated = true;
        const updatedRef = { ...ref, fileStatus: nextStatus };
        if (shouldSyncAppIdOnRefs) {
          if (resolvedAppIdForRefs !== undefined) {
            updatedRef.appId = resolvedAppIdForRefs;
          } else {
            delete updatedRef.appId;
          }
        }
        return updatedRef;
      });
      if (taskUpdated) {
        const updatedTask: Task = { ...task, artifacts: nextArtifacts };
        this.state.board.tasks[i] = updatedTask;
        this.events.emit({
          type: 'task.changed',
          task: this.projectTaskForClient(updatedTask),
        });
        changed = true;
      }
    }

    if (changed) {
      this.statePersistPending = true;
      if (options?.persist !== false) {
        this.persistState();
      }
    }
    return changed;
  }

  private recomputeArtifactsMiniAppOpenability(options?: {
    readonly persist?: boolean;
  }): boolean {
    let anyChanged = false;
    for (const item of [...this.state.board.library]) {
      if (item.kind === 'link' || item.fileStatus !== 'available') continue;
      if (
        this.updateArtifactStatusInState(item.id, 'available', undefined, {
          persist: false,
        })
      ) {
        anyChanged = true;
      }
    }
    if (anyChanged && options?.persist !== false) {
      this.persistState();
    }
    return anyChanged;
  }

  private revalidateAllArtifactsBoundary(): void {
    const authorizedPaths = this.getAuthorizedFolderPaths();
    let anyChanged = false;
    for (const [id, record] of this.artifactRecordsById.entries()) {
      if (record.item.kind === 'link' || !record.resolvedHostPath) continue;
      if (record.upstreamUnavailable) continue;
      const recheck = verifyLocalFileBoundary(
        record.resolvedHostPath,
        record.workspaceDir,
        authorizedPaths,
        this.workspaceAliases,
      );
      if (recheck.fileStatus === 'available') {
        if (
          this.updateArtifactStatusInState(id, 'available', undefined, {
            persist: false,
          })
        ) {
          anyChanged = true;
        }
      } else if (
        recheck.fileStatus === 'missing' ||
        recheck.fileStatus === 'unavailable'
      ) {
        const reason =
          recheck.unavailableReason ??
          (recheck.fileStatus === 'missing'
            ? '文件已移动、重命名或删除。'
            : '目录授权已撤销，文件已无法访问。');
        if (
          this.updateArtifactStatusInState(id, recheck.fileStatus, reason, {
            persist: false,
          })
        ) {
          anyChanged = true;
        }
      }
    }
    if (anyChanged || this.statePersistPending) {
      this.persistState();
    }
  }

  private async revalidateAllArtifactsBoundaryAsync(): Promise<void> {
    let anyChanged = false;
    let verifiedVersion = -1;
    while (verifiedVersion !== this.folderAuthVersion) {
      verifiedVersion = this.folderAuthVersion;
      const passStatusRevision = this.artifactStatusRevision;
      const authorizedPaths = this.getAuthorizedFolderPaths();
      const preparedRoots = await prepareArtifactBoundaryRoots(
        authorizedPaths,
        this.workspaceAliases,
      );
      if (this.folderAuthVersion !== verifiedVersion) {
        continue;
      }

      const entries = Array.from(this.artifactRecordsById.entries());
      let restarted = false;
      for (
        let chunkStart = 0;
        chunkStart < entries.length;
        chunkStart += ARTIFACT_BOUNDARY_BATCH_CONCURRENCY
      ) {
        const chunk = entries.slice(
          chunkStart,
          chunkStart + ARTIFACT_BOUNDARY_BATCH_CONCURRENCY,
        );
        const chunkResults = await Promise.all(
          chunk.map(async ([, record]) => {
            if (
              record.item.kind === 'link' ||
              !record.resolvedHostPath ||
              record.upstreamUnavailable
            ) {
              return undefined;
            }
            return verifyLocalFileBoundaryAsync(
              record.resolvedHostPath,
              record.workspaceDir,
              authorizedPaths,
              this.workspaceAliases,
              preparedRoots,
            );
          }),
        );
        if (this.folderAuthVersion !== verifiedVersion) {
          restarted = true;
          break;
        }
        for (let i = 0; i < chunk.length; i += 1) {
          const entry = chunk[i];
          const recheck = chunkResults[i];
          if (!entry || !recheck) continue;
          const [id, snapshotRecord] = entry;
          const currentRecord = this.artifactRecordsById.get(id);
          if (
            !currentRecord ||
            currentRecord.resolvedHostPath !== snapshotRecord.resolvedHostPath
          ) {
            continue;
          }
          if (
            (this.artifactStatusRevisionById.get(id) ?? 0) > passStatusRevision
          ) {
            continue;
          }
          if (recheck.fileStatus === 'available') {
            if (
              this.updateArtifactStatusInState(id, 'available', undefined, {
                persist: false,
              })
            ) {
              anyChanged = true;
            }
          } else if (
            recheck.fileStatus === 'missing' ||
            recheck.fileStatus === 'unavailable'
          ) {
            const reason =
              recheck.unavailableReason ??
              (recheck.fileStatus === 'missing'
                ? '文件已移动、重命名或删除。'
                : '目录授权已撤销，文件已无法访问。');
            if (
              this.updateArtifactStatusInState(id, recheck.fileStatus, reason, {
                persist: false,
              })
            ) {
              anyChanged = true;
            }
          }
        }
        if (chunkStart + ARTIFACT_BOUNDARY_BATCH_CONCURRENCY < entries.length) {
          await yieldToEventLoop();
        }
      }
      if (restarted) {
        continue;
      }
    }
    if (anyChanged || this.statePersistPending) {
      this.persistState();
    }
  }

  private recordKnownBunnyRootSessionId(
    sessionId: string | undefined,
  ): boolean {
    const trimmed = sessionId?.trim();
    if (!trimmed) return false;
    if (this.state.knownBunnyRootSessionIds.includes(trimmed)) return false;
    const next = [...this.state.knownBunnyRootSessionIds, trimmed].slice(
      -MAX_KNOWN_BUNNY_ROOT_IDS,
    );
    this.state.knownBunnyRootSessionIds = next;
    return true;
  }

  private isKnownBackgroundTaskSession(sessionId: string): boolean {
    const trimmed = sessionId.trim();
    if (!trimmed) return false;
    if (this.knownTaskSessionIds.has(trimmed)) return true;
    if (this.knownChildSessionIds.has(trimmed)) return true;
    if (this.childToTaskId.has(trimmed)) return true;
    return this.state.board.tasks.some(
      (t) => t.id === trimmed || t.sessionId === trimmed,
    );
  }

  private getAuthorizedFolderPaths(): readonly string[] {
    const paths: string[] = [];
    if (this.pinnedDefaultWorkspaceDir) {
      paths.push(this.pinnedDefaultWorkspaceDir);
    }
    // Always include Core's own managed default `dataDir/workspace` subdirectory (never `dataDir`
    // itself) so fresh installs with no external folder grants can open deliverables in the default workspace.
    if (
      this.pinnedManagedWorkspaceDir &&
      !paths.includes(this.pinnedManagedWorkspaceDir)
    ) {
      paths.push(this.pinnedManagedWorkspaceDir);
    }
    for (const grant of this.settings.getSettings().files.folders) {
      const resolved = this.settings.getFolderPath(grant.folder.id);
      if (resolved && !paths.includes(resolved)) paths.push(resolved);
    }
    return paths;
  }

  private buildSessionAccessContext(): SessionAccessContext {
    const miniAppIds = new Set<string>();
    for (const app of this.state.board.miniapps) miniAppIds.add(app.id);
    for (const appId of Object.keys(this.state.details)) miniAppIds.add(appId);
    for (const appId of this.miniAppRuntimeSessions.keys())
      miniAppIds.add(appId);

    const miniAppSessionToAppId = new Map<string, string>();
    for (const [appId, binding] of this.miniAppRuntimeSessions.entries()) {
      miniAppSessionToAppId.set(binding.runtimeSessionId, appId);
    }
    for (const [appId, detail] of Object.entries(this.state.details)) {
      if (detail.sessionId) miniAppSessionToAppId.set(detail.sessionId, appId);
    }

    const tasksById = new Map<string, Task>();
    for (const task of this.state.board.tasks) {
      tasksById.set(task.id, task);
      if (task.sessionId) tasksById.set(task.sessionId, task);
    }

    return {
      ...(this.bunnyMainSessionId
        ? { bunnyMainSessionId: this.bunnyMainSessionId }
        : {}),
      miniAppIds,
      miniAppSessionToAppId,
      retiredMiniAppRuntimeSessions: new Set(
        this.retiredMiniAppRuntimeSessions.keys(),
      ),
      tasksById,
      knownTaskSessionIds: this.knownTaskSessionIds,
      childToTaskId: this.childToTaskId,
      isVisibleCliSession: (targetId) =>
        Boolean(this.cliChat.resolveVisibleSessionForExtensions(targetId)),
    };
  }

  setActiveOwnerToken(token: string): void {
    const trimmed = token.trim();
    if (trimmed) {
      this.activeOwnerToken = trimmed;
    }
  }

  private async syncTasksFromLiveRuntime(
    host: TinyBunnyRuntimeHost,
  ): Promise<{ readonly synced: boolean; readonly hasOpenTasks: boolean }> {
    const run = async (): Promise<{
      readonly synced: boolean;
      readonly hasOpenTasks: boolean;
    }> => this.syncTasksFromLiveRuntimeSerialized(host);
    const next = this.taskSyncChain.then(run, run);
    this.taskSyncChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async syncTasksFromLiveRuntimeSerialized(
    host: TinyBunnyRuntimeHost,
  ): Promise<{ readonly synced: boolean; readonly hasOpenTasks: boolean }> {
    if (!this.bunnyMainSessionId) {
      return { synced: false, hasOpenTasks: false };
    }

    let stateDirty = false;
    let liveOpenTasks = false;
    let loopError: unknown;
    let hasLoopError = false;
    let persistError: unknown;
    let hasPersistError = false;

    try {
      const projection = await projectBoardTasksFromRuntime({
        cliService: host.cliService,
        bunnyAgentName: this.bunnyAgentName || 'bunny',
        bunnyMainSessionId: this.bunnyMainSessionId,
        knownBunnyRootSessionIds: this.state.knownBunnyRootSessionIds,
        existingTasks: this.state.board.tasks,
        limit: BOARD_TASK_FETCH_LIMIT,
      });

      liveOpenTasks = projection.hasOpenTasks;
      this.boardProjectionIncomplete = projection.incomplete;

      for (const rootId of projection.discoveredRootSessionIds) {
        if (this.recordKnownBunnyRootSessionId(rootId)) {
          stateDirty = true;
        }
      }
      for (const sid of projection.knownTaskSessionIds) {
        this.knownTaskSessionIds.add(sid);
      }
      // Keep child->task ownership synchronized with the deduplicated two-pass projection.
      for (const [childId, parentTaskId] of [...this.childToTaskId.entries()]) {
        if (
          projection.knownTaskSessionIds.has(parentTaskId) &&
          !projection.childToTaskId.has(childId)
        ) {
          this.childToTaskId.delete(childId);
        }
      }
      for (const childId of projection.knownChildSessionIds) {
        this.knownChildSessionIds.add(childId);
      }
      for (const [
        childId,
        parentTaskId,
      ] of projection.childToTaskId.entries()) {
        this.childToTaskId.set(childId, parentTaskId);
      }
      for (const [spaceId, spaceName] of projection.spaceNamesById.entries()) {
        this.spaceNamesById.set(spaceId, spaceName);
      }

      const miniAppSessionToAppId = new Map<string, string>();
      for (const [appId, binding] of this.miniAppRuntimeSessions.entries()) {
        miniAppSessionToAppId.set(binding.runtimeSessionId, appId);
      }
      for (const [appId, detail] of Object.entries(this.state.details)) {
        if (detail.sessionId)
          miniAppSessionToAppId.set(detail.sessionId, appId);
      }

      const existingLibraryBeforeSync = new Map<string, LibraryItem>();
      for (const item of this.state.board.library) {
        existingLibraryBeforeSync.set(item.id, item);
      }

      const authVersionBeforeCatalog = this.folderAuthVersion;
      const miniAppVersionBeforeCatalog = this.miniAppCatalogVersion;
      const statusRevisionBeforeCatalog = this.artifactStatusRevision;
      const rawArtifactResult = await syncArtifactCatalogFromRuntime({
        cliService: host.cliService,
        spaceNamesById: this.spaceNamesById,
        childToTaskId: this.childToTaskId,
        knownTaskSessionIds: this.knownTaskSessionIds,
        miniAppSessionToAppId,
        miniapps: this.state.board.miniapps,
        authorizedFolderPaths: this.getAuthorizedFolderPaths(),
        workspaceAliases: this.workspaceAliases,
        existingLibraryById: existingLibraryBeforeSync,
        ...(this.artifactCatalogResumeCursor
          ? { startCursor: this.artifactCatalogResumeCursor }
          : {}),
      });

      // If folder grants changed while async catalog pagination was in flight, immediately
      // revalidate fetched records against the latest authorized folder set before committing.
      let artifactResult = rawArtifactResult;
      let verifiedAuthVersion = authVersionBeforeCatalog;
      let verifiedMiniAppVersion = miniAppVersionBeforeCatalog;
      let verifiedStatusRevision = statusRevisionBeforeCatalog;
      while (
        artifactResult.supported &&
        this.folderAuthVersion !== verifiedAuthVersion
      ) {
        verifiedAuthVersion = this.folderAuthVersion;
        verifiedMiniAppVersion = this.miniAppCatalogVersion;
        verifiedStatusRevision = this.artifactStatusRevision;
        const latestAuthorized = this.getAuthorizedFolderPaths();
        const preparedRoots = await prepareArtifactBoundaryRoots(
          latestAuthorized,
          this.workspaceAliases,
        );
        if (this.folderAuthVersion !== verifiedAuthVersion) {
          continue;
        }
        const sourceRecords = artifactResult.records;
        const refreshedRecords: CoreArtifactRecord[] = [];
        const refreshedRecordsById = new Map<string, CoreArtifactRecord>();
        const refreshedArtifactsByTaskId = new Map<string, ArtifactRef[]>();
        let restarted = false;

        for (
          let chunkStart = 0;
          chunkStart < sourceRecords.length;
          chunkStart += ARTIFACT_BOUNDARY_BATCH_CONCURRENCY
        ) {
          const chunk = sourceRecords.slice(
            chunkStart,
            chunkStart + ARTIFACT_BOUNDARY_BATCH_CONCURRENCY,
          );
          const chunkRechecks = await Promise.all(
            chunk.map(async (record) => {
              if (
                record.item.kind === 'link' ||
                !record.resolvedHostPath ||
                record.upstreamUnavailable
              ) {
                return undefined;
              }
              return verifyLocalFileBoundaryAsync(
                record.resolvedHostPath,
                record.workspaceDir,
                latestAuthorized,
                this.workspaceAliases,
                preparedRoots,
              );
            }),
          );
          if (this.folderAuthVersion !== verifiedAuthVersion) {
            restarted = true;
            break;
          }
          for (let i = 0; i < chunk.length; i += 1) {
            const record = chunk[i];
            if (!record) continue;
            let nextRecord = record;
            const recheck = chunkRechecks[i];
            if (recheck) {
              const nextStatus = recheck.fileStatus;
              const nextMatchedApp =
                nextStatus === 'available'
                  ? matchMiniAppForArtifact(
                      record.item.kind,
                      record.item.extension ?? '',
                      record.originAppId,
                      this.state.board.miniapps,
                    )
                  : record.originAppId;
              const nextOpenable =
                nextStatus !== 'available'
                  ? 'unavailable'
                  : nextMatchedApp
                    ? 'miniapp'
                    : 'system';
              const nextSummary = buildArtifactSummary({
                kind: record.item.kind,
                role: record.item.role ?? 'deliverable',
                fileStatus: nextStatus,
                ...(record.sessionTitle
                  ? { sessionTitle: record.sessionTitle }
                  : {}),
                ...(record.item.spaceName
                  ? { spaceName: record.item.spaceName }
                  : {}),
              });
              const nextItem: LibraryItem = {
                ...record.item,
                fileStatus: nextStatus,
                openable: nextOpenable,
                summary: nextSummary,
              };
              if (nextMatchedApp !== undefined) {
                nextItem.appId = nextMatchedApp;
              } else {
                delete nextItem.appId;
              }
              if (nextStatus !== 'available' && recheck.unavailableReason) {
                nextItem.unavailableReason = recheck.unavailableReason;
              } else {
                delete nextItem.unavailableReason;
              }
              nextRecord = {
                ...record,
                item: nextItem,
                ...((recheck.resolvedPath ?? recheck.candidatePath)
                  ? {
                      resolvedHostPath:
                        recheck.resolvedPath ?? recheck.candidatePath,
                    }
                  : {}),
              };
            }
            refreshedRecords.push(nextRecord);
            refreshedRecordsById.set(nextRecord.item.id, nextRecord);
            if (nextRecord.item.taskId) {
              const list =
                refreshedArtifactsByTaskId.get(nextRecord.item.taskId) ?? [];
              list.push(toArtifactRef(nextRecord.item));
              refreshedArtifactsByTaskId.set(nextRecord.item.taskId, list);
            }
          }
          if (
            chunkStart + ARTIFACT_BOUNDARY_BATCH_CONCURRENCY <
            sourceRecords.length
          ) {
            await yieldToEventLoop();
          }
        }
        if (restarted) {
          continue;
        }
        artifactResult = {
          ...artifactResult,
          records: refreshedRecords,
          items: refreshedRecords.map((r) => r.item),
          recordsById: refreshedRecordsById,
          artifactsByTaskId: refreshedArtifactsByTaskId,
        };
      }

      if (artifactResult.supported) {
        this.artifactCatalogResumeCursor = artifactResult.incomplete
          ? artifactResult.nextCursor
          : undefined;
      }

      this.artifactCatalogStatus = {
        supported: artifactResult.supported,
        incomplete: artifactResult.incomplete,
        indexing: artifactResult.indexing,
        indexErrorCount: artifactResult.indexErrorCount,
        ...(artifactResult.unsupportedReason
          ? { unsupportedReason: artifactResult.unsupportedReason }
          : {}),
      };

      const existingLibraryById = new Map<string, LibraryItem>();
      for (const item of this.state.board.library) {
        existingLibraryById.set(item.id, item);
      }

      // Synchronously reconcile any concurrent per-artifact status updates (e.g. openArtifact
      // detecting a deleted file) or MiniApp additions/removals that occurred while async
      // catalog pagination/boundary checks were yielded, so stale snapshots never overwrite live state.
      if (
        artifactResult.supported &&
        (this.artifactStatusRevision > verifiedStatusRevision ||
          this.miniAppCatalogVersion !== verifiedMiniAppVersion)
      ) {
        const miniAppCatalogChanged =
          this.miniAppCatalogVersion !== verifiedMiniAppVersion;
        const reconciledRecords: CoreArtifactRecord[] = [];
        const reconciledRecordsById = new Map<string, CoreArtifactRecord>();
        const reconciledArtifactsByTaskId = new Map<string, ArtifactRef[]>();

        for (const record of artifactResult.records) {
          let nextItem = record.item;
          let itemUpdated = false;

          const itemStatusRev =
            this.artifactStatusRevisionById.get(record.item.id) ?? 0;
          if (itemStatusRev > verifiedStatusRevision) {
            const liveItem = existingLibraryById.get(record.item.id);
            if (liveItem) {
              const mergedItem: LibraryItem = {
                ...nextItem,
                fileStatus: liveItem.fileStatus,
                openable: liveItem.openable,
                summary: liveItem.summary,
              };
              if (liveItem.appId !== undefined) {
                mergedItem.appId = liveItem.appId;
              } else {
                delete mergedItem.appId;
              }
              if (liveItem.unavailableReason !== undefined) {
                mergedItem.unavailableReason = liveItem.unavailableReason;
              } else {
                delete mergedItem.unavailableReason;
              }
              nextItem = mergedItem;
              itemUpdated = true;
            }
          }

          if (
            miniAppCatalogChanged &&
            nextItem.kind !== 'link' &&
            nextItem.fileStatus === 'available'
          ) {
            const nextMatchedApp = matchMiniAppForArtifact(
              nextItem.kind,
              nextItem.extension ?? '',
              record.originAppId,
              this.state.board.miniapps,
            );
            const nextOpenable = nextMatchedApp ? 'miniapp' : 'system';
            if (
              nextItem.appId !== nextMatchedApp ||
              nextItem.openable !== nextOpenable
            ) {
              const updatedItem: LibraryItem = {
                ...nextItem,
                openable: nextOpenable,
              };
              if (nextMatchedApp !== undefined) {
                updatedItem.appId = nextMatchedApp;
              } else {
                delete updatedItem.appId;
              }
              nextItem = updatedItem;
              itemUpdated = true;
            }
          }

          const nextRecord = itemUpdated
            ? { ...record, item: nextItem }
            : record;
          reconciledRecords.push(nextRecord);
          reconciledRecordsById.set(nextRecord.item.id, nextRecord);
          if (nextRecord.item.taskId) {
            const list =
              reconciledArtifactsByTaskId.get(nextRecord.item.taskId) ?? [];
            list.push(toArtifactRef(nextRecord.item));
            reconciledArtifactsByTaskId.set(nextRecord.item.taskId, list);
          }
        }

        artifactResult = {
          ...artifactResult,
          records: reconciledRecords,
          items: reconciledRecords.map((r) => r.item),
          recordsById: reconciledRecordsById,
          artifactsByTaskId: reconciledArtifactsByTaskId,
        };
      }

      if (artifactResult.supported) {
        const previousManagedIds = new Set(this.catalogManagedArtifactIds);
        // Only prune missing catalog items after a complete pass that started from cursor 0.
        const allowPrune =
          !artifactResult.incomplete &&
          !artifactResult.indexing &&
          !artifactResult.resumedFromCursor;
        let privateIndexChanged = false;
        if (allowPrune) {
          for (const oldId of previousManagedIds) {
            if (!artifactResult.recordsById.has(oldId)) {
              this.artifactRecordsById.delete(oldId);
              this.catalogManagedArtifactIds.delete(oldId);
              this.artifactStatusRevisionById.delete(oldId);
              privateIndexChanged = true;
            }
          }
        }
        for (const [id, record] of artifactResult.recordsById.entries()) {
          const prevRec = this.artifactRecordsById.get(id);
          if (
            !prevRec ||
            prevRec.resolvedHostPath !== record.resolvedHostPath ||
            prevRec.workspaceDir !== record.workspaceDir ||
            prevRec.originAppId !== record.originAppId ||
            prevRec.sessionTitle !== record.sessionTitle ||
            prevRec.upstreamUnavailable !== record.upstreamUnavailable ||
            !previousManagedIds.has(id)
          ) {
            privateIndexChanged = true;
          }
          this.artifactRecordsById.set(id, record);
          this.catalogManagedArtifactIds.add(id);
        }

        const nextLibrary: LibraryItem[] = [];
        const emittedItems: LibraryItem[] = [];
        const seenNextIds = new Set<string>();

        for (const item of artifactResult.items) {
          seenNextIds.add(item.id);
          nextLibrary.push(item);
          const prev = existingLibraryById.get(item.id);
          if (!prev || !isLibraryItemEqual(prev, item)) {
            emittedItems.push(item);
          }
        }

        // Preserve non-catalog items (e.g., MiniApp deliverables registered directly with Core),
        // AND when pagination was incomplete/indexing/resumed, preserve previously synced catalog items
        // instead of silently pruning them.
        for (const existing of this.state.board.library) {
          if (seenNextIds.has(existing.id)) {
            continue;
          }
          if (allowPrune && previousManagedIds.has(existing.id)) {
            continue;
          }
          seenNextIds.add(existing.id);
          nextLibrary.push(existing);
        }

        const libraryChanged =
          emittedItems.length > 0 ||
          nextLibrary.length !== this.state.board.library.length;
        if (libraryChanged) {
          this.state.board.library = nextLibrary;
          stateDirty = true;
          this.statePersistPending = true;
          for (const changed of emittedItems) {
            this.events.emit({ type: 'library.added', item: changed });
          }
        }
        if (privateIndexChanged || libraryChanged) {
          this.persistPrivateArtifactIndex();
        }
      }

      const allowTaskArtifactPrune =
        artifactResult.supported &&
        !artifactResult.incomplete &&
        !artifactResult.indexing &&
        !artifactResult.resumedFromCursor;
      const projectedTaskIds = new Set<string>();
      const latestLibraryById = new Map<string, LibraryItem>();
      for (const lib of this.state.board.library) {
        latestLibraryById.set(lib.id, lib);
      }

      const reconcileTaskArtifacts = (
        taskId: string,
        existingRefs: readonly ArtifactRef[],
      ): readonly ArtifactRef[] => {
        const catalogRefs = artifactResult.artifactsByTaskId.get(taskId) ?? [];
        const catalogRefIds = new Set(catalogRefs.map((c) => c.id));
        const preservedRefs: ArtifactRef[] = [];
        for (const ref of existingRefs) {
          if (catalogRefIds.has(ref.id)) continue;
          // If this artifact was observed in the current pass under a DIFFERENT task (or no task),
          // drop it from this task immediately instead of leaving stale attribution.
          const observedInPass = artifactResult.recordsById.get(ref.id);
          if (observedInPass && observedInPass.item.taskId !== taskId) {
            continue;
          }
          const latestLib = latestLibraryById.get(ref.id);
          if (!latestLib) {
            if (!allowTaskArtifactPrune) {
              preservedRefs.push(ref);
            }
            continue;
          }
          if (
            allowTaskArtifactPrune &&
            this.catalogManagedArtifactIds.has(ref.id)
          ) {
            continue;
          }
          preservedRefs.push(toArtifactRef(latestLib));
        }
        return [...catalogRefs, ...preservedRefs];
      };

      for (const projectedTask of projection.tasks) {
        projectedTaskIds.add(projectedTask.id);
        let mergedTask = projectedTask;
        if (artifactResult.supported) {
          const existing = this.state.board.tasks.find(
            (t) => t.id === projectedTask.id,
          );
          mergedTask = {
            ...projectedTask,
            artifacts: reconcileTaskArtifacts(
              projectedTask.id,
              existing?.artifacts ?? [],
            ),
          };
        }
        if (this.upsertTask(mergedTask, { persist: false })) {
          stateDirty = true;
        }
      }

      // Reconcile artifact refs across ALL existing historical tasks not in this projection pass
      // (including tasks that currently have 0 artifacts) so reappearing, reassigned, updated, or
      // deleted catalog items always stay consistent on historical task cards.
      if (artifactResult.supported) {
        for (const existingTask of [...this.state.board.tasks]) {
          if (projectedTaskIds.has(existingTask.id)) {
            continue;
          }
          const reconciledRefs = reconcileTaskArtifacts(
            existingTask.id,
            existingTask.artifacts,
          );
          const nextTask: Task = { ...existingTask, artifacts: reconciledRefs };
          if (this.upsertTask(nextTask, { persist: false })) {
            stateDirty = true;
          }
        }
      }

      this.syncNativeBunnyOccupancyMirror();

      const hasBoardOpenTasks = this.state.board.tasks.some(
        (t) =>
          !t.stateUnknown &&
          (t.state === 'running' ||
            t.state === 'queued' ||
            t.state === 'waiting'),
      );
      if (
        !this.isConversationBusy(BUNNY_CONVERSATION_ID) &&
        !this.hasPendingCardsForConversation({ kind: 'bunny' })
      ) {
        if (hasBoardOpenTasks && this.state.bunny.status.state === 'idle') {
          this.setConversationStatus({ kind: 'bunny' }, BACKGROUND_STATUS, {
            persist: false,
          });
          stateDirty = true;
        } else if (
          !hasBoardOpenTasks &&
          this.state.bunny.status.state === 'background'
        ) {
          this.setConversationStatus({ kind: 'bunny' }, IDLE_STATUS, {
            persist: false,
          });
          stateDirty = true;
        }
      }
    } catch (error) {
      loopError = error;
      hasLoopError = true;
    } finally {
      if (stateDirty || this.statePersistPending) {
        try {
          this.persistState();
        } catch (error) {
          persistError = error;
          hasPersistError = true;
        }
      }
    }

    if (hasLoopError) {
      throw loopError;
    }
    if (hasPersistError) {
      throw persistError;
    }
    return { synced: true, hasOpenTasks: liveOpenTasks };
  }

  private upsertTask(
    task: Task,
    options?: { readonly persist?: boolean },
  ): boolean {
    const idx = this.state.board.tasks.findIndex((t) => t.id === task.id);
    const existing = idx >= 0 ? this.state.board.tasks[idx] : undefined;
    if (existing) {
      if (isTaskRecordEqual(existing, task)) {
        if (options?.persist !== false && this.statePersistPending) {
          this.persistState();
        }
        return false;
      }
      this.state.board.tasks[idx] = task;
    } else {
      this.state.board.tasks.unshift(task);
    }
    this.knownTaskSessionIds.add(task.id);
    if (task.sessionId) this.knownTaskSessionIds.add(task.sessionId);
    if (task.spaceId && task.spaceName) {
      this.spaceNamesById.set(task.spaceId, task.spaceName);
    }
    for (const child of task.childSessions ?? []) {
      this.knownChildSessionIds.add(child.sessionId);
      this.childToTaskId.set(child.sessionId, task.id);
    }
    this.statePersistPending = true;
    if (options?.persist !== false) {
      this.persistState();
    }
    this.events.emit({
      type: 'task.changed',
      task: this.projectTaskForClient(task),
    });
    return true;
  }

  private async resolveVisibleConversationSessionContext(
    rawConversationId: string,
  ): Promise<
    | {
        readonly conversationId: ConversationId;
        readonly sessionId: string;
        readonly workspaceDir?: string;
        readonly agentName?: string;
      }
    | undefined
  > {
    const trimmed = rawConversationId.trim();
    if (!trimmed || trimmed.startsWith('miniapp:')) return undefined;
    if (trimmed === 'bunny') {
      if (!this.runtimeHost && this.runtimeMode !== 'offline') {
        await this.ensureLiveRuntime();
      }
      if (!this.bunnyMainSessionId) return undefined;
      let workspaceDir = this.defaultWorkspaceDir;
      if (this.runtimeHost) {
        const info = await this.runtimeHost.cliService
          .getSession({ id: this.bunnyMainSessionId })
          .catch(() => undefined);
        if (info?.session?.workspaceDir)
          workspaceDir = info.session.workspaceDir;
      }
      return {
        conversationId: 'bunny',
        sessionId: this.bunnyMainSessionId,
        agentName: this.bunnyAgentName ?? 'bunny',
        ...(workspaceDir ? { workspaceDir } : {}),
      };
    }

    const visible = this.cliChat.resolveVisibleSessionForExtensions(trimmed);
    if (!visible) return undefined;
    const host = this.runtimeHost ?? (await this.ensureLiveRuntime());
    if (!host) {
      throw new HttpError(
        503,
        'RUNTIME_UNAVAILABLE',
        'Live runtime is unavailable.',
      );
    }
    let info: Awaited<ReturnType<typeof host.cliService.getSession>>;
    try {
      info = await host.cliService.getSession({ id: visible.runtimeSessionId });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/not found/iu.test(msg)) {
        return undefined;
      }
      throw new HttpError(
        502,
        'SESSION_LOOKUP_FAILED',
        `Failed to verify session visibility: ${msg}`,
      );
    }
    if (
      !info?.session ||
      !this.cliChat.isVisibleSessionRecord(
        info.session as unknown as Record<string, unknown>,
      )
    ) {
      return undefined;
    }
    const workspaceDir = info.session.workspaceDir || this.defaultWorkspaceDir;
    const agentName = info.session.agentName || this.bunnyAgentName || 'bunny';
    return {
      conversationId: visible.handle,
      sessionId: visible.runtimeSessionId,
      agentName,
      ...(workspaceDir ? { workspaceDir } : {}),
    };
  }

  private removeMiniAppFromBoard(
    appId: string,
    options?: { readonly persist?: boolean },
  ): boolean {
    const trimmedId = appId.trim();
    if (!trimmedId) return false;
    this.miniAppGateway.revokeApp(trimmedId);
    this.miniAppAgentGateway.cancelProcessRuns(trimmedId);
    this.activeMiniAppGenerations.delete(trimmedId);
    this.miniAppSurfaceWindows.delete(trimmedId);
    this.miniAppAgentAccess.delete(trimmedId);
    this.miniAppAgentConcurrency.delete(trimmedId);
    this.activeMiniAppArtifacts.delete(trimmedId);
    const removed = this.state.board.miniapps.find(
      (item) => item.id === trimmedId,
    );
    if (removed) {
      this.state.board.miniapps = this.state.board.miniapps.filter(
        (item) => item.id !== trimmedId,
      );
      this.miniAppCatalogVersion += 1;
      this.recomputeArtifactsMiniAppOpenability({ persist: false });
      this.statePersistPending = true;
      if (options?.persist !== false) {
        this.persistState();
      }
      this.events.emit({
        type: 'miniapp.changed',
        app: { ...removed, state: 'stopped' },
      });
    }
    this.miniAppPresenter.notifyClose(trimmedId);
    return Boolean(removed);
  }

  private upsertMiniAppRecordInternal(
    app: MiniApp,
    options?: { readonly persist?: boolean },
  ): {
    readonly app: MiniApp;
    readonly stateChanged: boolean;
  } {
    const idx = this.state.board.miniapps.findIndex((a) => a.id === app.id);
    const existing = idx >= 0 ? this.state.board.miniapps[idx] : undefined;
    const merged: MiniApp = existing ? { ...existing, ...app } : { ...app };
    const stateChanged = !existing || !isMiniAppEqual(existing, merged);

    if (stateChanged) {
      if (idx >= 0) {
        this.state.board.miniapps[idx] = merged;
      } else {
        this.state.board.miniapps.push(merged);
        this.recomputeArtifactsMiniAppOpenability({ persist: false });
      }
      this.miniAppCatalogVersion += 1;
      this.statePersistPending = true;
    }

    if (
      (stateChanged || this.statePersistPending) &&
      options?.persist !== false
    ) {
      this.persistState();
    }

    return {
      app: stateChanged || !existing ? merged : existing,
      stateChanged,
    };
  }

  private upsertMiniAppRecord(
    app: MiniApp,
    options?: { readonly persist?: boolean },
  ): MiniApp {
    return this.upsertMiniAppRecordInternal(app, options).app;
  }

  private async ensureMiniAppDetailAgentRegistered(
    host: TinyBunnyRuntimeHost,
    appId: string,
  ): Promise<string> {
    const agentName = normalizeAppDetailAgentName(appId);
    const agentFile = path.join(this.dataDir, 'agents', agentName, 'agent.md');
    if (existsSync(agentFile)) {
      return agentName;
    }
    await this.syncAppDetailsWithSettings(host, {
      ensureAppId: appId,
      force: true,
    });
    return agentName;
  }

  /**
   * Creates a candidate hidden runtime session WITHOUT publishing it to `miniAppRuntimeSessions`.
   * Call `commitMiniAppHiddenSession(appId, binding)` once durable state/archive commit succeeds.
   */
  private async createCandidateMiniAppHiddenSession(
    host: TinyBunnyRuntimeHost,
    appId: string,
    segmentId: string,
  ): Promise<{
    readonly binding: MiniAppHiddenRuntimeSession;
    readonly pinnedProjectId: string | null;
  }> {
    const agentName = await this.ensureMiniAppDetailAgentRegistered(
      host,
      appId,
    );
    const { workspaceDir, isDefaultWorkspace } =
      this.resolveEffectiveChatWorkspace();
    const pinnedProjectId = isDefaultWorkspace
      ? null
      : this.resolveWorkspaceDirToProjectId(workspaceDir);

    let runtimeSessionId: string | undefined;
    if (this.runtimeLifecycleBridgeOverride?.createHiddenSession) {
      const created =
        await this.runtimeLifecycleBridgeOverride.createHiddenSession({
          appId,
          agentName,
          workspaceDir,
        });
      runtimeSessionId = created.sessionId?.trim();
    } else {
      const appRecord = this.state.board.miniapps.find((a) => a.id === appId);
      const created = await host.cliService.createSession({
        name: agentName,
        workspaceDir,
        visibility: 'hidden',
        title: `${appRecord?.name || appId} (${segmentId})`,
      });
      runtimeSessionId = created.sessionId?.trim();
    }

    if (!runtimeSessionId) {
      throw new Error(
        `Runtime did not return a hidden sessionId for MiniApp "${appId}".`,
      );
    }

    const roles = this.settings.getSettings().models.roles;
    const detailRoleRef = roles.detail.inheritWorker
      ? roles.worker
      : roles.detail.model;
    const effectiveDetailModel =
      this.resolveEffectiveRunnableModelRef(detailRoleRef);
    if (this.isModelRefDirectlyRunnable(effectiveDetailModel)) {
      await host.cliService
        .selectModel({
          providerId: effectiveDetailModel.providerId,
          modelId: effectiveDetailModel.modelId,
          sessionId: runtimeSessionId,
        })
        .catch(() => undefined);
    }

    return {
      binding: {
        runtimeSessionId,
        segmentId,
        agentName,
      },
      pinnedProjectId,
    };
  }

  /**
   * Ensures a dedicated hidden runtime session (`agent: app-<id>`, `visibility: 'hidden'`)
   * exists for the given MiniApp detail conversation segment. Persisted across restarts and
   * runtime reloads, singleflight-guarded per appId, and never shares Bunny's main session.
   */
  async ensureMiniAppHiddenRuntimeSession(
    appId: string,
    expectedSegmentId?: string,
    excludeMessageId?: string,
  ): Promise<MiniAppHiddenRuntimeSession | undefined> {
    const host = await this.ensureLiveRuntime();
    if (!host) return undefined;
    const detail = this.ensureMiniAppDetail(appId);
    const targetSegmentId = expectedSegmentId ?? detail.segmentId;

    const existing = this.miniAppRuntimeSessions.get(appId);
    if (existing && existing.segmentId === targetSegmentId) {
      if (this.verifiedLiveSessionIds.has(existing.runtimeSessionId)) {
        return existing;
      }
      // Verify persisted binding still exists in the active runtime host after restart/reload.
      // Distinguish transient errors (rethrow & keep binding for retry) from confirmed missing sessions.
      try {
        const inspected = await host.cliService.getSession({
          id: existing.runtimeSessionId,
        });
        if (inspected?.session?.sessionId === existing.runtimeSessionId) {
          this.verifiedLiveSessionIds.add(existing.runtimeSessionId);
          return existing;
        }
      } catch (error) {
        if (!isConfirmedSessionNotFoundError(error)) {
          throw error;
        }
        // Confirmed missing upstream session; fall through to create & commit a fresh hidden session.
      }
    }

    const inflightKey = `${appId}::${targetSegmentId}`;
    const inflight = this.pendingMiniAppSessionCreates.get(inflightKey);
    if (inflight) return inflight;

    const createPromise = (async () => {
      const { binding: candidateBase, pinnedProjectId } =
        await this.createCandidateMiniAppHiddenSession(
          host,
          appId,
          targetSegmentId,
        );
      const currentDetail = this.ensureMiniAppDetail(appId);
      const needsReplay =
        currentDetail.segmentId === targetSegmentId &&
        hasReplayableSegmentHistory(currentDetail.messages, excludeMessageId);
      const candidate: MiniAppHiddenRuntimeSession = needsReplay
        ? { ...candidateBase, needsContextReplay: true }
        : candidateBase;
      if (
        this.currentSegmentId({ kind: 'miniapp', appId }) === targetSegmentId
      ) {
        if (getOwn(this.state.miniAppSegmentProjectIds, appId) === undefined) {
          this.state.miniAppSegmentProjectIds[appId] = pinnedProjectId;
          this.persistState();
        }
        this.commitMiniAppHiddenSession(appId, candidate);
      }
      return candidate;
    })().finally(() => {
      if (
        this.pendingMiniAppSessionCreates.get(inflightKey) === createPromise
      ) {
        this.pendingMiniAppSessionCreates.delete(inflightKey);
      }
    });

    this.pendingMiniAppSessionCreates.set(inflightKey, createPromise);
    return createPromise;
  }

  private ensureMiniAppDetail(appId: string): DetailState {
    if (FORBIDDEN_APP_KEYS.has(appId)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Invalid MiniApp appId "${appId}".`,
      );
    }
    const existing = getOwn(this.state.details, appId);
    if (existing) {
      if (!existing.conversationId) {
        const patched: DetailState = {
          ...existing,
          conversationId: toMiniAppConversationId(appId),
        };
        this.state.details[appId] = patched;
        return patched;
      }
      return existing;
    }

    const app = this.state.board.miniapps.find((item) => item.id === appId);
    const displayName = app?.name ?? appId;
    const segSeq = (getOwn(this.state.miniAppSegmentSeq, appId) ?? 0) + 1;
    this.state.miniAppSegmentSeq[appId] = segSeq;

    const detail: DetailState = {
      conversationId: toMiniAppConversationId(appId),
      source: { kind: 'miniapp', appId },
      sessionId: `miniapp-${appId}-session`,
      segmentId: `miniapp-${appId}-seg-${segSeq}`,
      status: { ...IDLE_STATUS },
      plugins: [
        {
          id: appId,
          name: displayName,
          own: true,
          active: true,
          selected: true,
        },
      ],
      messages: [],
    };
    const nowMs = Date.now();
    this.state.details[appId] = detail;
    if (!getOwn(this.state.miniAppSessionTimestamps, appId)) {
      this.state.miniAppSessionTimestamps[appId] = {
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
    }
    this.persistState();
    return detail;
  }

  private getConversationStatus(source: Conversation): AgentStatus {
    if (source.kind === 'bunny') return this.state.bunny.status;
    return this.state.details[source.appId]?.status ?? IDLE_STATUS;
  }

  private restoreStatusAfterExternalWakeExit(
    resolved: ReturnType<
      TinyBunnyCoreEngine['resolveConversationByRuntimeSessionId']
    >,
    matchedWake:
      | {
          readonly turnId: string;
          readonly segmentId: string;
          readonly priorStatus: AgentStatus;
        }
      | undefined,
  ): void {
    if (this.closed || !resolved || !matchedWake) return;
    if (this.isConversationBusy(resolved.turnKey)) {
      const activeRuntimeSessionId =
        this.getActiveRuntimeSessionForConversation(resolved.source)?.sessionId;
      if (
        this.activeTurnControllers.has(resolved.turnKey) &&
        !(
          activeRuntimeSessionId &&
          this.activeRuntimeTurnBySession.has(activeRuntimeSessionId)
        )
      ) {
        this.deferredExternalWakeRestoreByTurnKey.set(resolved.turnKey, {
          resolved,
          wake: matchedWake,
        });
      }
      return;
    }
    this.deferredExternalWakeRestoreByTurnKey.delete(resolved.turnKey);
    if (this.currentSegmentId(resolved.source) !== matchedWake.segmentId)
      return;
    if (this.getConversationStatus(resolved.source).state !== 'working') return;
    if (this.hasPendingCardsForConversation(resolved.source)) {
      this.setConversationStatus(resolved.source, WAITING_STATUS);
      return;
    }
    if (
      matchedWake.priorStatus.state === 'failed' ||
      matchedWake.priorStatus.state === 'stopped'
    ) {
      this.setConversationStatus(resolved.source, matchedWake.priorStatus);
      return;
    }
    this.refreshStatusAfterCardChange(resolved.source);
  }

  private flushDeferredExternalWakeRestore(turnKey: string): void {
    const deferred = this.deferredExternalWakeRestoreByTurnKey.get(turnKey);
    if (!deferred) return;
    this.deferredExternalWakeRestoreByTurnKey.delete(turnKey);
    this.restoreStatusAfterExternalWakeExit(deferred.resolved, deferred.wake);
  }

  private setConversationStatus(
    source: Conversation,
    status: AgentStatus,
    options?: { readonly persist?: boolean },
  ): void {
    if (source.kind === 'bunny') {
      this.state.bunny = {
        ...this.state.bunny,
        status: { ...status },
      };
    } else {
      const detail = this.ensureMiniAppDetail(source.appId);
      this.state.details[source.appId] = {
        ...detail,
        status: { ...status },
      };
    }
    this.statePersistPending = true;
    if (options?.persist !== false) {
      this.persistState();
    }
    this.events.emit({ type: 'status.changed', source, status: { ...status } });
  }

  private appendConversationMessage(
    source: Conversation,
    message: ChatMessage,
    options?: { readonly persist?: boolean; readonly emit?: boolean },
  ): void {
    const shouldPersist = options?.persist !== false;
    const shouldEmit = options?.emit !== false;
    if (source.kind === 'bunny') {
      const messages = [...this.state.bunny.messages];
      const existingIdx = messages.findIndex((m) => m.id === message.id);
      if (existingIdx >= 0) {
        messages[existingIdx] = message;
      } else {
        messages.push(message);
      }
      this.state.bunny = { ...this.state.bunny, messages };
      this.state.bunnyUpdatedAtMs = Date.now();
      this.statePersistPending = true;
      if (shouldPersist) {
        this.persistState();
      }
      if (shouldEmit) {
        this.events.emit({
          type: 'message.upsert',
          source,
          segmentId: this.state.bunny.segmentId,
          message,
        });
      }
    } else {
      const detail = this.ensureMiniAppDetail(source.appId);
      const messages = [...detail.messages];
      const existingIdx = messages.findIndex((m) => m.id === message.id);
      if (existingIdx >= 0) {
        messages[existingIdx] = message;
      } else {
        messages.push(message);
      }
      this.state.details[source.appId] = { ...detail, messages };
      const nowMs = Date.now();
      const prevTs = this.state.miniAppSessionTimestamps[source.appId];
      this.state.miniAppSessionTimestamps[source.appId] = {
        createdAtMs: prevTs?.createdAtMs ?? nowMs,
        updatedAtMs: nowMs,
      };
      this.statePersistPending = true;
      if (shouldPersist) {
        this.persistState();
      }
      if (shouldEmit) {
        this.events.emit({
          type: 'message.upsert',
          source,
          segmentId: detail.segmentId,
          message,
        });
      }
    }
  }

  private resolveExposedSegmentProjectId(
    source: Conversation,
  ): string | undefined {
    if (source.kind === 'bunny') {
      if (this.state.bunnySegmentProjectId !== undefined) {
        return this.state.bunnySegmentProjectId ?? undefined;
      }
      return this.resolveHistoryProjectId();
    }
    const pinned = getOwn(this.state.miniAppSegmentProjectIds, source.appId);
    if (pinned !== undefined) {
      return pinned ?? undefined;
    }
    return this.resolveHistoryProjectId();
  }

  getSnapshot(): CoreSnapshot {
    const bunnyProjectId = this.resolveExposedSegmentProjectId({
      kind: 'bunny',
    });
    const state: ShellState = {
      mode: { ...this.state.mode },
      bunny: {
        conversationId: BUNNY_CONVERSATION_ID,
        source: { kind: 'bunny' },
        segmentId: this.state.bunny.segmentId,
        ...(bunnyProjectId ? { projectId: bunnyProjectId } : {}),
        status: { ...this.state.bunny.status },
        messages: [...this.state.bunny.messages],
      },
      board: {
        tasks: this.state.board.tasks.map((t) => this.projectTaskForClient(t)),
        library: [...this.state.board.library],
        miniapps: [...this.state.board.miniapps],
      },
      details: Object.fromEntries(
        Object.entries(this.state.details).map(([key, detail]) => {
          const draft = this.miniAppGateway.getDraft(key);
          const detailProjectId = this.resolveExposedSegmentProjectId({
            kind: 'miniapp',
            appId: key,
          });
          const activeArtifact = this.getValidActiveMiniAppArtifact(key);
          return [
            key,
            {
              ...detail,
              conversationId: toMiniAppConversationId(key),
              ...(detailProjectId ? { projectId: detailProjectId } : {}),
              status: { ...detail.status },
              plugins: detail.plugins.map((p) => ({ ...p })),
              messages: [...detail.messages],
              ...(draft ? { draft } : {}),
              ...(activeArtifact ? { activeArtifact } : {}),
            },
          ];
        }),
      ),
      cards: [...this.state.cards],
      notices: [...this.state.notices],
      settings: this.getSettings(),
    };
    return {
      state,
      cursor: this.events.currentCursor(),
    };
  }

  listTasks(): readonly Task[] {
    return this.state.board.tasks.map((t) => this.projectTaskForClient(t));
  }

  isBoardProjectionIncomplete(): boolean {
    return this.boardProjectionIncomplete;
  }

  private getValidActiveMiniAppArtifact(
    appId: string,
  ): ActiveMiniAppArtifact | undefined {
    const active = this.activeMiniAppArtifacts.get(appId);
    if (!active) return undefined;
    const item = this.state.board.library.find(
      (entry) => entry.id === active.artifactId,
    );
    if (item?.fileStatus !== 'available') {
      this.activeMiniAppArtifacts.delete(appId);
      return undefined;
    }
    return active;
  }

  private resolveOwnedAttachments(
    refs: readonly AttachmentRef[],
  ): readonly ResolvedAttachment[] {
    return this.attachments.resolveOwned(refs, {
      ...(this.pinnedManagedWorkspaceDir
        ? { allowedManagedWorkspaceDir: this.pinnedManagedWorkspaceDir }
        : {}),
      isArtifactPathAuthorized: (realPath) =>
        verifyLocalFileBoundary(
          realPath,
          undefined,
          this.getAuthorizedFolderPaths(),
          this.workspaceAliases,
        ).fileStatus === 'available',
    });
  }

  listLibrary(): readonly LibraryItem[] {
    return [...this.state.board.library];
  }

  listArtifacts(filter?: {
    readonly spaceId?: string;
    readonly sessionId?: string;
    readonly role?: ArtifactRole;
  }): {
    readonly items: readonly LibraryItem[];
    readonly supported: boolean;
    readonly incomplete: boolean;
    readonly indexing: boolean;
    readonly indexErrorCount: number;
    readonly unsupportedReason?: string;
  } {
    let items = [...this.state.board.library];
    const spaceId = filter?.spaceId?.trim();
    const sessionId = filter?.sessionId?.trim();
    const role = filter?.role;
    if (spaceId) {
      items = items.filter((item) => item.spaceId === spaceId);
    }
    if (sessionId) {
      items = items.filter(
        (item) => item.sessionId === sessionId || item.taskId === sessionId,
      );
    }
    if (role) {
      items = items.filter((item) => (item.role ?? 'deliverable') === role);
    }
    return {
      items,
      supported: this.artifactCatalogStatus.supported,
      incomplete: this.artifactCatalogStatus.incomplete,
      indexing: this.artifactCatalogStatus.indexing,
      indexErrorCount: this.artifactCatalogStatus.indexErrorCount,
      ...(this.artifactCatalogStatus.unsupportedReason
        ? { unsupportedReason: this.artifactCatalogStatus.unsupportedReason }
        : {}),
    };
  }

  openArtifact(
    artifactId: string,
    preferredMode?: 'miniapp' | 'system' | 'link',
    options?: { readonly resolveSystemPath?: boolean },
  ): AuthorizedArtifactOpenResult {
    const trimmed = artifactId.trim();
    const record = this.artifactRecordsById.get(trimmed);
    const fallbackLibraryItem = this.state.board.library.find(
      (item) => item.id === trimmed,
    );
    try {
      const opened = resolveAuthorizedArtifactOpen({
        artifactId: trimmed,
        ...(record ? { record } : {}),
        ...(fallbackLibraryItem ? { fallbackLibraryItem } : {}),
        ...(preferredMode ? { preferredMode } : {}),
        ...(options?.resolveSystemPath ? { resolveSystemPath: true } : {}),
        miniapps: this.state.board.miniapps,
        authorizedFolderPaths: this.getAuthorizedFolderPaths(),
        workspaceAliases: this.workspaceAliases,
        registerArtifactAttachment: (verifiedRealPath, title) => {
          try {
            return this.attachments.registerArtifactFile(verifiedRealPath, {
              ...(this.pinnedManagedWorkspaceDir
                ? { allowedManagedWorkspaceDir: this.pinnedManagedWorkspaceDir }
                : {}),
              displayName: title,
            });
          } catch (error) {
            if (
              error instanceof HttpError &&
              error.code === 'ATTACHMENT_TOO_LARGE'
            ) {
              return undefined;
            }
            throw error;
          }
        },
      });
      if (
        fallbackLibraryItem &&
        fallbackLibraryItem.fileStatus !== 'available'
      ) {
        this.updateArtifactStatusInState(trimmed, 'available', undefined);
      }
      if (opened.mode === 'miniapp') {
        this.activeMiniAppArtifacts.set(opened.appId, {
          artifactId: opened.artifactId,
          title: opened.title,
          kind: opened.kind ?? 'file',
          ...(opened.spaceId ? { spaceId: opened.spaceId } : {}),
          ...(opened.spaceName ? { spaceName: opened.spaceName } : {}),
          ...(opened.attachment ? { attachment: opened.attachment } : {}),
        });
      }
      return opened;
    } catch (error) {
      if (
        error instanceof HttpError &&
        (error.code === 'ARTIFACT_MISSING' ||
          error.code === 'ARTIFACT_UNAUTHORIZED') &&
        fallbackLibraryItem
      ) {
        const nextStatus =
          error.code === 'ARTIFACT_MISSING' ? 'missing' : 'unavailable';
        this.updateArtifactStatusInState(trimmed, nextStatus, error.message);
      }
      throw error;
    }
  }

  registerMiniAppArtifact(input: {
    readonly id: string;
    readonly appId: string;
    readonly title: string;
    readonly summary?: string;
    readonly pathOrUrl: string;
    readonly workspaceDir?: string;
    readonly sessionId?: string;
    readonly spaceId?: string;
    readonly spaceName?: string;
    readonly role?: ArtifactRole;
  }): LibraryItem {
    const record = buildVerifiedMiniAppArtifact({
      ...input,
      authorizedFolderPaths: this.getAuthorizedFolderPaths(),
      workspaceAliases: this.workspaceAliases,
    });
    this.artifactRecordsById.set(record.item.id, record);
    this.catalogManagedArtifactIds.delete(record.item.id);
    this.persistPrivateArtifactIndex();
    this.addLibraryItem(record.item);
    return record.item;
  }

  getSessionAccess(targetId: string): SessionAccessDecision {
    return evaluateSessionAccess(targetId, this.buildSessionAccessContext());
  }

  async listMiniApps(): Promise<readonly MiniApp[]> {
    if (this.runtimeMode !== 'offline') {
      if (this.runtimeHost) {
        await this.syncMiniAppsFromLiveRuntime(this.runtimeHost).catch(
          () => undefined,
        );
      } else if (this.hasInstalledLocalMiniApps()) {
        const host = await this.ensureLiveRuntime();
        if (host) {
          await this.syncMiniAppsFromLiveRuntime(host).catch(() => undefined);
        }
      }
    }
    return [...this.state.board.miniapps];
  }

  getMiniAppDetail(appId: string): DetailState {
    const detail = this.ensureMiniAppDetail(appId);
    const draft = this.miniAppGateway.getDraft(appId);
    const detailProjectId = this.resolveExposedSegmentProjectId({
      kind: 'miniapp',
      appId,
    });
    const activeArtifact = this.getValidActiveMiniAppArtifact(appId);
    return {
      ...detail,
      conversationId: toMiniAppConversationId(appId),
      ...(detailProjectId ? { projectId: detailProjectId } : {}),
      status: { ...detail.status },
      plugins: detail.plugins.map((p) => ({ ...p })),
      messages: [...detail.messages],
      ...(draft ? { draft } : {}),
      ...(activeArtifact ? { activeArtifact } : {}),
    };
  }

  searchHistory(
    query: string,
    options?: HistorySearchOptions,
  ): readonly HistoryEntry[] {
    return this.history.search(query, options);
  }

  queryHistory(
    query: string,
    options?: HistorySearchOptions,
  ): HistorySearchPage {
    return this.history.searchPage(query, options);
  }

  locateHistoryEntry(
    entryId: string,
    contextRadius?: number,
  ): HistoryEntryContext | undefined {
    return this.history.locateEntry(
      entryId,
      contextRadius !== undefined ? { contextRadius } : undefined,
    );
  }

  private collectReconstructableHistoryEntryIds(): Set<string> {
    const ids = new Set<string>();
    const collectSegment = (
      segmentId: string,
      messages: readonly ChatMessage[],
    ) => {
      for (const msg of messages) {
        ids.add(`hist-${segmentId}-${msg.id}`);
        if (msg.kind === 'user') {
          ids.add(`hist-${segmentId}-${msg.id}-term`);
        }
      }
    };
    collectSegment(this.state.bunny.segmentId, this.state.bunny.messages);
    for (const detail of Object.values(this.state.details)) {
      if (detail) {
        collectSegment(detail.segmentId, detail.messages);
      }
    }
    for (const pendingId of this.pendingHistoryRetryEntries.keys()) {
      ids.add(pendingId);
    }
    return ids;
  }

  private trimDeletedHistoryEntryIdsPreservingActive(): void {
    if (this.deletedHistoryEntryIds.size <= MAX_DELETED_HISTORY_ENTRY_IDS)
      return;
    const reconstructable = this.collectReconstructableHistoryEntryIds();
    for (const id of [...this.deletedHistoryEntryIds]) {
      if (this.deletedHistoryEntryIds.size <= MAX_DELETED_HISTORY_ENTRY_IDS)
        break;
      if (!reconstructable.has(id)) {
        this.deletedHistoryEntryIds.delete(id);
      }
    }
  }

  async deleteHistoryEntry(entryId: string): Promise<number> {
    const trimmed = entryId.trim();
    if (!trimmed) {
      return 0;
    }
    let stateChanged = false;
    if (this.pendingHistoryRetryEntries.delete(trimmed)) {
      this.state.pendingHistoryEntries = [
        ...this.pendingHistoryRetryEntries.values(),
      ];
      stateChanged = true;
    }
    if (!this.deletedHistoryEntryIds.has(trimmed)) {
      this.deletedHistoryEntryIds.add(trimmed);
      this.trimDeletedHistoryEntryIdsPreservingActive();
      this.state.deletedHistoryEntryIds = [...this.deletedHistoryEntryIds];
      stateChanged = true;
    }
    if (stateChanged) {
      this.persistState();
    }
    return this.history.deleteEntries([trimmed]);
  }

  private canonicalizePathKey(dirPath: string): string {
    const resolved = path.resolve(dirPath.trim());
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  private resolveWorkspaceDirToProjectId(workspaceDir: string): string {
    const canonical = this.canonicalizePathKey(workspaceDir);
    const granted = this.settings.getSettings().files.folders;
    for (const grant of granted) {
      const grantPath = this.settings.getFolderPath(grant.folder.id);
      if (
        grantPath?.trim() &&
        this.canonicalizePathKey(grantPath) === canonical
      ) {
        const grantId = grant.folder.id?.trim();
        if (grantId) return grantId;
      }
    }
    const digest = createHash('sha256')
      .update(canonical)
      .digest('hex')
      .slice(0, 12);
    return `proj-${digest}`;
  }

  /**
   * Resolves the stable projectId aligned strictly with `resolveEffectiveChatWorkspace()`:
   * explicit turn folders -> `defaultWorkspaceDir` -> first resolvable granted folder ->
   * `undefined` (for the isolated fallback `<dataDir>/workspace`, never attributing an
   * unattached session to an unrelated granted folder).
   */
  private resolveHistoryProjectId(
    folders?: readonly FolderRef[],
  ): string | undefined {
    if (folders && folders.length > 0) {
      const explicitFolderId = folders[0]?.id?.trim();
      if (explicitFolderId) return explicitFolderId;
    }
    const { workspaceDir, isDefaultWorkspace } =
      this.resolveEffectiveChatWorkspace();
    if (isDefaultWorkspace) {
      return undefined;
    }
    return this.resolveWorkspaceDirToProjectId(workspaceDir);
  }

  /**
   * Returns the segment's pinned projectId, pinning it once from the active workspace
   * (`defaultWorkspaceDir` or first resolvable granted folder, never overridden by a single
   * turn's ad-hoc `@folder` attachment) so all turns and background reports in the segment
   * stay under one stable project attribution.
   */
  private getOrPinSegmentProjectId(
    source: Conversation,
    options?: { readonly persist?: boolean },
  ): string | undefined {
    if (source.kind === 'bunny') {
      if (this.state.bunnySegmentProjectId !== undefined) {
        return this.state.bunnySegmentProjectId ?? undefined;
      }
      const resolved = this.resolveHistoryProjectId();
      // Explicitly pin `null` when bound to the isolated default workspace so later folder
      // grants NEVER hijack an already-running segment into an unrelated project!
      this.state.bunnySegmentProjectId = resolved ?? null;
      if (options?.persist) {
        this.persistState();
      }
      return resolved;
    }
    const existing = getOwn(this.state.miniAppSegmentProjectIds, source.appId);
    if (existing !== undefined) {
      return existing ?? undefined;
    }
    const resolved = this.resolveHistoryProjectId();
    this.state.miniAppSegmentProjectIds[source.appId] = resolved ?? null;
    if (options?.persist) {
      this.persistState();
    }
    return resolved;
  }

  private resolvePublicHistorySessionId(
    source: Conversation,
  ): string | undefined {
    if (source.kind === 'bunny') {
      return this.bunnyMainSessionId?.trim() || undefined;
    }
    // Security invariant: NEVER leak hidden MiniApp runtime session IDs into Pure History;
    // always use the public detail sessionId locator.
    return this.state.details[source.appId]?.sessionId?.trim() || undefined;
  }

  private buildHistoryMetadata(
    source: Conversation,
    extras?: {
      readonly folders?: readonly FolderRef[];
      readonly projectId?: string;
      readonly projectIdPinned?: boolean;
      readonly sessionId?: string;
      readonly persistProjectPin?: boolean;
      readonly turnIdsByMessageId?: Readonly<Record<string, string>>;
      readonly taskIdsByMessageId?: Readonly<Record<string, string>>;
      readonly entryKindsByMessageId?: Readonly<
        Record<string, HistoryEntryKind>
      >;
    },
  ): PureHistoryExtractMetadata {
    const sessionId =
      extras?.sessionId?.trim() || this.resolvePublicHistorySessionId(source);
    const projectId = extras?.projectIdPinned
      ? extras.projectId?.trim() || undefined
      : extras?.projectId?.trim() ||
        this.getOrPinSegmentProjectId(source, {
          persist: extras?.persistProjectPin !== false,
        });
    return {
      ...(sessionId ? { sessionId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(extras?.turnIdsByMessageId
        ? { turnIdsByMessageId: extras.turnIdsByMessageId }
        : {}),
      ...(extras?.taskIdsByMessageId
        ? { taskIdsByMessageId: extras.taskIdsByMessageId }
        : {}),
      ...(extras?.entryKindsByMessageId
        ? { entryKindsByMessageId: extras.entryKindsByMessageId }
        : {}),
    };
  }

  private buildTurnIdsByMessageId(
    userMessageIds: Iterable<string>,
    turnId: string | undefined,
    extraMessageId?: string,
  ): Readonly<Record<string, string>> | undefined {
    const normalized = turnId?.trim();
    if (!normalized) return undefined;
    const map: Record<string, string> = {};
    for (const msgId of userMessageIds) {
      if (msgId) map[msgId] = normalized;
    }
    if (extraMessageId) {
      map[extraMessageId] = normalized;
    }
    return Object.keys(map).length > 0 ? map : undefined;
  }

  /**
   * Produces a fixed, allowlisted short Chinese failure summary for Pure History so arbitrary
   * exception messages, provider HTTP bodies, or tool diagnostics are never persisted to history.
   */
  private formatAllowlistedFailureHistorySummary(
    source: Conversation,
    error: unknown,
  ): string {
    const code = extractErrorCode(error).toLowerCase();
    const rawMsg = (
      error instanceof Error ? error.message : String(error)
    ).toLowerCase();
    if (
      rawMsg.includes('未配置可用的模型') ||
      rawMsg.includes('no_runnable_model') ||
      code === 'no_runnable_model'
    ) {
      return '本轮因未配置可用模型或凭据未能完成。';
    }
    if (
      code === 'unauthorized' ||
      code === 'forbidden' ||
      /\b(?:401|403)\b/u.test(rawMsg) ||
      rawMsg.includes('invalid api key') ||
      rawMsg.includes('authentication')
    ) {
      return '本轮因模型凭据无效或已失效未能完成。';
    }
    if (
      code === 'rate_limit' ||
      code === 'quota_exceeded' ||
      /\b429\b/u.test(rawMsg) ||
      rawMsg.includes('rate limit') ||
      rawMsg.includes('quota')
    ) {
      return '本轮因模型配额不足或触发限流未能完成。';
    }
    if (
      code === 'etimedout' ||
      code === 'econnrefused' ||
      code === 'econnreset' ||
      rawMsg.includes('timeout') ||
      rawMsg.includes('timed out') ||
      rawMsg.includes('network') ||
      rawMsg.includes('fetch failed')
    ) {
      return '本轮因网络连接异常或超时未能完成。';
    }
    if (
      rawMsg.includes('本地运行时不可用') ||
      rawMsg.includes('目标会话未就绪') ||
      rawMsg.includes('runtime_unavailable')
    ) {
      return '本轮因本地运行时暂不可用未能完成。';
    }
    return source.kind === 'bunny'
      ? '本轮处理失败，未能生成最终答复。'
      : '本轮施工处理失败，未能生成最终答复。';
  }

  /**
   * Synchronously stages validated allowlisted Pure History entries into both the in-memory
   * retry buffer and atomic `state.json` (`pendingHistoryEntries`) BEFORE async disk appends,
   * guaranteeing crash/exit durability for terminations, reports, taskIds, turnIds, and projectIds.
   */
  private stagePendingHistoryEntries(
    entries: readonly HistoryEntry[],
    options?: { readonly persist?: boolean },
  ): HistoryEntry[] {
    const staged: HistoryEntry[] = [];
    let dirty = false;
    const isNonReconstructable = (entry: HistoryEntry): boolean =>
      entry.entryKind === 'termination' || entry.entryKind === 'report';
    for (const candidate of entries) {
      const sanitized = sanitizeHistoryEntry(candidate);
      if (!sanitized || this.deletedHistoryEntryIds.has(sanitized.id)) continue;
      staged.push(sanitized);
      if (this.pendingHistoryRetryEntries.has(sanitized.id)) continue;
      if (this.pendingHistoryRetryEntries.size >= MAX_PENDING_HISTORY_ENTRIES) {
        if (isNonReconstructable(sanitized)) {
          for (const [
            existingId,
            existingEntry,
          ] of this.pendingHistoryRetryEntries.entries()) {
            if (!isNonReconstructable(existingEntry)) {
              this.pendingHistoryRetryEntries.delete(existingId);
              break;
            }
          }
          // Retain non-reconstructable termination/report records even when all 2,000 normal slots
          // are occupied by prior reports/terminations (bounded at 10,000 total).
          if (
            this.pendingHistoryRetryEntries.size <
            MAX_NON_RECONSTRUCTABLE_PENDING_HISTORY_ENTRIES
          ) {
            this.pendingHistoryRetryEntries.set(sanitized.id, sanitized);
            dirty = true;
          }
          continue;
        }
      }
      if (this.pendingHistoryRetryEntries.size < MAX_PENDING_HISTORY_ENTRIES) {
        this.pendingHistoryRetryEntries.set(sanitized.id, sanitized);
        dirty = true;
      }
    }
    if (dirty) {
      this.state.pendingHistoryEntries = [
        ...this.pendingHistoryRetryEntries.values(),
      ];
      this.statePersistPending = true;
      if (options?.persist !== false) {
        this.persistState();
      }
    }
    return staged;
  }

  private scheduleHistoryArchiveTask(task: () => Promise<void>): void {
    const promise = Promise.resolve()
      .then(task)
      .catch(() => undefined)
      .finally(() => {
        this.pendingHistoryArchives.delete(promise);
      });
    this.pendingHistoryArchives.add(promise);
  }

  private async archiveHistoryEntriesResilient(
    entries: readonly HistoryEntry[],
  ): Promise<void> {
    const stagedIncoming =
      entries.length > 0 ? this.stagePendingHistoryEntries(entries) : [];
    if (
      this.pendingHistoryRetryEntries.size === 0 &&
      stagedIncoming.length === 0
    )
      return;

    const combinedById = new Map<string, HistoryEntry>();
    let prunedDeleted = false;
    for (const [id, pending] of this.pendingHistoryRetryEntries.entries()) {
      if (this.deletedHistoryEntryIds.has(id)) {
        this.pendingHistoryRetryEntries.delete(id);
        prunedDeleted = true;
        continue;
      }
      combinedById.set(id, pending);
    }
    // Always merge freshly incoming entries into the write batch even if retry buffer hit capacity.
    for (const entry of stagedIncoming) {
      if (this.deletedHistoryEntryIds.has(entry.id)) continue;
      if (!combinedById.has(entry.id)) {
        combinedById.set(entry.id, entry);
      }
    }
    if (prunedDeleted) {
      this.state.pendingHistoryEntries = [
        ...this.pendingHistoryRetryEntries.values(),
      ];
      this.persistState();
    }
    const batch = [...combinedById.values()];
    if (batch.length === 0) return;

    try {
      await this.history.appendEntries(batch);
      let cleared = false;
      const concurrentlyDeletedIds: string[] = [];
      for (const entry of batch) {
        if (this.pendingHistoryRetryEntries.delete(entry.id)) {
          cleared = true;
        }
        if (this.deletedHistoryEntryIds.has(entry.id)) {
          concurrentlyDeletedIds.push(entry.id);
        }
      }
      if (cleared) {
        this.state.pendingHistoryEntries = [
          ...this.pendingHistoryRetryEntries.values(),
        ];
        this.persistState();
      }
      if (concurrentlyDeletedIds.length > 0) {
        await this.history
          .deleteEntries(concurrentlyDeletedIds)
          .catch(() => undefined);
      }
    } catch {
      // Ensure any non-reconstructable overflow entries from `batch` remain durably staged
      // across failed writes for automatic retry on the next archive, turn-over, shutdown, or restart.
      this.stagePendingHistoryEntries(batch);
    }
  }

  /**
   * Synchronously constructs and stages allowlisted user + termination entries for an interrupted
   * or stopped turn so callers can commit status + `pendingHistoryEntries` in ONE atomic `persistState()`.
   */
  private prepareAndStageInterruptedTurnEntries(
    ctx: {
      readonly source: Conversation;
      readonly userMessage: ChatMessage;
      readonly userMessageIds: ReadonlySet<string>;
      readonly userMessages: ReadonlyMap<string, ChatMessage>;
      readonly assistantId: string;
      readonly segmentId: string;
      readonly folders: readonly FolderRef[];
      readonly projectId?: string;
      readonly sessionId?: string;
      readonly turnId?: string;
      archivedSnapshotTaken: boolean;
      terminationArchived: boolean;
    },
    options: {
      readonly reason: 'aborted' | 'interrupted';
      readonly summary: string;
      readonly persist?: boolean;
    },
  ): HistoryEntry[] {
    if (ctx.terminationArchived) return [];
    const activeSegment =
      ctx.source.kind === 'bunny'
        ? this.state.bunny
        : this.state.details[ctx.source.appId];
    if (
      activeSegment &&
      activeSegment.segmentId === ctx.segmentId &&
      activeSegment.messages.some(
        (m) =>
          m.id === ctx.assistantId &&
          m.kind === 'assistant' &&
          m.phase === 'final',
      )
    ) {
      ctx.terminationArchived = true;
      ctx.archivedSnapshotTaken = true;
      return [];
    }
    ctx.terminationArchived = true;
    ctx.archivedSnapshotTaken = true;

    const admittedUsers: ChatMessage[] = [];
    for (const msgId of ctx.userMessageIds) {
      const msg = ctx.userMessages.get(msgId);
      if (msg) admittedUsers.push(msg);
    }
    if (admittedUsers.length === 0) {
      admittedUsers.push(ctx.userMessage);
    }
    const turnIdsByMessageId = this.buildTurnIdsByMessageId(
      ctx.userMessageIds,
      ctx.turnId,
    );
    const meta = this.buildHistoryMetadata(ctx.source, {
      folders: ctx.folders,
      projectIdPinned: true,
      ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
      ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      ...(turnIdsByMessageId ? { turnIdsByMessageId } : {}),
    });
    const extracted = extractPureHistoryEntries(
      ctx.source,
      ctx.segmentId,
      admittedUsers,
      meta,
    );
    const terminationEntry = createTerminationHistoryEntry({
      source: ctx.source,
      segmentId: ctx.segmentId,
      anchorId: ctx.userMessage.id,
      at: new Date().toISOString(),
      terminationReason: options.reason,
      summary: options.summary,
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      ...(meta.projectId ? { projectId: meta.projectId } : {}),
      ...(ctx.turnId ? { turnId: ctx.turnId } : {}),
    });
    const entries = terminationEntry
      ? [...extracted, terminationEntry]
      : extracted;
    this.stagePendingHistoryEntries(entries, {
      persist: options.persist !== false,
    });
    return entries;
  }

  private async archiveInterruptedTurnSnapshot(
    ctx: {
      readonly source: Conversation;
      readonly userMessage: ChatMessage;
      readonly userMessageIds: ReadonlySet<string>;
      readonly userMessages: ReadonlyMap<string, ChatMessage>;
      readonly assistantId: string;
      readonly segmentId: string;
      readonly folders: readonly FolderRef[];
      readonly projectId?: string;
      readonly sessionId?: string;
      readonly turnId?: string;
      archivedSnapshotTaken: boolean;
      terminationArchived: boolean;
    },
    options: {
      readonly reason: 'aborted' | 'interrupted';
      readonly summary: string;
    },
  ): Promise<void> {
    const entries = this.prepareAndStageInterruptedTurnEntries(ctx, {
      ...options,
      persist: true,
    });
    if (entries.length === 0) return;
    await this.archiveHistoryEntriesResilient(entries);
  }

  private async archiveSegmentStrictlyForTurnOver(
    source: Conversation,
    segmentId: string,
    messages: readonly ChatMessage[],
  ): Promise<readonly HistoryEntry[]> {
    await Promise.allSettled([...this.pendingHistoryArchives]);
    const metadata = this.buildHistoryMetadata(source);
    const eligibleMessages = messages.filter(
      (m) => !this.unadmittedStartupSteerMessageIds.has(m.id),
    );
    const extracted = extractPureHistoryEntries(
      source,
      segmentId,
      eligibleMessages,
      metadata,
    );
    const combinedById = new Map<string, HistoryEntry>();
    let prunedDeleted = false;
    for (const [id, pending] of this.pendingHistoryRetryEntries.entries()) {
      if (this.deletedHistoryEntryIds.has(id)) {
        this.pendingHistoryRetryEntries.delete(id);
        prunedDeleted = true;
        continue;
      }
      combinedById.set(id, pending);
    }
    for (const entry of extracted) {
      if (this.deletedHistoryEntryIds.has(entry.id)) continue;
      if (!combinedById.has(entry.id)) {
        combinedById.set(entry.id, entry);
      }
    }
    if (prunedDeleted) {
      this.state.pendingHistoryEntries = [
        ...this.pendingHistoryRetryEntries.values(),
      ];
      this.persistState();
    }
    const batch = [...combinedById.values()];
    if (batch.length === 0) return [];
    const committed = await this.history.appendEntries(batch);
    let cleared = false;
    const concurrentlyDeletedIds: string[] = [];
    for (const entry of batch) {
      if (this.pendingHistoryRetryEntries.delete(entry.id)) {
        cleared = true;
      }
      if (this.deletedHistoryEntryIds.has(entry.id)) {
        concurrentlyDeletedIds.push(entry.id);
      }
    }
    if (cleared) {
      this.state.pendingHistoryEntries = [
        ...this.pendingHistoryRetryEntries.values(),
      ];
      this.persistState();
    }
    if (concurrentlyDeletedIds.length > 0) {
      await this.history
        .deleteEntries(concurrentlyDeletedIds)
        .catch(() => undefined);
    }
    return committed.filter(
      (entry) =>
        !this.deletedHistoryEntryIds.has(entry.id) &&
        entry.segmentId === segmentId &&
        entry.source.kind === source.kind &&
        (source.kind === 'bunny' ||
          (entry.source.kind === 'miniapp' &&
            entry.source.appId === source.appId)),
    );
  }

  private async archiveActiveSegmentsBestEffort(): Promise<void> {
    const allEntries: HistoryEntry[] = [];
    if (this.state.bunny.messages.length > 0) {
      allEntries.push(
        ...extractPureHistoryEntries(
          { kind: 'bunny' },
          this.state.bunny.segmentId,
          this.state.bunny.messages.filter(
            (m) => !this.unadmittedStartupSteerMessageIds.has(m.id),
          ),
          this.buildHistoryMetadata({ kind: 'bunny' }),
        ),
      );
    }
    for (const [appId, detail] of Object.entries(this.state.details)) {
      if (!detail || detail.messages.length === 0) continue;
      const source: Conversation = { kind: 'miniapp', appId };
      allEntries.push(
        ...extractPureHistoryEntries(
          source,
          detail.segmentId,
          detail.messages.filter(
            (m) => !this.unadmittedStartupSteerMessageIds.has(m.id),
          ),
          this.buildHistoryMetadata(source),
        ),
      );
    }
    // Replay durably staged pendingHistoryEntries FIRST (keeping richer metadata like
    // terminationReason, entryKind:'report', taskId, turnId, and pinned projectId),
    // while appending any missing active-segment messages without overwriting staged entries.
    const mergedById = new Map<string, HistoryEntry>();
    for (const [id, pending] of this.pendingHistoryRetryEntries.entries()) {
      if (!this.deletedHistoryEntryIds.has(id)) {
        mergedById.set(id, pending);
      }
    }
    for (const entry of allEntries) {
      if (this.deletedHistoryEntryIds.has(entry.id)) continue;
      if (!mergedById.has(entry.id)) {
        mergedById.set(entry.id, entry);
      }
    }
    if (mergedById.size === 0) return;
    const batch = [...mergedById.values()];
    try {
      await this.history.appendEntries(batch);
      let cleared = false;
      const concurrentlyDeletedIds: string[] = [];
      for (const entry of batch) {
        if (this.pendingHistoryRetryEntries.delete(entry.id)) {
          cleared = true;
        }
        if (this.deletedHistoryEntryIds.has(entry.id)) {
          concurrentlyDeletedIds.push(entry.id);
        }
      }
      if (cleared) {
        this.state.pendingHistoryEntries = [
          ...this.pendingHistoryRetryEntries.values(),
        ];
        this.persistState();
      }
      if (concurrentlyDeletedIds.length > 0) {
        await this.history
          .deleteEntries(concurrentlyDeletedIds)
          .catch(() => undefined);
      }
    } catch {
      // Leave staged entries in pendingHistoryRetryEntries for subsequent retry.
    }
  }

  private isHiddenMiniAppRuntimeSessionId(sessionId: string): boolean {
    if (this.retiredMiniAppRuntimeSessions.has(sessionId)) return true;
    for (const binding of this.miniAppRuntimeSessions.values()) {
      if (binding.runtimeSessionId === sessionId) return true;
    }
    for (const binding of this.stagedMiniAppRuntimeSessions.values()) {
      if (binding.runtimeSessionId === sessionId) return true;
    }
    if (this.miniAppAgentGateway.isHiddenSession(sessionId)) return true;
    return false;
  }

  async readSessionMessages(
    sessionId: string,
    options?: { readonly limit?: number },
  ): Promise<readonly ChatMessage[]> {
    const trimmed = sessionId.trim();
    const explicitLimit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(200, Math.floor(options.limit)))
        : undefined;
    const limit = explicitLimit ?? 100;
    const decision = evaluateSessionAccess(
      trimmed,
      this.buildSessionAccessContext(),
    );
    if (!decision.canRead) {
      throw new HttpError(
        decision.denyStatus ?? 404,
        decision.denyCode ?? 'SESSION_NOT_FOUND',
        decision.denyMessage ?? `Session "${sessionId}" was not found.`,
      );
    }

    if (decision.category === 'bunny-main') {
      const messages = [...this.state.bunny.messages];
      return explicitLimit !== undefined
        ? messages.slice(-explicitLimit)
        : messages;
    }
    if (decision.category === 'miniapp-detail') {
      const appId = decision.appId;
      const isKnownMiniApp = Boolean(
        appId &&
          (Object.hasOwn(this.state.details, appId) ||
            this.state.board.miniapps.some((app) => app.id === appId) ||
            this.miniAppRuntimeSessions.has(appId)),
      );
      if (!isKnownMiniApp) {
        throw new HttpError(
          404,
          'SESSION_NOT_FOUND',
          `MiniApp session "${sessionId}" was not found.`,
        );
      }
      const detail = appId ? this.state.details[appId] : undefined;
      const messages = detail ? [...detail.messages] : [];
      return explicitLimit !== undefined
        ? messages.slice(-explicitLimit)
        : messages;
    }
    if (decision.category === 'visible-cli') {
      return this.cliChat.readSession(trimmed, explicitLimit ?? 200);
    }

    // Background task or child session: Board read-only whitelisted projection (#33).
    const extraSecrets = this.activeOwnerToken ? [this.activeOwnerToken] : [];
    const primaryTask = decision.taskId
      ? this.state.board.tasks.find((t) => t.id === decision.taskId)
      : undefined;
    let terminalStatus: ReadOnlyTerminalStatus | undefined;
    if (decision.category === 'background-task' && primaryTask) {
      terminalStatus = {
        state: primaryTask.state,
        label: primaryTask.label,
        updatedAt: primaryTask.updatedAt,
        ...(primaryTask.stateUnknown ? { stateUnknown: true } : {}),
        subjectLabel: '该任务',
      };
    } else if (decision.category === 'background-child') {
      const childMeta = primaryTask?.childSessions?.find(
        (c) => c.sessionId === trimmed,
      );
      if (childMeta) {
        terminalStatus = {
          state: childMeta.state,
          updatedAt: childMeta.updatedAt,
          ...(childMeta.state === 'unknown' ? { stateUnknown: true } : {}),
          subjectLabel: '该子会话',
        };
      }
    }
    if (this.isHiddenMiniAppRuntimeSessionId(trimmed)) {
      throw new HttpError(
        404,
        'SESSION_NOT_FOUND',
        `Session "${sessionId}" was not found.`,
      );
    }

    const toRawRecordsFromCached = (
      cached: readonly ChatMessage[],
    ): RawRuntimeMessageRecord[] =>
      cached
        .filter((m) => m.kind === 'user' || m.kind === 'assistant')
        .map((m) => ({
          msgId: m.id,
          role: m.kind,
          msgContent: m.text,
          timestamp: m.at,
        }));
    if (this.runtimeHost) {
      try {
        const resp = await this.runtimeHost.cliService.getMessages({
          id: trimmed,
          limit,
        });
        if (Array.isArray(resp.messages)) {
          return projectReadOnlySessionMessages({
            sessionId: trimmed,
            rawMessages:
              resp.messages as unknown as readonly RawRuntimeMessageRecord[],
            ...(terminalStatus ? { terminalStatus } : {}),
            extraSecrets,
            limit,
          });
        }
      } catch (error) {
        const cached = this.state.sessionMessages[trimmed];
        if (cached) {
          return projectReadOnlySessionMessages({
            sessionId: trimmed,
            rawMessages: toRawRecordsFromCached(cached),
            ...(terminalStatus ? { terminalStatus } : {}),
            extraSecrets,
            limit,
          });
        }
        const detail =
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : '未知错误';
        throw new HttpError(
          503,
          'HISTORY_UNAVAILABLE',
          `无法读取会话 "${trimmed}" 的历史记录：${detail}`,
          terminalStatus &&
            (terminalStatus.state === 'failed' ||
              terminalStatus.state === 'stopped' ||
              terminalStatus.state === 'unknown' ||
              terminalStatus.stateUnknown)
            ? {
                terminalNotice: formatReadOnlyTerminalNotice(
                  terminalStatus,
                  extraSecrets,
                ),
              }
            : undefined,
        );
      }
    }

    const cached = this.state.sessionMessages[trimmed];
    if (cached) {
      return projectReadOnlySessionMessages({
        sessionId: trimmed,
        rawMessages: toRawRecordsFromCached(cached),
        ...(terminalStatus ? { terminalStatus } : {}),
        extraSecrets,
        limit,
      });
    }

    throw new HttpError(
      503,
      'HISTORY_UNAVAILABLE',
      `会话 "${trimmed}" 的历史记录当前不可用（核心服务未连接实时运行时）。`,
      terminalStatus &&
        (terminalStatus.state === 'failed' ||
          terminalStatus.state === 'stopped' ||
          terminalStatus.state === 'unknown' ||
          terminalStatus.stateUnknown)
        ? {
            terminalNotice: formatReadOnlyTerminalNotice(
              terminalStatus,
              extraSecrets,
            ),
          }
        : undefined,
    );
  }

  private async withModelsSettingsLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.modelsSettingsChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.modelsSettingsChain = previous.then(
      () => gate,
      () => gate,
    );
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async readSelectedRuntimeModel(
    host: TinyBunnyRuntimeHost,
    sessionId?: string,
  ): Promise<ModelRef | undefined> {
    const models = await host.cliService
      .listModels(sessionId ? { sessionId } : undefined)
      .catch(() => null);
    if (!Array.isArray(models)) return undefined;
    const selected = models.find(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        (entry as Record<string, unknown>).selected === true,
    ) as Record<string, unknown> | undefined;
    if (
      selected &&
      typeof selected.providerId === 'string' &&
      typeof selected.modelId === 'string'
    ) {
      return {
        providerId: selected.providerId.trim(),
        modelId: selected.modelId.trim(),
      };
    }
    return undefined;
  }

  getSettings(): Settings {
    const base = this.settings.getSettings();
    const providers = this.cliAccount.getUnifiedProviderStatuses();
    const projectedPlugins = this.cliExtensions.getProjectedPluginConnections();
    const projectedPluginIds = new Set(projectedPlugins.map((c) => c.id));
    const standaloneConnections = base.connections.filter(
      (c) =>
        !projectedPluginIds.has(c.id) &&
        c.kind !== 'plugin' &&
        c.managedBy !== 'plugin' &&
        !this.cliExtensions.isKnownPluginId(c.id),
    );
    return {
      ...base,
      models: {
        ...base.models,
        providers,
      },
      connections: [...standaloneConnections, ...projectedPlugins],
    };
  }

  async updateSettings(change: SettingsChange): Promise<Settings> {
    if (change.kind === 'connection') {
      const existingConn = this.settings
        .getSettings()
        .connections.find((c) => c.id === change.id.trim());
      await this.cliExtensions.assertNotPluginManagedConnection(
        change.id,
        existingConn,
      );
    }

    if (change.kind === 'models') {
      return this.withModelsSettingsLock(async () => {
        const prevBunnyRole = this.settings.getSettings().models.roles.bunny;
        const nextBunnyProviderId =
          change.roles.bunny.providerId.trim() === 'minimax_api'
            ? 'minimax'
            : change.roles.bunny.providerId.trim();
        const nextBunnyModelId = change.roles.bunny.modelId.trim();
        const bunnyRoleChanged =
          prevBunnyRole.providerId !== nextBunnyProviderId ||
          prevBunnyRole.modelId !== nextBunnyModelId;
        const normalizedBunnyRef: ModelRef = {
          providerId: nextBunnyProviderId,
          modelId: nextBunnyModelId,
        };

        let switchedGlobalRuntime = false;
        let switchedSessionRuntime = false;
        let priorGlobalRuntimeModel: ModelRef | undefined;
        let priorSessionRuntimeModel: ModelRef | undefined;

        // Confirm runtime Bunny model selection BEFORE committing `settings.json` so failures
        // propagate honestly and retrying the same Bunny role re-attempts runtime sync.
        if (
          this.runtimeHost &&
          (bunnyRoleChanged || this.bunnyGlobalSyncPending) &&
          this.isModelRefDirectlyRunnable(normalizedBunnyRef)
        ) {
          priorGlobalRuntimeModel = await this.readSelectedRuntimeModel(
            this.runtimeHost,
          );
          if (this.bunnyMainSessionId) {
            priorSessionRuntimeModel = await this.readSelectedRuntimeModel(
              this.runtimeHost,
              this.bunnyMainSessionId,
            );
          }

          const effectiveBunny =
            this.resolveEffectiveRunnableModelRef(normalizedBunnyRef);
          let globalOk = false;
          try {
            globalOk = await this.runtimeHost.cliService.selectModel({
              providerId: effectiveBunny.providerId,
              modelId: effectiveBunny.modelId,
            });
          } catch (error) {
            throw new HttpError(
              502,
              'MODEL_SELECT_FAILED',
              error instanceof Error && error.message
                ? `Failed to apply Bunny global model: ${error.message}`
                : 'Failed to apply Bunny global model.',
            );
          }
          if (!globalOk) {
            throw new HttpError(
              502,
              'MODEL_SELECT_FAILED',
              'Runtime rejected the requested Bunny global model selection.',
            );
          }
          switchedGlobalRuntime = true;

          if (this.bunnyMainSessionId) {
            let sessionOk = false;
            let sessionError: unknown;
            try {
              sessionOk = await this.runtimeHost.cliService.selectModel({
                providerId: effectiveBunny.providerId,
                modelId: effectiveBunny.modelId,
                sessionId: this.bunnyMainSessionId,
              });
            } catch (error) {
              sessionError = error;
            }
            if (!sessionOk) {
              let rollbackOk = false;
              const rollbackGlobalTarget =
                priorGlobalRuntimeModel &&
                this.isModelRefDirectlyRunnable(priorGlobalRuntimeModel)
                  ? priorGlobalRuntimeModel
                  : this.isModelRefDirectlyRunnable(prevBunnyRole)
                    ? this.resolveEffectiveRunnableModelRef(prevBunnyRole)
                    : undefined;
              if (rollbackGlobalTarget) {
                rollbackOk = await this.runtimeHost.cliService
                  .selectModel({
                    providerId: rollbackGlobalTarget.providerId,
                    modelId: rollbackGlobalTarget.modelId,
                  })
                  .catch(() => false);
              }
              if (!rollbackOk) {
                this.bunnyGlobalSyncPending = true;
              }
              throw new HttpError(
                502,
                'MODEL_SELECT_FAILED',
                sessionError instanceof Error && sessionError.message
                  ? `Failed to apply Bunny session model: ${sessionError.message}`
                  : 'Runtime rejected the requested Bunny session model selection.',
              );
            }
            switchedSessionRuntime = true;
          }
          this.bunnyGlobalSyncPending = false;
        }

        try {
          this.settings.applyChange(change);
        } catch (persistError) {
          // Roll back runtime selections if persisting `settings.json` failed after runtime switch.
          if (this.runtimeHost && switchedGlobalRuntime) {
            let rollbackOk = true;
            const rollbackGlobalTarget =
              priorGlobalRuntimeModel &&
              this.isModelRefDirectlyRunnable(priorGlobalRuntimeModel)
                ? priorGlobalRuntimeModel
                : this.isModelRefDirectlyRunnable(prevBunnyRole)
                  ? this.resolveEffectiveRunnableModelRef(prevBunnyRole)
                  : undefined;
            if (rollbackGlobalTarget) {
              const ok = await this.runtimeHost.cliService
                .selectModel({
                  providerId: rollbackGlobalTarget.providerId,
                  modelId: rollbackGlobalTarget.modelId,
                })
                .catch(() => false);
              if (!ok) rollbackOk = false;
            } else {
              rollbackOk = false;
            }
            if (switchedSessionRuntime && this.bunnyMainSessionId) {
              const rollbackSessionTarget =
                priorSessionRuntimeModel &&
                this.isModelRefDirectlyRunnable(priorSessionRuntimeModel)
                  ? priorSessionRuntimeModel
                  : rollbackGlobalTarget;
              if (rollbackSessionTarget) {
                const ok = await this.runtimeHost.cliService
                  .selectModel({
                    providerId: rollbackSessionTarget.providerId,
                    modelId: rollbackSessionTarget.modelId,
                    sessionId: this.bunnyMainSessionId,
                  })
                  .catch(() => false);
                if (!ok) rollbackOk = false;
              } else {
                rollbackOk = false;
              }
            }
            if (!rollbackOk) {
              this.bunnyGlobalSyncPending = true;
            }
          }
          throw persistError;
        }

        if (this.runtimeHost) {
          await this.runtimeHost
            .syncCapabilityRoles(this.buildFourTierModelConfig())
            .catch(() => undefined);
          await this.syncAppDetailsWithSettings(this.runtimeHost).catch(
            () => undefined,
          );
        } else if (
          this.runtimeMode !== 'offline' &&
          this.hasAnyRunnableLiveModelSource()
        ) {
          await this.ensureLiveRuntime();
        }
        return this.getSettings();
      });
    }

    const revokedFolderPath =
      change.kind === 'revoke-folder'
        ? this.settings.getFolderPath(change.folderId)
        : undefined;
    this.settings.applyChange(change);

    if (change.kind === 'workers') {
      this.workers.syncConcurrencyFromSettings(change.workers.concurrency);
      if (this.runtimeHost) {
        await this.syncWorkerCapabilityCatalog(this.runtimeHost).catch(
          () => undefined,
        );
      }
      return this.getSettings();
    }

    if (change.kind === 'revoke-folder') {
      this.folderAuthVersion += 1;
      try {
        await this.cliSecurity.onFolderRevoked(
          change.folderId,
          revokedFolderPath,
        );
      } finally {
        await this.revalidateAllArtifactsBoundaryAsync();
      }
      if (this.usesNativeRuntimeQueue() && this.runtimeHost) {
        await this.cancelNativeQueuedItemsForInvalidFolders(
          this.runtimeHost,
          [change.folderId],
          { throwOnFailure: true },
        );
      }
      return this.getSettings();
    }

    if (change.kind === 'grant-folder') {
      this.folderAuthVersion += 1;
      try {
        if (change.access === 'read') {
          const folderPath = this.settings.getFolderPath(change.folder.id);
          await this.cliSecurity.onFolderAccessDowngradedToRead(
            change.folder.id,
            folderPath,
          );
        }
      } finally {
        await this.revalidateAllArtifactsBoundaryAsync();
      }
      if (this.usesNativeRuntimeQueue() && this.runtimeHost) {
        await this.cancelNativeQueuedItemsForInvalidFolders(
          this.runtimeHost,
          [change.folder.id],
          { throwOnFailure: true },
        );
      }
      return this.getSettings();
    }

    return this.getSettings();
  }

  grantFolder(input: FolderGrantInput): Settings {
    this.settings.grantHostFolder(input);
    this.folderAuthVersion += 1;
    this.revalidateAllArtifactsBoundary();
    if (input.access === 'read') {
      void this.cliSecurity
        .onFolderAccessDowngradedToRead(input.folder.id, input.path)
        .catch(() => undefined);
    }
    if (this.usesNativeRuntimeQueue() && this.runtimeHost) {
      void this.cancelNativeQueuedItemsForInvalidFolders(this.runtimeHost, [
        input.folder.id,
      ]).catch(() => undefined);
    }
    return this.getSettings();
  }

  async grantFolderAsync(input: FolderGrantInput): Promise<Settings> {
    this.settings.grantHostFolder(input);
    this.folderAuthVersion += 1;
    try {
      if (input.access === 'read') {
        await this.cliSecurity.onFolderAccessDowngradedToRead(
          input.folder.id,
          input.path,
        );
      }
    } finally {
      await this.revalidateAllArtifactsBoundaryAsync();
    }
    if (this.usesNativeRuntimeQueue() && this.runtimeHost) {
      await this.cancelNativeQueuedItemsForInvalidFolders(
        this.runtimeHost,
        [input.folder.id],
        { throwOnFailure: true },
      );
    }
    return this.getSettings();
  }

  registerAttachments(
    input: RegisterAttachmentsInput,
  ): readonly AttachmentRef[] {
    return this.attachments.register(input);
  }

  /**
   * Resolves a folder grant into its canonical host path, throwing 403 if not granted or revoked.
   */
  resolveAuthorizedFolderPath(folderId: string): string {
    if (!this.settings.isFolderGranted(folderId)) {
      throw new HttpError(
        403,
        'FOLDER_NOT_AUTHORIZED',
        `Folder "${folderId}" is not authorized or access was revoked.`,
      );
    }
    const resolved = this.settings.getFolderPath(folderId);
    if (!resolved) {
      throw new HttpError(
        403,
        'FOLDER_NOT_AUTHORIZED',
        `Folder "${folderId}" has no authorized host path.`,
      );
    }
    return resolved;
  }

  private assertFoldersAuthorized(folders: readonly FolderRef[]): void {
    for (const folder of folders) {
      // Uniformly verify both grant metadata and canonical host path across send/steer/enqueue/edit.
      this.resolveAuthorizedFolderPath(folder.id);
    }
  }

  /**
   * Resolves a public Shell conversation handle (`"bunny"` or `"miniapp:<appId>"`).
   * Strictly rejects upstream/hidden/retired runtime session IDs and prototype-polluting keys.
   */
  private resolvePublicConversation(rawId: string): {
    readonly conversationId: ConversationId;
    readonly source: Conversation;
    readonly turnKey: string;
  } {
    const id = rawId.trim();
    if (!id) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'conversationId must not be empty.',
      );
    }
    if (
      this.bunnyMainSessionId &&
      id === this.bunnyMainSessionId &&
      id !== BUNNY_CONVERSATION_ID
    ) {
      throw new HttpError(
        404,
        'NOT_FOUND',
        `Conversation "${id}" was not found.`,
      );
    }
    if (this.miniAppAgentGateway.isHiddenSession(id)) {
      throw new HttpError(
        404,
        'NOT_FOUND',
        `Conversation "${id}" was not found.`,
      );
    }
    if (this.retiredMiniAppRuntimeSessions.has(id)) {
      throw new HttpError(
        404,
        'NOT_FOUND',
        `Conversation "${id}" was not found.`,
      );
    }
    for (const binding of this.miniAppRuntimeSessions.values()) {
      if (binding.runtimeSessionId === id) {
        throw new HttpError(
          404,
          'NOT_FOUND',
          `Conversation "${id}" was not found.`,
        );
      }
    }
    for (const detail of Object.values(this.state.details)) {
      if (detail.sessionId === id) {
        throw new HttpError(
          404,
          'NOT_FOUND',
          `Conversation "${id}" was not found.`,
        );
      }
    }

    if (id === BUNNY_CONVERSATION_ID) {
      return {
        conversationId: BUNNY_CONVERSATION_ID,
        source: { kind: 'bunny' },
        turnKey: BUNNY_CONVERSATION_ID,
      };
    }

    if (this.isKnownBackgroundTaskSession(id)) {
      assertSessionWritable(id, this.buildSessionAccessContext());
    }

    if (id.startsWith('miniapp:')) {
      const appId = id.slice('miniapp:'.length).trim();
      if (
        !appId ||
        FORBIDDEN_APP_KEYS.has(appId) ||
        appId.includes('/') ||
        appId.includes('\\') ||
        appId.startsWith('miniapp:')
      ) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          `Invalid MiniApp conversationId "${id}".`,
        );
      }
      assertSessionWritable(id, this.buildSessionAccessContext());
      return {
        conversationId: toMiniAppConversationId(appId),
        source: { kind: 'miniapp', appId },
        turnKey: `miniapp:${appId}`,
      };
    }

    if (
      !FORBIDDEN_APP_KEYS.has(id) &&
      (Object.hasOwn(this.state.details, id) ||
        this.state.board.miniapps.some((app) => app.id === id))
    ) {
      return {
        conversationId: toMiniAppConversationId(id),
        source: { kind: 'miniapp', appId: id },
        turnKey: `miniapp:${id}`,
      };
    }

    throw new HttpError(
      404,
      'NOT_FOUND',
      `Conversation "${id}" was not found.`,
    );
  }

  private getQueueRecordSnapshot(
    conversationId: ConversationId,
  ): PersistedConversationQueue {
    const existing = getOwn(this.state.queues, conversationId);
    if (!existing) {
      return { revisionSeq: 0, messages: [] };
    }
    return {
      revisionSeq: existing.revisionSeq,
      messages: existing.messages.map((msg) => ({
        ...msg,
        attachments: msg.attachments.map((a) => ({ ...a })),
        folders: msg.folders.map((f) => ({ ...f })),
      })),
    };
  }

  private usesNativeRuntimeQueue(): boolean {
    return !this.allowOfflineConversationExecutor;
  }

  private resolveConversationByRuntimeSessionId(sessionId: string):
    | {
        readonly conversationId: ConversationId;
        readonly source: Conversation;
        readonly turnKey: string;
      }
    | undefined {
    const trimmed = sessionId.trim();
    if (!trimmed) return undefined;
    if (this.bunnyMainSessionId && trimmed === this.bunnyMainSessionId) {
      return {
        conversationId: BUNNY_CONVERSATION_ID,
        source: { kind: 'bunny' },
        turnKey: BUNNY_CONVERSATION_ID,
      };
    }
    if (this.retiredMiniAppRuntimeSessions.has(trimmed)) {
      return undefined;
    }
    for (const [appId, binding] of this.miniAppRuntimeSessions.entries()) {
      if (binding.runtimeSessionId === trimmed) {
        return {
          conversationId: toMiniAppConversationId(appId),
          source: { kind: 'miniapp', appId },
          turnKey: `miniapp:${appId}`,
        };
      }
    }
    return undefined;
  }

  /**
   * Synchronously validates all folders and captures their canonical host paths AND
   * grant generations from a single settings snapshot BEFORE any async upstream call,
   * eliminating TOCTOU re-grant windows between prompt construction and metadata persistence.
   */
  private captureAuthorizedFolderSnapshot(folders: readonly FolderRef[]): {
    readonly pathsById: ReadonlyMap<string, string>;
    readonly generations: Readonly<Record<string, number>>;
  } {
    const pathsById = new Map<string, string>();
    const generations: Record<string, number> = {};
    for (const folder of folders) {
      const authorizedPath = this.resolveAuthorizedFolderPath(folder.id);
      pathsById.set(folder.id, authorizedPath);
      const gen = this.settings.getFolderGrantGeneration(folder.id);
      if (typeof gen === 'number') {
        generations[folder.id] = gen;
      }
    }
    return { pathsById, generations };
  }

  private registerPendingQueueMetaCommit(turnKey: string): () => void {
    const previous =
      this.pendingQueueMetaCommits.get(turnKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(
      () => gate,
      () => gate,
    );
    this.pendingQueueMetaCommits.set(turnKey, tail);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      if (this.pendingQueueMetaCommits.get(turnKey) === tail) {
        this.pendingQueueMetaCommits.delete(turnKey);
      }
    };
  }

  private registerTurnOverGate(turnKey: string): () => void {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.turnOverInProgressByKey.set(turnKey, gate);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      if (this.turnOverInProgressByKey.get(turnKey) === gate) {
        this.turnOverInProgressByKey.delete(turnKey);
      }
    };
  }

  private async waitWithAbort(
    promise: Promise<unknown>,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        promise.then(
          () => undefined,
          () => undefined,
        ),
        new Promise<void>((resolve) => {
          onAbort = () => resolve();
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  private registerObserverHandle(
    turnKey: string,
    controller: AbortController,
    promise: Promise<void>,
  ): void {
    let controllers = this.activeObserverControllersByKey.get(turnKey);
    if (!controllers) {
      controllers = new Set();
      this.activeObserverControllersByKey.set(turnKey, controllers);
    }
    controllers.add(controller);

    let promises = this.activeObserverPromisesByKey.get(turnKey);
    if (!promises) {
      promises = new Set();
      this.activeObserverPromisesByKey.set(turnKey, promises);
    }
    promises.add(promise);
  }

  private unregisterObserverHandle(
    turnKey: string,
    controller: AbortController,
    promise: Promise<void>,
  ): void {
    const controllers = this.activeObserverControllersByKey.get(turnKey);
    if (controllers) {
      controllers.delete(controller);
      if (controllers.size === 0) {
        this.activeObserverControllersByKey.delete(turnKey);
      }
    }
    const promises = this.activeObserverPromisesByKey.get(turnKey);
    if (promises) {
      promises.delete(promise);
      if (promises.size === 0) {
        this.activeObserverPromisesByKey.delete(turnKey);
      }
    }
  }

  private isQueuedItemFolderAuthValid(meta: NativeQueueItemMeta): {
    readonly valid: boolean;
    readonly invalidFolderNames: readonly string[];
  } {
    if (meta.folders.length === 0) {
      return { valid: true, invalidFolderNames: [] };
    }
    const invalidNames: string[] = [];
    for (const folder of meta.folders) {
      const currentGen = this.settings.getFolderGrantGeneration(folder.id);
      const expectedGen = meta.folderGrantGenerations[folder.id];
      const granted = this.settings.isFolderGranted(folder.id);
      const authorizedPath = granted
        ? this.settings.getFolderPath(folder.id)
        : undefined;
      // Fail closed if expectedGen is missing or corrupted (must be a positive integer matching currentGen).
      if (
        !granted ||
        !authorizedPath ||
        currentGen === undefined ||
        expectedGen === undefined ||
        !Number.isInteger(expectedGen) ||
        expectedGen < 1 ||
        currentGen !== expectedGen
      ) {
        invalidNames.push(folder.name || folder.id);
      }
    }
    return {
      valid: invalidNames.length === 0,
      invalidFolderNames: invalidNames,
    };
  }

  private async reconcilePendingFolderAuthOnSnapshot(
    conversationId: ConversationId,
    source: Conversation,
    host: TinyBunnyRuntimeHost,
    sessionId: string,
    rawItems: readonly QueuedMessageItemView[],
  ): Promise<ReadonlySet<string>> {
    const deletedIds = new Set<string>();
    const currentSegmentId = this.currentSegmentId(source);
    const matchedIds = new Set<string>();

    // 1. Protect items currently mid-admission in live `sendConversationMessage` (`activeSubmittingOpIds`)
    //    WITHOUT clearing their `inFlight` records (`bc6d042ca5b5`), so a concurrent `session.queue.updated`
    //    event firing between `enqueueMessage` and `setItemMeta` NEVER misclassifies the freshly
    //    submitted item as unattributed and deletes it!
    const validatedByRetainedOpIds = new Set<string>();
    const convInFlightOps = this.nativeQueue
      .listInFlightForConversation(conversationId)
      .filter(
        (op) =>
          op.sessionId === sessionId &&
          op.segmentId === currentSegmentId &&
          !op.turnId &&
          (op.deliveryMode === 'enqueue' || op.deliveryMode === 'steer'),
      );
    for (const activeOp of convInFlightOps) {
      if (!this.activeSubmittingOpIds.has(activeOp.id)) continue;
      const matched = this.findCrashRecoveredQueueItemForOp(
        activeOp,
        rawItems,
        matchedIds,
      );
      if (matched) {
        matchedIds.add(matched.item.itemId);
        validatedByRetainedOpIds.add(matched.item.itemId);
      }
    }

    // Recover any retained crash/reconnect `inFlight` enqueue/steer ops (NOT actively submitting).
    const retainedOps = convInFlightOps.filter(
      (op) => !this.activeSubmittingOpIds.has(op.id),
    );
    for (const op of retainedOps) {
      const matched = this.findCrashRecoveredQueueItemForOp(
        op,
        rawItems,
        matchedIds,
      );
      if (!matched) continue;
      matchedIds.add(matched.item.itemId);
      let restoredMeta = this.nativeQueue.getItemMeta(matched.item.itemId);
      if (!restoredMeta) {
        const enqueuedAt =
          typeof matched.item.createdAt === 'number' &&
          Number.isFinite(matched.item.createdAt)
            ? new Date(matched.item.createdAt).toISOString()
            : op.at;
        const candidateMeta: NativeQueueItemMeta = {
          itemId: matched.item.itemId,
          conversationId,
          sessionId,
          segmentId: currentSegmentId,
          requestId: op.requestId ?? `recovered-${matched.item.itemId}`,
          enqueuedAt,
          text: op.text,
          ...(op.promptContent !== undefined
            ? { promptContent: op.promptContent }
            : {}),
          attachments: (op.attachments ?? []).map((a) => ({ ...a })),
          folders: (op.folders ?? []).map((f) => ({ ...f })),
          folderGrantGenerations: { ...(op.folderGrantGenerations ?? {}) },
        };
        try {
          this.nativeQueue.setItemMeta(candidateMeta);
          restoredMeta = candidateMeta;
        } catch {
          // Transient disk failure: validate authorization directly against the retained op's
          // captured `folderGrantGenerations` (`53f2a0edfcc4`). Keep the item if still valid
          // (so step 2 does NOT falsely delete a valid queued message!), and keep `op` retained.
          if (
            candidateMeta.folders.length === 0 ||
            this.isQueuedItemFolderAuthValid(candidateMeta).valid
          ) {
            validatedByRetainedOpIds.add(matched.item.itemId);
          }
          continue;
        }
      }
      if (
        matched.strongMatch &&
        op.requestId &&
        op.fingerprint &&
        restoredMeta
      ) {
        this.persistRequestDedupeBestEffortAfterAdmission(conversationId, {
          requestId: op.requestId,
          fingerprint: op.fingerprint,
          result: {
            deliveryMode: 'enqueue',
            requestId: op.requestId,
            message: {
              id: restoredMeta.itemId,
              enqueuedAt: restoredMeta.enqueuedAt,
              text: restoredMeta.text,
              attachments: restoredMeta.attachments.map((a) => ({ ...a })),
              folders: restoredMeta.folders.map((f) => ({ ...f })),
            },
          },
          queuedMessageId: restoredMeta.itemId,
        });
      }
      try {
        this.nativeQueue.clearInFlight(op.id);
      } catch {
        // Best-effort cleanup.
      }
    }

    // 2. Safety net: cancel any remaining unattributed `source === 'api'` item carrying a
    //    host-generated trailing `[Folders: ... (folder|repository|file|workspace: path)]` block
    //    whose authorization cannot be verified.
    for (const item of rawItems) {
      if (item.source !== 'api') continue;
      if (this.nativeQueue.getItemMeta(item.itemId)) continue;
      if (validatedByRetainedOpIds.has(item.itemId)) continue;
      if (!hasStructuredHostFolderSuffix(item.content ?? '')) continue;
      try {
        await host.cliService.deleteQueueItem({
          id: sessionId,
          itemId: item.itemId,
        });
        deletedIds.add(item.itemId);
        this.appendNoticeOnce(source, {
          id: `msg-n-auth-unverified-${item.itemId}`,
          tone: 'error',
          text: '检测到缺少目录授权元数据的排队消息，为保障目录隔离已自动撤销，请重新提交。',
        });
      } catch (error) {
        const code = extractUpstreamQueueErrorCode(error).toLowerCase();
        if (code === 'queue_item_not_found' || code === 'not_found') {
          deletedIds.add(item.itemId);
        } else {
          const isRunningItem = this.activeRuntimeTurnBySession
            .get(sessionId)
            ?.queueItemIds?.includes(item.itemId);
          if (!isRunningItem) {
            try {
              this.nativeQueue.markPendingInvalidCancellation({
                itemId: item.itemId,
                conversationId,
                sessionId,
                invalidFolderNames: ['未验证授权目录'],
                at: new Date().toISOString(),
              });
            } catch {
              // Best-effort tracking.
            }
          }
        }
      }
    }

    // 3. Enforce folder auth across all invalid itemMeta & retry persisted pending cancellations.
    const hasInvalidForSession =
      this.nativeQueue.listPendingInvalidCancellations(sessionId).length > 0 ||
      this.nativeQueue
        .listItemMetaForSession(sessionId)
        .some(
          (meta) =>
            meta.folders.length > 0 &&
            !this.isQueuedItemFolderAuthValid(meta).valid,
        );
    if (hasInvalidForSession) {
      const cancelled = await this.cancelNativeQueuedItemsForInvalidFolders(
        host,
        undefined,
        {
          skipProjectionRefresh: true,
        },
      ).catch(() => new Set<string>());
      for (const id of cancelled) deletedIds.add(id);
    }
    return deletedIds;
  }

  private refreshNativeQueueProjection(
    conversationId: ConversationId,
    host: TinyBunnyRuntimeHost,
    sessionId: string,
    options: {
      readonly forceBumpRevision?: boolean;
      readonly forceBumpOnlyIfRevisionStillSeq?: number;
      readonly emitEvenIfUnchanged?: boolean;
    } = {},
  ): Promise<ConversationQueue> {
    const previous =
      this.nativeQueueRefreshChains.get(conversationId) ??
      Promise.resolve(this.nativeQueue.getProjectedQueue(conversationId));
    const next = previous
      .catch(() => this.nativeQueue.getProjectedQueue(conversationId))
      .then(async (): Promise<ConversationQueue> => {
        if (this.closed || this.runtimeHost !== host) {
          return this.nativeQueue.getProjectedQueue(conversationId);
        }
        let listed = await host.cliService.listQueueMessages({ id: sessionId });
        let rawItems = Array.isArray(listed.items) ? listed.items : [];
        let paused = listed.paused === true;

        const resolved = this.resolveConversationByRuntimeSessionId(sessionId);
        if (resolved) {
          const deletedIds = await this.reconcilePendingFolderAuthOnSnapshot(
            conversationId,
            resolved.source,
            host,
            sessionId,
            rawItems,
          );
          if (deletedIds.size > 0) {
            try {
              listed = await host.cliService.listQueueMessages({
                id: sessionId,
              });
              rawItems = Array.isArray(listed.items) ? listed.items : [];
              paused = listed.paused === true;
            } catch {
              rawItems = rawItems.filter(
                (item) => !deletedIds.has(item.itemId),
              );
            }
          }
        }

        // Never prune `NativeQueueItemMeta` solely from a `listQueueMessages` snapshot:
        // upstream `QueueDispatcher` transiently moves the FIFO head to `status = 'claimed'`
        // while checking admission and releases it back to `'queued'` if the session is busy,
        // during which `listQueueMessages` temporarily omits that itemId. Metadata is explicitly
        // cleaned up on terminal cancellation/rejection/expiry/completion and bounded by LRU.
        const result = this.nativeQueue.applyUpstreamSnapshot(
          conversationId,
          rawItems,
          {
            paused,
            ...(options.forceBumpRevision ? { forceBumpRevision: true } : {}),
            ...(options.forceBumpOnlyIfRevisionStillSeq !== undefined
              ? {
                  forceBumpOnlyIfRevisionStillSeq:
                    options.forceBumpOnlyIfRevisionStillSeq,
                }
              : {}),
          },
        );
        if (result.changed || (options.emitEvenIfUnchanged && result.changed)) {
          this.queueEvents.emit(result.queue);
        }
        return result.queue;
      });
    const tracked = next.finally(() => {
      if (this.nativeQueueRefreshChains.get(conversationId) === tracked) {
        this.nativeQueueRefreshChains.delete(conversationId);
      }
    });
    this.nativeQueueRefreshChains.set(conversationId, tracked);
    return tracked;
  }

  private appendNoticeOnce(
    source: Conversation,
    notice: {
      readonly id: string;
      readonly tone: 'info' | 'error';
      readonly text: string;
    },
  ): void {
    const existing =
      source.kind === 'bunny'
        ? this.state.bunny.messages
        : this.ensureMiniAppDetail(source.appId).messages;
    if (existing.some((m) => m.id === notice.id)) return;
    this.appendConversationMessage(source, {
      id: notice.id,
      at: new Date().toISOString(),
      kind: 'notice',
      tone: notice.tone,
      text: notice.text,
    });
  }

  private async cancelNativeQueuedItemsForInvalidFolders(
    host: TinyBunnyRuntimeHost,
    changedFolderIds?: readonly string[],
    options: {
      readonly throwOnFailure?: boolean;
      readonly skipProjectionRefresh?: boolean;
    } = {},
  ): Promise<ReadonlySet<string>> {
    const filterSet =
      changedFolderIds && changedFolderIds.length > 0
        ? new Set(changedFolderIds)
        : undefined;
    const candidateMap = new Map<
      string,
      {
        readonly itemId: string;
        readonly sessionId: string;
        readonly invalidFolderNames: readonly string[];
        readonly fromPendingCancel: boolean;
      }
    >();
    for (const meta of this.nativeQueue.listAllItemMeta()) {
      if (meta.folders.length === 0) continue;
      if (filterSet && !meta.folders.some((f) => filterSet.has(f.id))) continue;
      const check = this.isQueuedItemFolderAuthValid(meta);
      if (!check.valid) {
        candidateMap.set(meta.itemId, {
          itemId: meta.itemId,
          sessionId: meta.sessionId,
          invalidFolderNames: check.invalidFolderNames,
          fromPendingCancel: false,
        });
      }
    }
    for (const pending of this.nativeQueue.listPendingInvalidCancellations()) {
      if (candidateMap.has(pending.itemId)) continue;
      // Re-validate current metadata before retrying a pending cancellation: if the item was
      // updated after marking so its folders are now valid, drop the stale cancellation record!
      const currentMeta = this.nativeQueue.getItemMeta(pending.itemId);
      const currentMetaSeq = this.nativeQueue.getItemMetaSeq(pending.itemId);
      if (
        currentMeta &&
        this.isQueuedItemFolderAuthValid(currentMeta).valid &&
        pending.metaSeqAtMark !== undefined &&
        currentMetaSeq !== undefined &&
        currentMetaSeq > pending.metaSeqAtMark
      ) {
        try {
          this.nativeQueue.clearPendingInvalidCancellation(pending.itemId);
        } catch {
          // Best-effort cleanup.
        }
        continue;
      }
      candidateMap.set(pending.itemId, {
        itemId: pending.itemId,
        sessionId: pending.sessionId,
        invalidFolderNames: pending.invalidFolderNames,
        fromPendingCancel: true,
      });
    }
    const confirmedDeletedIds = new Set<string>();
    if (candidateMap.size === 0) return confirmedDeletedIds;

    const touchedConversations = new Map<
      ConversationId,
      { readonly sessionId: string }
    >();
    const unresolvedFailuresByItemId = new Map<string, string>();

    for (const candidate of candidateMap.values()) {
      const resolved = this.resolveConversationByRuntimeSessionId(
        candidate.sessionId,
      );
      if (!resolved) {
        try {
          this.nativeQueue.deleteItemMeta(candidate.itemId);
          this.nativeQueue.clearPendingInvalidCancellation(candidate.itemId);
        } catch {
          // Best-effort cleanup for retired session metadata.
        }
        continue;
      }
      const folderLabel =
        candidate.invalidFolderNames.length > 0
          ? candidate.invalidFolderNames.join('、')
          : '已变更目录';
      try {
        await host.cliService.deleteQueueItem({
          id: candidate.sessionId,
          itemId: candidate.itemId,
        });
        confirmedDeletedIds.add(candidate.itemId);
        this.nativeQueue.clearSeenUnattributedUserItemId(
          resolved.conversationId,
          candidate.itemId,
        );
        try {
          this.nativeQueue.deleteItemMeta(candidate.itemId);
          this.nativeQueue.clearPendingInvalidCancellation(candidate.itemId);
        } catch {
          // Upstream deletion already succeeded.
        }
        touchedConversations.set(resolved.conversationId, {
          sessionId: candidate.sessionId,
        });
        this.appendNoticeOnce(resolved.source, {
          id: `msg-n-auth-${candidate.itemId}`,
          tone: 'error',
          text: `排队消息已撤销：关联文件夹授权已失效（${folderLabel}）。`,
        });
      } catch (error) {
        const code = extractUpstreamQueueErrorCode(error).toLowerCase();
        if (code === 'queue_item_not_found' || code === 'not_found') {
          confirmedDeletedIds.add(candidate.itemId);
          this.nativeQueue.clearSeenUnattributedUserItemId(
            resolved.conversationId,
            candidate.itemId,
          );
          try {
            this.nativeQueue.deleteItemMeta(candidate.itemId);
            this.nativeQueue.clearPendingInvalidCancellation(candidate.itemId);
          } catch {
            // Best-effort cleanup.
          }
          touchedConversations.set(resolved.conversationId, {
            sessionId: candidate.sessionId,
          });
        } else if (
          code === 'queue_item_not_editable' ||
          code === 'not_editable'
        ) {
          // Upstream `QueueDispatcher` transiently marks the FIFO head `claimed` while checking
          // admission and releases it back to `queued`. ONLY clear the pending cancellation when
          // the item is confirmed executing as an active turn; otherwise keep retrying on re-queue!
          const activeTracked = this.activeRuntimeTurnBySession.get(
            candidate.sessionId,
          );
          const confirmedExecuting =
            activeTracked?.queueItemIds?.includes(candidate.itemId) === true ||
            this.observedQueueItemIds.has(candidate.itemId);
          touchedConversations.set(resolved.conversationId, {
            sessionId: candidate.sessionId,
          });
          if (confirmedExecuting) {
            try {
              this.nativeQueue.clearPendingInvalidCancellation(
                candidate.itemId,
              );
            } catch {
              // Best-effort cleanup.
            }
            this.appendNoticeOnce(resolved.source, {
              id: `msg-n-auth-claimed-${candidate.itemId}`,
              tone: 'error',
              text: `文件夹授权已变更（${folderLabel}），但排队消息已进入执行阶段未能撤回，请核对当前状态。`,
            });
          } else {
            try {
              this.nativeQueue.markPendingInvalidCancellation({
                itemId: candidate.itemId,
                conversationId: resolved.conversationId,
                sessionId: candidate.sessionId,
                invalidFolderNames: candidate.invalidFolderNames,
                at: new Date().toISOString(),
              });
            } catch {
              // Still surface unresolved failure below when requested.
            }
            unresolvedFailuresByItemId.set(
              candidate.itemId,
              `${candidate.itemId}: QUEUE_ITEM_NOT_EDITABLE (transient claim)`,
            );
          }
        } else {
          const message =
            error instanceof Error ? error.message : String(error);
          try {
            this.nativeQueue.markPendingInvalidCancellation({
              itemId: candidate.itemId,
              conversationId: resolved.conversationId,
              sessionId: candidate.sessionId,
              invalidFolderNames: candidate.invalidFolderNames,
              at: new Date().toISOString(),
            });
          } catch {
            // Still propagate failure below when requested.
          }
          unresolvedFailuresByItemId.set(
            candidate.itemId,
            `${candidate.itemId}: ${message}`,
          );
          this.appendNoticeOnce(resolved.source, {
            id: `msg-n-auth-err-${candidate.itemId}`,
            tone: 'error',
            text: `尝试撤销关联已失效授权文件夹的排队消息时失败，将继续重试撤销并阻止恢复派发：${message}`,
          });
        }
      }
    }

    if (!options.skipProjectionRefresh) {
      for (const [
        conversationId,
        { sessionId },
      ] of touchedConversations.entries()) {
        await this.refreshNativeQueueProjection(
          conversationId,
          host,
          sessionId,
        ).catch(() => undefined);
      }
      // Merge outcomes resolved during synchronous refresh retry (`d4a9a09d8a96`):
      // if a transiently claimed item was deleted or entered execution during refresh, clear its error.
      for (const itemId of [...unresolvedFailuresByItemId.keys()]) {
        if (!this.nativeQueue.hasPendingInvalidCancellation(itemId)) {
          unresolvedFailuresByItemId.delete(itemId);
        }
      }
    }

    if (options.throwOnFailure && unresolvedFailuresByItemId.size > 0) {
      throw new HttpError(
        502,
        'QUEUE_AUTH_CANCEL_FAILED',
        `Folder authorization changed, but cancelling affected native queued message(s) did not confirm: ${[...unresolvedFailuresByItemId.values()].join('; ')}`,
      );
    }
    return confirmedDeletedIds;
  }

  private matchesUpstreamQueueAttachments(
    upstreamItem: QueuedMessageItemView,
    expectedAttachments?: readonly AttachmentRef[],
  ): boolean {
    if (expectedAttachments === undefined) return true;
    const rawAttachments = Array.isArray(upstreamItem.attachments)
      ? upstreamItem.attachments
      : [];
    if (rawAttachments.length !== expectedAttachments.length) return false;
    for (let i = 0; i < expectedAttachments.length; i += 1) {
      const expected = expectedAttachments[i];
      const actualMeta = rawAttachments[i]?.meta;
      if (
        expected?.name &&
        actualMeta?.fileName &&
        expected.name !== actualMeta.fileName
      ) {
        return false;
      }
      if (
        typeof expected?.sizeBytes === 'number' &&
        typeof actualMeta?.sizeBytes === 'number' &&
        expected.sizeBytes !== actualMeta.sizeBytes
      ) {
        return false;
      }
      if (
        expected?.mimeType &&
        actualMeta?.mimeType &&
        expected.mimeType !== actualMeta.mimeType
      ) {
        return false;
      }
    }
    return true;
  }

  private findCrashRecoveredQueueItemForOp(
    op: PersistedInFlightOperation,
    listedItems: readonly QueuedMessageItemView[],
    alreadyMatchedIds: ReadonlySet<string>,
  ):
    | { readonly item: QueuedMessageItemView; readonly strongMatch: boolean }
    | undefined {
    const matchedMeta =
      (op.queueItemId
        ? this.nativeQueue.getItemMeta(op.queueItemId)
        : undefined) ??
      (op.requestId
        ? this.nativeQueue.findItemMetaByRequestId(
            op.conversationId,
            op.requestId,
          )
        : undefined);
    const strongId =
      (op.queueItemId && listedItems.some((i) => i.itemId === op.queueItemId)
        ? op.queueItemId
        : undefined) ??
      (matchedMeta && listedItems.some((i) => i.itemId === matchedMeta.itemId)
        ? matchedMeta.itemId
        : undefined);
    if (strongId) {
      const item = listedItems.find((i) => i.itemId === strongId);
      if (item) return { item, strongMatch: true };
    }

    if (op.deliveryMode !== 'enqueue' && op.deliveryMode !== 'steer')
      return undefined;
    const priorSet = new Set(op.priorQueueItemIds ?? []);
    const hasExactPrompt = op.promptContent !== undefined;
    const normalizedOpText = op.text.trim();
    if (!hasExactPrompt && !normalizedOpText) return undefined;
    const opAtMs = Date.parse(op.at);
    const candidates = listedItems.filter((item) => {
      if (item.source !== 'api') return false;
      if (alreadyMatchedIds.has(item.itemId)) return false;
      if (this.nativeQueue.getItemMeta(item.itemId)) return false;
      if (priorSet.has(item.itemId)) return false;
      if (
        Number.isFinite(opAtMs) &&
        typeof item.createdAt === 'number' &&
        Number.isFinite(item.createdAt) &&
        item.createdAt < opAtMs - 2_000
      ) {
        return false;
      }
      if (!this.matchesUpstreamQueueAttachments(item, op.attachments))
        return false;
      if (hasExactPrompt) {
        return (item.content ?? '') === op.promptContent;
      }
      return (
        sanitizeFallbackNativeQueueText(item.content ?? '', {
          hasReviewRequest: Boolean(item.reviewRequest),
        }) === normalizedOpText
      );
    });
    const matchedCandidate = candidates[0];
    if (candidates.length !== 1 || !matchedCandidate) return undefined;
    return { item: matchedCandidate, strongMatch: false };
  }

  private reconcilePendingEditAgainstUpstreamItem(
    pendingEdit: PendingNativeQueueEdit,
    liveItem: QueuedMessageItemView,
  ): 'committed' | 'reverted' | 'ambiguous' {
    const liveContent = liveItem.content ?? '';
    const liveAttSig = computeAttachmentSignatureFromUpstream(
      liveItem.attachments,
    );
    if (
      pendingEdit.nextAttachmentSignature === undefined &&
      ((Array.isArray(liveItem.attachments) &&
        liveItem.attachments.length > 0) ||
        pendingEdit.nextMeta.attachments.length > 0)
    ) {
      return 'ambiguous';
    }
    const expectedNextAttSig = pendingEdit.nextAttachmentSignature ?? '[]';
    const matchesNext =
      liveContent === pendingEdit.nextPromptContent &&
      liveAttSig === expectedNextAttSig;
    const hasPreviousSnapshot =
      pendingEdit.previousPromptContent !== undefined &&
      pendingEdit.previousAttachmentSignature !== undefined;
    const matchesPrev =
      hasPreviousSnapshot &&
      liveContent === pendingEdit.previousPromptContent &&
      liveAttSig === pendingEdit.previousAttachmentSignature;

    if (matchesNext && !matchesPrev) {
      try {
        this.nativeQueue.commitPendingEdit(
          pendingEdit.itemId,
          pendingEdit.nextMeta,
        );
      } catch {
        return 'ambiguous';
      }
      return 'committed';
    }
    if (matchesPrev && !matchesNext) {
      try {
        this.nativeQueue.clearPendingEdit(pendingEdit.itemId);
      } catch {
        return 'ambiguous';
      }
      return 'reverted';
    }
    if (!hasPreviousSnapshot && !matchesNext) {
      try {
        this.nativeQueue.clearPendingEdit(pendingEdit.itemId);
      } catch {
        return 'ambiguous';
      }
      return 'reverted';
    }
    // Both previous and next match identically (e.g., identical text + identical attachment signature)
    // or neither matches cleanly -> keep unresolved rather than guessing!
    return 'ambiguous';
  }

  private reconstructAttachmentInputsForRollback(
    item: QueuedMessageItemView,
    meta?: NativeQueueItemMeta,
  ): AttachmentInput[] {
    if (meta && meta.attachments.length > 0) {
      try {
        return this.resolveOwnedAttachments(meta.attachments).map(
          (r) => r.upstream,
        );
      } catch {
        // Fall back to upstream AttachmentView below if attachment registry entry was unavailable.
      }
    }
    const rawAttachments = Array.isArray(item.attachments)
      ? item.attachments
      : [];
    const inputs: AttachmentInput[] = [];
    for (const att of rawAttachments) {
      const filePath = att?.local?.filePath;
      if (typeof filePath !== 'string' || !filePath.trim()) continue;
      inputs.push({
        meta: {
          attachmentType:
            att.meta?.attachmentType ??
            (att.meta?.mimeType?.startsWith('image/')
              ? 'image'
              : att.meta?.mimeType?.startsWith('video/')
                ? 'video'
                : 'file'),
          fileName: att.meta?.fileName ?? path.basename(filePath),
          mimeType: att.meta?.mimeType ?? 'application/octet-stream',
          sizeBytes:
            typeof att.meta?.sizeBytes === 'number' &&
            Number.isFinite(att.meta.sizeBytes)
              ? att.meta.sizeBytes
              : 0,
        },
        local: {
          filePath,
          desktopPath: att.local?.desktopPath ?? filePath,
        },
      });
    }
    return inputs;
  }

  private updateRequestDedupeForRestoredQueueItem(
    conversationId: ConversationId,
    requestId: string,
    oldItemId: string,
    newItemId: string,
  ): void {
    const existingList = getOwn(this.state.requestDedupe, conversationId);
    if (!existingList || existingList.length === 0) return;
    let changed = false;
    const nextList = existingList.map((entry) => {
      if (
        entry.requestId !== requestId &&
        entry.queuedMessageId !== oldItemId
      ) {
        return entry;
      }
      changed = true;
      const nextResult: SendConversationResult =
        entry.result.deliveryMode === 'enqueue'
          ? {
              ...entry.result,
              message: {
                ...entry.result.message,
                id: newItemId,
              },
            }
          : entry.result;
      return {
        ...entry,
        queuedMessageId: newItemId,
        result: nextResult,
      };
    });
    if (!changed) return;
    const nextState: PersistedCoreState = {
      ...this.state,
      requestDedupe: {
        ...this.state.requestDedupe,
        [conversationId]: nextList,
      },
    };
    this.state = nextState;
    const map = new Map<string, RequestDedupeEntry>();
    for (const item of nextList) map.set(item.requestId, item);
    this.requestDedupe.set(conversationId, map);
    try {
      writeJsonAtomic(this.statePath, nextState);
    } catch {
      // Staged in memory; next state write flushes cleanly.
    }
  }

  /**
   * Restores every deleted user queue item recorded in `journal` back into upstream SQLite
   * in its exact original FIFO order (preserving coexisting non-`api` relative order, re-validated
   * owned attachments, structured `clientIntent`/`reviewRequest`, `requestDedupe` receipt IDs, and
   * host `NativeQueueItemMeta`) when turn-over queue cleanup fails partially or crashes mid-way.
   * Re-validates owned attachments before re-enqueueing, preserves order on interrupted retries,
   * and retains the journal if reorder fails so subsequent retry completes order restoration!
   */
  private async restoreJournaledQueueItems(
    host: TinyBunnyRuntimeHost,
    journal: PendingTurnOverQueueClear,
  ): Promise<boolean> {
    if (journal.deletedItems.length === 0) {
      try {
        this.nativeQueue.clearPendingTurnOverClear(journal.id);
      } catch {
        // Best-effort cleanup.
      }
      return true;
    }

    const existingBeforeRestore = await host.cliService
      .listQueueMessages({ id: journal.sessionId })
      .catch(() => undefined);
    if (!existingBeforeRestore) {
      // Cannot inspect live upstream state -> preserve journal on disk for next retry!
      return false;
    }
    const existingRawItems = Array.isArray(existingBeforeRestore.items)
      ? existingBeforeRestore.items
      : [];
    const existingItemIds = new Set(existingRawItems.map((i) => i.itemId));
    const survivingUserIds = collectUserApiQueueItemIdsForTurnOver(
      existingRawItems,
      this.nativeQueue.getAllItemMetaMap(),
    );

    const sortedDeleted = [...journal.deletedItems].sort(
      (a, b) => a.originalIndex - b.originalIndex,
    );
    const mutableEntries = sortedDeleted.map((entry) => ({ ...entry }));
    const restoredByIndex: Array<{
      readonly originalIndex: number;
      readonly originalItemId: string;
      readonly newItemId: string;
    }> = [];
    const idReplacementMap = new Map<string, string>();
    const resolvedConv = this.resolveConversationByRuntimeSessionId(
      journal.sessionId,
    );

    for (let i = 0; i < mutableEntries.length; i += 1) {
      const deleted = mutableEntries[i];
      if (!deleted) continue;
      const activeId = deleted.restoredItemId ?? deleted.originalItemId;

      // Already live in upstream (either never deleted before crash/error, or already restored in
      // an interrupted earlier rollback): include in restoredByIndex/idReplacementMap so full FIFO
      // ordering is STILL restored on retry (`bb91f6569ed8`)!
      if (existingItemIds.has(activeId)) {
        if (deleted.restoredItemId || deleted.state === 'restored') {
          restoredByIndex.push({
            originalIndex: deleted.originalIndex,
            originalItemId: deleted.originalItemId,
            newItemId: activeId,
          });
          idReplacementMap.set(deleted.originalItemId, activeId);
        }
        continue;
      }

      // Re-validate owned host attachments before re-enqueueing (`f47114fb7e6b`): NEVER bypass
      // boundary/artifact-authorization validation via raw cached paths when `deleted.meta` has refs!
      let verifiedAttachments: AttachmentInput[] = [];
      if (deleted.meta && deleted.meta.attachments.length > 0) {
        try {
          verifiedAttachments = this.resolveOwnedAttachments(
            deleted.meta.attachments,
          ).map((r) => r.upstream);
        } catch (attErr) {
          console.warn(
            `[tiny-bunny-core] Refusing to re-enqueue rolled-back item (${deleted.originalItemId}) because attachment validation failed: ${attErr instanceof Error ? attErr.message : String(attErr)}`,
          );
          if (resolvedConv) {
            this.appendNoticeOnce(resolvedConv.source, {
              id: `msg-n-rollback-att-${deleted.originalItemId}`,
              tone: 'error',
              text: '翻篇失败恢复排队消息时发现原附件已失效或目录授权变更，已停止自动重投，请核对后重新提交。',
            });
          }
          return false;
        }
      } else if (deleted.attachments.length > 0) {
        // Unattributed item without host attachment refs: verify each local path stays authorized.
        const authorizedRoots = this.getAuthorizedFolderPaths();
        for (const att of deleted.attachments) {
          const fp = att.local?.filePath;
          if (
            typeof fp === 'string' &&
            fp.trim() &&
            verifyLocalFileBoundary(
              fp,
              undefined,
              authorizedRoots,
              this.workspaceAliases,
            ).fileStatus === 'available'
          ) {
            verifiedAttachments.push(att);
          } else {
            if (resolvedConv) {
              this.appendNoticeOnce(resolvedConv.source, {
                id: `msg-n-rollback-att-${deleted.originalItemId}`,
                tone: 'error',
                text: '翻篇失败恢复排队消息时无法验证原附件访问权限，已停止自动重投，请核对后重新提交。',
              });
            }
            return false;
          }
        }
      }

      const clientIntent = deleted.clientIntent ?? deleted.meta?.clientIntent;
      const reviewRequest =
        deleted.reviewRequest ?? deleted.meta?.reviewRequest;

      try {
        const reEnqueued = await host.cliService.enqueueMessage({
          id: journal.sessionId,
          content: deleted.content,
          ...(verifiedAttachments.length > 0
            ? { attachments: verifiedAttachments }
            : {}),
          ...(clientIntent ? { clientIntent } : {}),
          ...(reviewRequest ? { reviewRequest } : {}),
          clientRequestId: `${journal.id}-restore-${deleted.originalItemId}`,
        });
        const newItemId = reEnqueued.itemId?.trim();
        if (!newItemId) return false;
        restoredByIndex.push({
          originalIndex: deleted.originalIndex,
          originalItemId: deleted.originalItemId,
          newItemId,
        });
        idReplacementMap.set(deleted.originalItemId, newItemId);
        existingItemIds.add(newItemId);
        const restoredMeta = deleted.meta
          ? {
              ...deleted.meta,
              itemId: newItemId,
            }
          : undefined;
        if (restoredMeta) {
          this.nativeQueue.setItemMeta(restoredMeta);
          if (newItemId !== deleted.originalItemId) {
            this.nativeQueue.deleteItemMeta(deleted.originalItemId);
            this.nativeQueue.clearPendingEdit(deleted.originalItemId);
            this.nativeQueue.clearPendingInvalidCancellation(
              deleted.originalItemId,
            );
            this.updateRequestDedupeForRestoredQueueItem(
              journal.conversationId,
              restoredMeta.requestId,
              deleted.originalItemId,
              newItemId,
            );
          }
        }
        // Checkpoint progress in journal preserving `originalItemId` & recording `restoredItemId`
        // so interrupted rollbacks never duplicate AND still restore exact original order (`bb91f6569ed8`)!
        mutableEntries[i] = {
          ...deleted,
          restoredItemId: newItemId,
          state: 'restored',
          ...(restoredMeta ? { meta: restoredMeta } : {}),
        };
        try {
          this.nativeQueue.setPendingTurnOverClear({
            ...journal,
            deletedItems: mutableEntries,
          });
        } catch {
          // Best-effort progress checkpoint.
        }
      } catch (restoreErr) {
        console.warn(
          `[tiny-bunny-core] Failed to restore deleted queued item (${deleted.originalItemId}) after turn-over rollback: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
        );
        return false;
      }
    }

    // Reorder restored + surviving items back to exact original FIFO order (preserving both user
    // AND coexisting non-`api` relative order via `originalOrderIds`, `0c2e564e8d2c` / `1c4a944b00c3`).
    // Treat reorder failure as incomplete rollback (keep journal so retry finishes ordering!).
    if (
      restoredByIndex.length > 0 ||
      (journal.originalOrderIds?.length ?? 0) > 1
    ) {
      try {
        const afterRestore = await host.cliService.listQueueMessages({
          id: journal.sessionId,
        });
        const rawItems = Array.isArray(afterRestore.items)
          ? afterRestore.items
          : [];
        const liveRawIdSet = new Set(rawItems.map((i) => i.itemId));
        let completeOrder: string[];
        if (journal.originalOrderIds && journal.originalOrderIds.length > 0) {
          const ordered: string[] = [];
          const placed = new Set<string>();
          for (const origId of journal.originalOrderIds) {
            const mappedId = idReplacementMap.get(origId) ?? origId;
            if (liveRawIdSet.has(mappedId) && !placed.has(mappedId)) {
              ordered.push(mappedId);
              placed.add(mappedId);
            }
          }
          for (const item of rawItems) {
            if (!placed.has(item.itemId)) {
              ordered.push(item.itemId);
              placed.add(item.itemId);
            }
          }
          // Upstream `reorderQueue` accepts visible user items (and preserves system slots); filter
          // strictly to user-manageable items if upstream only accepts non-system IDs, matching
          // `buildCompleteUpstreamReorderIds` when non-api items exist.
          const metaMap = this.nativeQueue.getAllItemMetaMap();
          const userOrdered = ordered.filter((id) => {
            const raw = rawItems.find((item) => item.itemId === id);
            return raw
              ? isUserManageableNativeQueueItem(raw, metaMap.get(id))
              : false;
          });
          completeOrder = buildCompleteUpstreamReorderIds(
            rawItems,
            userOrdered,
            metaMap,
          );
        } else {
          const restoredIdSet = new Set(
            restoredByIndex.map((r) => r.newItemId),
          );
          const survivingOrder = survivingUserIds.filter(
            (id) => !restoredIdSet.has(id),
          );
          const mergedUserOrder: string[] = [];
          let survivingCursor = 0;
          const restoredMap = new Map(
            restoredByIndex.map((r) => [r.originalIndex, r.newItemId]),
          );
          const totalUserSlots = restoredByIndex.length + survivingOrder.length;
          for (let slot = 0; slot < totalUserSlots; slot += 1) {
            const restoredAtSlot = restoredMap.get(slot);
            if (restoredAtSlot) {
              mergedUserOrder.push(restoredAtSlot);
            } else if (survivingCursor < survivingOrder.length) {
              const nextSurviving = survivingOrder[survivingCursor++];
              if (nextSurviving !== undefined) {
                mergedUserOrder.push(nextSurviving);
              }
            }
          }
          for (const r of restoredByIndex) {
            if (!mergedUserOrder.includes(r.newItemId))
              mergedUserOrder.push(r.newItemId);
          }
          while (survivingCursor < survivingOrder.length) {
            const nextSurviving = survivingOrder[survivingCursor++];
            if (nextSurviving !== undefined) {
              mergedUserOrder.push(nextSurviving);
            }
          }
          completeOrder = buildCompleteUpstreamReorderIds(
            rawItems,
            mergedUserOrder,
            this.nativeQueue.getAllItemMetaMap(),
          );
        }
        const currentOrder = rawItems.map((i) => i.itemId);
        const needsReorder =
          completeOrder.length > 1 &&
          completeOrder.some((id, idx) => currentOrder[idx] !== id);
        if (needsReorder) {
          await host.cliService.reorderQueue({
            id: journal.sessionId,
            itemIds: completeOrder,
          });
        }
      } catch (reorderErr) {
        console.warn(
          `[tiny-bunny-core] Failed to restore original FIFO order after turn-over rollback (retaining journal for retry): ${reorderErr instanceof Error ? reorderErr.message : String(reorderErr)}`,
        );
        return false;
      }
    }

    try {
      this.nativeQueue.clearPendingTurnOverClear(journal.id);
    } catch {
      // Best-effort journal clear after restore.
    }
    await this.refreshNativeQueueProjection(
      journal.conversationId,
      host,
      journal.sessionId,
    ).catch(() => undefined);
    return true;
  }

  /**
   * Reconciles all active conversations' native queues and persisted in-flight operations
   * after process startup, crash recovery, or runtime reconnect:
   * - Rolls back any interrupted turn-over queue cleanup journal if segment did not flip.
   * - Reconciles any interrupted queued-item edit (`pendingEdits`) against BOTH content & attachments.
   * - Restores host metadata (`attachments`, `folders`, `folderGrantGenerations`) when an
   *   `enqueue`/`steer` crashed between SQLite commit and `setItemMeta`, retaining ops if queue
   *   was temporarily unreadable or item transiently claimed so folder auth never silently misses!
   * - Confirmed queued in SQLite -> retained in `GET /queue` without spurious revision bumps.
   * - Still active in upstream -> re-attached for live streaming echo (only matching correlated ops).
   * - Confirmed completed in upstream history -> backfilled ONCE cleanly & restores requestDedupe.
   * - Unconfirmable execution outcome -> explicitly surfaced as unknown (`UNKNOWN_EXECUTION_STATUS`
   *   + warning notice + per-conversation retry block) so the user can inspect before retrying.
   */
  async reconcileNativeQueuesAndInFlightOperations(
    host?: TinyBunnyRuntimeHost,
  ): Promise<void> {
    const activeHost = host ?? this.runtimeHost;
    if (!this.usesNativeRuntimeQueue() || !activeHost || this.closed) return;

    const targets: Array<{
      readonly conversationId: ConversationId;
      readonly source: Conversation;
      readonly turnKey: string;
      readonly sessionId: string;
    }> = [];
    if (this.bunnyMainSessionId) {
      targets.push({
        conversationId: BUNNY_CONVERSATION_ID,
        source: { kind: 'bunny' },
        turnKey: BUNNY_CONVERSATION_ID,
        sessionId: this.bunnyMainSessionId,
      });
    }
    for (const [appId, binding] of this.miniAppRuntimeSessions.entries()) {
      targets.push({
        conversationId: toMiniAppConversationId(appId),
        source: { kind: 'miniapp', appId },
        turnKey: `miniapp:${appId}`,
        sessionId: binding.runtimeSessionId,
      });
    }

    // Global Step 0 (`b2f75eb1310c`): reconcile ALL persisted turn-over journals across active
    // AND retired MiniApp sessions (e.g., if MiniApp turn-over committed `state.json` and rotated
    // hidden sessionId before clearing the old session's cleanup journal!).
    const targetByConvId = new Map(
      targets.map((t) => [t.conversationId, t] as const),
    );
    for (const journal of this.nativeQueue.listAllPendingTurnOverClears()) {
      if (this.closed || this.runtimeHost !== activeHost) return;
      let currentSeg: string | undefined;
      try {
        const resolved = this.resolvePublicConversation(journal.conversationId);
        currentSeg = this.currentSegmentId(resolved.source);
      } catch {
        currentSeg = undefined;
      }
      if (!currentSeg || journal.segmentId !== currentSeg) {
        // Turn-over ALREADY committed (or conversation retired) -> prune leftover journal & metadata!
        try {
          this.nativeQueue.clearPendingTurnOverClear(
            journal.id,
            journal.deletedItems.flatMap((d) =>
              d.restoredItemId
                ? [d.originalItemId, d.restoredItemId]
                : [d.originalItemId],
            ),
          );
        } catch {
          // Best-effort cleanup.
        }
        continue;
      }
      const activeTarget = targetByConvId.get(journal.conversationId);
      if (activeTarget && activeTarget.sessionId === journal.sessionId) {
        // Turn-over did NOT commit before crash -> restore all journaled deleted items!
        await this.restoreJournaledQueueItems(activeHost, journal).catch(
          () => undefined,
        );
      }
    }

    for (const target of targets) {
      if (this.closed || this.runtimeHost !== activeHost) return;
      const currentSegmentId = this.currentSegmentId(target.source);

      // 1. Read authoritative native queue items from SQLite.
      let listedItems: readonly QueuedMessageItemView[] = [];
      let queuePaused = false;
      let queueReadable = false;
      try {
        const listed = await activeHost.cliService.listQueueMessages({
          id: target.sessionId,
        });
        listedItems = Array.isArray(listed.items) ? listed.items : [];
        queuePaused = listed.paused === true;
        queueReadable = true;
      } catch {
        // Leave queueReadable = false so unconfirmed enqueue/steer ops are retained for later recovery.
      }

      let activeTurn:
        | Awaited<
            ReturnType<TinyBunnyRuntimeHost['cliService']['getActiveTurn']>
          >
        | undefined;
      let activeTurnChecked = false;
      try {
        activeTurn = await activeHost.cliService.getActiveTurn(
          target.sessionId,
        );
        activeTurnChecked = true;
      } catch {
        // Leave activeTurnChecked = false so a transient read failure does not clear live status.
      }
      if (activeTurn?.turnId) {
        this.activeRuntimeTurnBySession.set(target.sessionId, {
          turnId: activeTurn.turnId,
        });
      }

      // 2. Reconcile any interrupted `PATCH /queue/:id` (`pendingEdits`) against BOTH content & attachments.
      //    If an active turn is running and `liveItem` is transiently omitted (e.g. `claimed` head blink),
      //    KEEP `pendingEdit` instead of prematurely discarding it (`034f85c9545d`)!
      if (queueReadable) {
        for (const pendingEdit of this.nativeQueue.listPendingEditsForSession(
          target.sessionId,
        )) {
          const liveItem = listedItems.find(
            (item) => item.itemId === pendingEdit.itemId,
          );
          if (!liveItem) {
            if (!activeTurn?.turnId) {
              try {
                this.nativeQueue.clearPendingEdit(pendingEdit.itemId);
              } catch {
                // Best-effort cleanup.
              }
            }
            continue;
          }
          this.reconcilePendingEditAgainstUpstreamItem(pendingEdit, liveItem);
        }
      }

      const pendingInFlight = this.nativeQueue.listInFlightForConversation(
        target.conversationId,
      );
      const matchedFallbackQueueIds = new Set<string>();
      const remainingInFlight: PersistedInFlightOperation[] = [];

      // 3. Reconcile Case A (confirmed queued in SQLite) FIRST so recovered items restore
      //    their `NativeQueueItemMeta` (attachments, folders, folderGrantGenerations) before
      //    folder authorization enforcement and initial projection!
      for (const op of pendingInFlight) {
        if (
          op.segmentId !== currentSegmentId ||
          op.sessionId !== target.sessionId
        ) {
          try {
            this.nativeQueue.clearInFlight(op.id);
          } catch {
            // Best-effort cleanup for obsolete segment/session.
          }
          continue;
        }

        if (queueReadable) {
          const recovered = this.findCrashRecoveredQueueItemForOp(
            op,
            listedItems,
            matchedFallbackQueueIds,
          );
          if (recovered) {
            const queuedItemId = recovered.item.itemId;
            if (!recovered.strongMatch) {
              matchedFallbackQueueIds.add(queuedItemId);
            }
            let restoredMeta = this.nativeQueue.getItemMeta(queuedItemId);
            if (!restoredMeta) {
              const enqueuedAt =
                typeof recovered.item.createdAt === 'number' &&
                Number.isFinite(recovered.item.createdAt)
                  ? new Date(recovered.item.createdAt).toISOString()
                  : op.at;
              restoredMeta = {
                itemId: queuedItemId,
                conversationId: target.conversationId,
                sessionId: target.sessionId,
                segmentId: currentSegmentId,
                requestId: op.requestId ?? `recovered-${queuedItemId}`,
                enqueuedAt,
                text: op.text,
                ...(op.promptContent !== undefined
                  ? { promptContent: op.promptContent }
                  : {}),
                attachments: (op.attachments ?? []).map((a) => ({ ...a })),
                folders: (op.folders ?? []).map((f) => ({ ...f })),
                folderGrantGenerations: {
                  ...(op.folderGrantGenerations ?? {}),
                },
              };
              this.nativeQueue.setItemMeta(restoredMeta);
            }
            // Only restore authoritative requestDedupe receipt on strong ID correlation (`queueItemId` / `meta`),
            // avoiding fabricating a confirmed receipt from heuristic content match alone.
            if (recovered.strongMatch && op.requestId && op.fingerprint) {
              this.persistRequestDedupeBestEffortAfterAdmission(
                target.conversationId,
                {
                  requestId: op.requestId,
                  fingerprint: op.fingerprint,
                  result: {
                    deliveryMode: 'enqueue',
                    requestId: op.requestId,
                    message: {
                      id: restoredMeta.itemId,
                      enqueuedAt: restoredMeta.enqueuedAt,
                      text: restoredMeta.text,
                      attachments: restoredMeta.attachments.map((a) => ({
                        ...a,
                      })),
                      folders: restoredMeta.folders.map((f) => ({ ...f })),
                    },
                  },
                  queuedMessageId: restoredMeta.itemId,
                },
              );
            }
            this.nativeQueue.clearInFlight(op.id);
            continue;
          }
        }

        // CRITICAL (`34eaabf42d4f` + `44f0cd9bc4b8`): If an enqueue/steer op WITHOUT a confirmed
        // `turnId` carries folder authorization metadata and either `listQueueMessages` failed
        // transiently (`!queueReadable`) OR an active turn could be causing a transient `claimed`
        // blink on the FIFO head, RETAIN `op` in `inFlight` so the next queue refresh recovers it!
        // Ops that ALREADY have a confirmed `turnId` (e.g. activated steer) proceed to turn/history checks!
        if (
          !op.turnId &&
          (op.deliveryMode === 'enqueue' || op.deliveryMode === 'steer') &&
          (op.folders?.length ?? 0) > 0 &&
          (!queueReadable || Boolean(activeTurn?.turnId))
        ) {
          continue;
        }

        remainingInFlight.push(op);
      }

      // 4. Safety net: cancel any remaining unattributed `source === 'api'` item carrying a
      //    host-generated trailing `[Folders: ... (folder: path)]` suffix without recoverable metadata.
      const confirmedDeletedIds = new Set<string>();
      if (queueReadable) {
        for (const item of listedItems) {
          if (item.source !== 'api') continue;
          if (this.nativeQueue.getItemMeta(item.itemId)) continue;
          if (!hasStructuredHostFolderSuffix(item.content ?? '')) continue;
          try {
            await activeHost.cliService.deleteQueueItem({
              id: target.sessionId,
              itemId: item.itemId,
            });
            confirmedDeletedIds.add(item.itemId);
            this.appendNoticeOnce(target.source, {
              id: `msg-n-auth-unverified-${item.itemId}`,
              tone: 'error',
              text: '检测到缺少目录授权元数据的排队消息，为保障目录隔离已自动撤销，请重新提交。',
            });
          } catch (error) {
            const code = extractUpstreamQueueErrorCode(error).toLowerCase();
            if (code === 'queue_item_not_found' || code === 'not_found') {
              confirmedDeletedIds.add(item.itemId);
            } else {
              const isRunningItem = this.activeRuntimeTurnBySession
                .get(target.sessionId)
                ?.queueItemIds?.includes(item.itemId);
              if (!isRunningItem) {
                try {
                  this.nativeQueue.markPendingInvalidCancellation({
                    itemId: item.itemId,
                    conversationId: target.conversationId,
                    sessionId: target.sessionId,
                    invalidFolderNames: ['未验证授权目录'],
                    at: new Date().toISOString(),
                  });
                } catch {
                  // Best-effort tracking.
                }
              }
            }
          }
        }
      }

      // 5. Enforce folder authorization across all existing + recovered metadata and retry
      //    any persisted pending invalid cancellations before emitting projection!
      const cancelledIds = await this.cancelNativeQueuedItemsForInvalidFolders(
        activeHost,
        undefined,
        { skipProjectionRefresh: true },
      ).catch(() => new Set<string>());
      for (const id of cancelledIds) confirmedDeletedIds.add(id);

      // 6. Re-read & apply authoritative queue snapshot after recoveries & auth cancellations.
      //    If re-read fails transiently after deletions, NEVER publish the stale pre-deletion list!
      if (queueReadable) {
        let refreshedOk = false;
        try {
          const refreshed = await activeHost.cliService.listQueueMessages({
            id: target.sessionId,
          });
          listedItems = Array.isArray(refreshed.items) ? refreshed.items : [];
          queuePaused = refreshed.paused === true;
          refreshedOk = true;
        } catch {
          if (confirmedDeletedIds.size > 0) {
            listedItems = listedItems.filter(
              (item) => !confirmedDeletedIds.has(item.itemId),
            );
          }
        }
        if (refreshedOk || confirmedDeletedIds.size === 0) {
          try {
            const result = this.nativeQueue.applyUpstreamSnapshot(
              target.conversationId,
              listedItems,
              { paused: queuePaused },
            );
            if (result.changed) {
              this.queueEvents.emit(result.queue);
            }
          } catch {
            // Keep reconciliation moving if projection persistence fails transiently.
          }
        }
      }

      let activeTurnAttached = false;
      let historyMessages:
        | readonly NonNullable<
            Awaited<
              ReturnType<TinyBunnyRuntimeHost['cliService']['getMessages']>
            >['messages']
          >[number][]
        | undefined;
      let historyReadAttempted = false;
      const loadHistoryOnce = async () => {
        if (historyReadAttempted) return historyMessages;
        historyReadAttempted = true;
        try {
          const resp = await activeHost.cliService.getMessages({
            id: target.sessionId,
            limit: 100,
          });
          historyMessages = Array.isArray(resp.messages) ? resp.messages : [];
        } catch {
          historyMessages = undefined;
        }
        return historyMessages;
      };

      const existingMessages =
        target.source.kind === 'bunny'
          ? this.state.bunny.messages
          : this.ensureMiniAppDetail(target.source.appId).messages;
      const projectedMessageKeys = new Set(
        this.state.bunnyProjectedRuntimeMessageIds,
      );

      for (const op of remainingInFlight) {
        // Case B: Still actively running in upstream runtime -> ONLY re-attach when `op.turnId`
        // explicitly matches `activeTurn.turnId` (never bind unconfirmed `enqueue`/`steer` ops
        // without a `turnId` to an unrelated active turn such as a background `<task-report>`!).
        if (
          activeTurn?.turnId &&
          op.turnId !== undefined &&
          activeTurn.turnId === op.turnId
        ) {
          activeTurnAttached = true;
          try {
            this.nativeQueue.updateInFlight(op.id, {
              turnId: activeTurn.turnId,
              phase: 'running',
            });
          } catch {
            // Best-effort update; op is already on disk with matching turnId.
          }
          if (
            !this.activeOwnedLiveTurnIds.has(activeTurn.turnId) &&
            !this.observedRuntimeTurnIds.has(activeTurn.turnId)
          ) {
            this.launchNativeRuntimeTurnObserver({
              host: activeHost,
              conversationId: target.conversationId,
              source: target.source,
              turnKey: target.turnKey,
              sessionId: target.sessionId,
              turnId: activeTurn.turnId,
              ...(op.queueItemId ? { queueItemIds: [op.queueItemId] } : {}),
              inFlightOpId: op.id,
              deliveryMode:
                op.deliveryMode === 'queued-drain' ? 'queued-drain' : 'send',
              ...(!op.queueItemId && op.text.trim()
                ? {
                    overrideUserMeta: {
                      id: `msg-rt-u-${activeTurn.turnId}`,
                      text: op.text,
                      attachments: op.attachments ?? [],
                      folders: op.folders ?? [],
                    },
                  }
                : {}),
            });
          }
          continue;
        }

        // Case C: Inspect durable history for a confirmed final reply to `op.turnId`.
        // Strictly distinguish a confirmed assistant reply (`msg-rt-a-${op.turnId}`) from a prior
        // unknown-outcome notice (`msg-unknown-${op.id}`) so an interrupted unknown-notice write
        // NEVER generates a false success receipt!
        if (op.turnId) {
          const hasCommittedAssistantReply = existingMessages.some(
            (m) => m.id === `msg-rt-a-${op.turnId}`,
          );
          if (hasCommittedAssistantReply) {
            if (op.requestId && op.fingerprint) {
              this.persistRequestDedupeBestEffortAfterAdmission(
                target.conversationId,
                {
                  requestId: op.requestId,
                  fingerprint: op.fingerprint,
                  result: {
                    deliveryMode:
                      op.deliveryMode === 'steer' ? 'steer' : 'send',
                    requestId: op.requestId,
                  },
                },
              );
            }
            this.nativeQueue.clearInFlight(op.id);
            continue;
          }

          const messages = await loadHistoryOnce();
          if (messages) {
            const occurrenceCounter = new Map<string, number>();
            const turnAssistantParts: Array<{
              readonly text: string;
              readonly msgKey: string;
              readonly at: string;
            }> = [];
            for (const msg of messages) {
              if (!msg || msg.turnId?.trim() !== op.turnId) continue;
              const visible = extractVisibleAssistantReportText(msg);
              if (!visible) continue;
              const msgKey = buildBunnyRuntimeMessageDedupeKey(
                msg,
                visible,
                occurrenceCounter,
              );
              turnAssistantParts.push({
                text: visible,
                msgKey,
                at: normalizeRuntimeMessageTimestamp(msg.timestamp),
              });
            }

            if (turnAssistantParts.length > 0) {
              const anyAlreadyProjectedKey =
                target.source.kind === 'bunny' &&
                turnAssistantParts.some((part) =>
                  projectedMessageKeys.has(part.msgKey),
                );
              if (!anyAlreadyProjectedKey) {
                const userMsgId = op.queueItemId
                  ? `msg-q-u-${op.queueItemId}`
                  : `msg-rt-u-${op.turnId}`;
                const curMsgs =
                  target.source.kind === 'bunny'
                    ? this.state.bunny.messages
                    : this.ensureMiniAppDetail(target.source.appId).messages;
                const hasUserMsg = curMsgs.some(
                  (m) =>
                    m.kind === 'user' &&
                    (m.id === userMsgId || m.text === op.text),
                );
                if (
                  !hasUserMsg &&
                  (op.text.trim() || (op.attachments?.length ?? 0) > 0)
                ) {
                  const restoredAtts = (op.attachments ?? []).map((a) => ({
                    ...a,
                  }));
                  this.appendConversationMessage(target.source, {
                    id: userMsgId,
                    at: op.at,
                    kind: 'user',
                    text: op.text,
                    attachments: toLegacyAttachments(restoredAtts),
                    ...(restoredAtts.length > 0
                      ? { attachmentRefs: restoredAtts }
                      : {}),
                    folders: (op.folders ?? []).map((f) => ({ ...f })),
                  });
                }
                const combinedText = turnAssistantParts
                  .map((p) => p.text)
                  .join('\n\n')
                  .trim();
                if (target.source.kind === 'bunny') {
                  this.recordBunnyProjectedRuntimeIds({
                    turnIds: [op.turnId],
                    messageIds: turnAssistantParts.map((p) => p.msgKey),
                    persist: false,
                  });
                }
                this.appendConversationMessage(target.source, {
                  id: `msg-rt-a-${op.turnId}`,
                  at: turnAssistantParts.at(-1)?.at ?? new Date().toISOString(),
                  kind: 'assistant',
                  phase: 'final',
                  text: combinedText,
                  artifacts: [],
                });
                this.refreshStatusAfterCardChange(target.source);
              } else if (target.source.kind === 'bunny') {
                this.recordBunnyProjectedRuntimeIds({
                  turnIds: [op.turnId],
                  persist: true,
                });
              }
              if (op.requestId && op.fingerprint) {
                this.persistRequestDedupeBestEffortAfterAdmission(
                  target.conversationId,
                  {
                    requestId: op.requestId,
                    fingerprint: op.fingerprint,
                    result: {
                      deliveryMode:
                        op.deliveryMode === 'steer' ? 'steer' : 'send',
                      requestId: op.requestId,
                    },
                  },
                );
              }
              this.nativeQueue.clearInFlight(op.id);
              continue;
            }
          }
        }

        // Case D: Cannot confirm whether execution completed -> surface UNKNOWN explicitly
        // and persist per-conversation retry block (`blockedUnknownRequests`) so another
        // conversation's unknown outcomes can NEVER evict this request's retry guard!
        const blockedTarget =
          op.requestId !== undefined
            ? { conversationId: target.conversationId, requestId: op.requestId }
            : undefined;
        if (!this.nativeQueue.hasReconciledUnknown(op.id)) {
          const preview = op.text.trim().slice(0, 60) || '上一条请求';
          const noticeId = `msg-unknown-${op.id}`;
          const curMsgs =
            target.source.kind === 'bunny'
              ? this.state.bunny.messages
              : this.ensureMiniAppDetail(target.source.appId).messages;
          const alreadyHasNotice = curMsgs.some((m) => m.id === noticeId);
          if (!alreadyHasNotice) {
            this.appendConversationMessage(target.source, {
              id: noticeId,
              at: new Date().toISOString(),
              kind: 'notice',
              tone: 'error',
              text: `上次请求执行结果未知（进程中断或重连后无法确认是否已完成）：「${preview}」。请先核对对话记录或工作区文件后再决定是否重试。`,
            });
          }
          this.setConversationStatus(target.source, UNKNOWN_EXECUTION_STATUS);
          this.nativeQueue.markReconciledUnknown(op.id, blockedTarget);
          if (blockedTarget) {
            this.removeRequestDedupeEntry(
              blockedTarget.conversationId,
              blockedTarget.requestId,
            );
          }
        } else {
          if (
            blockedTarget &&
            !this.nativeQueue.hasBlockedUnknownRequest(
              blockedTarget.conversationId,
              blockedTarget.requestId,
            )
          ) {
            this.nativeQueue.markReconciledUnknown(op.id, blockedTarget);
            this.removeRequestDedupeEntry(
              blockedTarget.conversationId,
              blockedTarget.requestId,
            );
          } else {
            this.nativeQueue.clearInFlight(op.id);
          }
        }
      }

      // Independently observe any active upstream turn that wasn't already correlated to an in-flight op.
      const currentTrackedTurn = this.activeRuntimeTurnBySession.get(
        target.sessionId,
      );
      if (
        !activeTurnAttached &&
        activeTurn?.turnId &&
        (!currentTrackedTurn ||
          currentTrackedTurn.turnId === activeTurn.turnId) &&
        !this.activeOwnedLiveTurnIds.has(activeTurn.turnId) &&
        !this.observedRuntimeTurnIds.has(activeTurn.turnId)
      ) {
        this.launchNativeRuntimeTurnObserver({
          host: activeHost,
          conversationId: target.conversationId,
          source: target.source,
          turnKey: target.turnKey,
          sessionId: target.sessionId,
          turnId: activeTurn.turnId,
          deliveryMode: 'queued-drain',
        });
      } else if (
        activeTurnChecked &&
        !activeTurn?.turnId &&
        !this.isConversationBusy(target.turnKey) &&
        this.getConversationStatus(target.source).state === 'working'
      ) {
        this.refreshStatusAfterCardChange(target.source);
      }
    }
  }

  private launchNativeRuntimeTurnObserver(input: {
    readonly host: TinyBunnyRuntimeHost;
    readonly conversationId: ConversationId;
    readonly source: Conversation;
    readonly turnKey: string;
    readonly sessionId: string;
    readonly turnId: string;
    readonly queueItemIds?: readonly string[];
    readonly inFlightOpId?: string;
    readonly deliveryMode: 'queued-drain' | 'steer' | 'send';
    readonly acceptedDeliveryMode?: 'send' | 'steer';
    readonly overrideUserMeta?: {
      readonly id: string;
      readonly text: string;
      readonly attachments: readonly AttachmentRef[];
      readonly folders: readonly FolderRef[];
    };
    readonly completionPromise?: Promise<unknown>;
  }): void {
    if (
      this.closed ||
      this.activeOwnedLiveTurnIds.has(input.turnId) ||
      this.observedRuntimeTurnIds.has(input.turnId)
    ) {
      return;
    }
    this.observedRuntimeTurnIds.add(input.turnId);
    const trackedWake = this.externalWakeTurnStatusBySession.get(
      input.sessionId,
    );
    if (trackedWake && trackedWake.turnId === input.turnId) {
      this.externalWakeTurnStatusBySession.delete(input.sessionId);
    }
    if (this.observedRuntimeTurnIds.size > 500) {
      const oldest = this.observedRuntimeTurnIds.values().next().value;
      if (oldest !== undefined) this.observedRuntimeTurnIds.delete(oldest);
    }
    const queueItemIds = (input.queueItemIds ?? []).filter(
      (id) => id.trim().length > 0,
    );
    const primaryQueueItemId = queueItemIds[0];
    if (input.source.kind === 'bunny') {
      this.activeBunnyUserTurnIds.add(input.turnId);
    }
    for (const id of queueItemIds) {
      this.observedQueueItemIds.add(id);
    }

    const controller = new AbortController();
    // Capture ONLY an already-in-flight enqueue/steer metadata commit OR active turn-over gate
    // synchronously at launch time (NEVER reading a later `stop` lock tail!) and race it with
    // `controller.signal` so concurrent `stopCurrent` / `turnOver` can NEVER deadlock.
    const pendingMetaCommit =
      this.pendingQueueMetaCommits.get(input.turnKey) ??
      this.turnOverInProgressByKey.get(input.turnKey);
    const expectedSegmentId = this.currentSegmentId(input.source);
    const streamTracker = {
      assistantId: `msg-rt-a-${input.turnId}`,
      emittedDelta: false,
    };
    const opId = input.inFlightOpId ?? `op-turn-${input.turnId}`;
    const trackedBunnyTurnIds = new Set<string>(
      input.source.kind === 'bunny' ? [input.turnId] : [],
    );
    const seenRuntimeMessageIds: string[] = [];
    let resolvedRuntimeTurnId = input.turnId;
    let enteredExecution = false;
    let terminalOutcome:
      | 'final'
      | 'waiting'
      | 'background'
      | 'aborted'
      | 'stream-interrupted'
      | 'empty'
      | 'error' = 'aborted';

    let observerPromise!: Promise<void>;
    observerPromise = (async (): Promise<void> => {
      try {
        // Yield one microtask so `observerPromise` is guaranteed registered in
        // `activeNativeTurnObservers` and `activeTurnPromisesByKey` before `finally` can run.
        await Promise.resolve();

        if (pendingMetaCommit) {
          await this.waitWithAbort(pendingMetaCommit, controller.signal);
        }
        if (
          this.closed ||
          controller.signal.aborted ||
          this.currentSegmentId(input.source) !== expectedSegmentId
        ) {
          const reason = this.abortReasons.get(controller);
          if (
            !this.closed &&
            (reason === 'stop-confirmed' || reason === 'turn-over')
          ) {
            try {
              this.nativeQueue.clearInFlight(opId);
            } catch {
              // Best-effort cleanup.
            }
          }
          return;
        }

        enteredExecution = true;
        this.activeTurnControllers.set(input.turnKey, controller);
        this.activeTurnExecutionKind.set(input.turnKey, 'live');
        this.setConversationStatus(input.source, WORKING_STATUS);

        const existingMsgs =
          input.source.kind === 'bunny'
            ? this.state.bunny.messages
            : this.ensureMiniAppDetail(input.source.appId).messages;
        const primaryMeta = primaryQueueItemId
          ? this.nativeQueue.getItemMeta(primaryQueueItemId)
          : undefined;
        let combinedUserText =
          input.overrideUserMeta?.text ?? primaryMeta?.text ?? '';

        if (input.overrideUserMeta) {
          const userMsgId = input.overrideUserMeta.id;
          if (
            !existingMsgs.some((m) => m.id === userMsgId) &&
            (input.overrideUserMeta.text ||
              input.overrideUserMeta.attachments.length > 0)
          ) {
            this.appendConversationMessage(input.source, {
              id: userMsgId,
              at: new Date().toISOString(),
              kind: 'user',
              text: input.overrideUserMeta.text,
              attachments: toLegacyAttachments(
                input.overrideUserMeta.attachments,
              ),
              ...(input.overrideUserMeta.attachments.length > 0
                ? {
                    attachmentRefs: input.overrideUserMeta.attachments.map(
                      (a) => ({ ...a }),
                    ),
                  }
                : {}),
              folders: input.overrideUserMeta.folders.map((f) => ({ ...f })),
            });
          }
        } else if (queueItemIds.length > 0) {
          const textParts: string[] = [];
          const missingMetaItemIds: string[] = [];
          for (const itemId of queueItemIds) {
            const meta = this.nativeQueue.getItemMeta(itemId);
            if (!meta) {
              missingMetaItemIds.push(itemId);
              continue;
            }
            if (meta.text) textParts.push(meta.text);
            const userMsgId = `msg-q-u-${itemId}`;
            const curMsgs =
              input.source.kind === 'bunny'
                ? this.state.bunny.messages
                : this.ensureMiniAppDetail(input.source.appId).messages;
            if (
              !curMsgs.some((m) => m.id === userMsgId) &&
              (meta.text || meta.attachments.length > 0)
            ) {
              this.appendConversationMessage(input.source, {
                id: userMsgId,
                at: new Date().toISOString(),
                kind: 'user',
                text: meta.text,
                attachments: toLegacyAttachments(meta.attachments),
                ...(meta.attachments.length > 0
                  ? { attachmentRefs: meta.attachments.map((a) => ({ ...a })) }
                  : {}),
                folders: meta.folders.map((f) => ({ ...f })),
              });
            }
          }
          if (textParts.length > 0) {
            combinedUserText = textParts.join('\n\n');
          }
          // Fallback for confirmed user queue items whose host metadata was lost before startup
          // (even in multi-item turns where another item had metadata): recover sanitized user
          // prompt text from upstream session history for this turnId!
          const firstMissingMetaItemId = missingMetaItemIds[0];
          if (firstMissingMetaItemId) {
            try {
              const hist = await input.host.cliService.getMessages({
                id: input.sessionId,
                limit: 30,
              });
              const histMsgs = Array.isArray(hist.messages)
                ? hist.messages
                : [];
              const userPromptParts = histMsgs
                .filter(
                  (m) =>
                    m && m.role === 'user' && m.turnId?.trim() === input.turnId,
                )
                .map((m) => sanitizeFallbackNativeQueueText(m.msgContent ?? ''))
                .filter((t) => t.length > 0 && !textParts.includes(t));
              const recoveredText = userPromptParts.join('\n\n').trim();
              if (recoveredText) {
                combinedUserText = combinedUserText
                  ? `${combinedUserText}\n\n${recoveredText}`
                  : recoveredText;
                const fallbackUserMsgId = `msg-q-u-${firstMissingMetaItemId}`;
                const curMsgs =
                  input.source.kind === 'bunny'
                    ? this.state.bunny.messages
                    : this.ensureMiniAppDetail(input.source.appId).messages;
                if (!curMsgs.some((m) => m.id === fallbackUserMsgId)) {
                  this.appendConversationMessage(input.source, {
                    id: fallbackUserMsgId,
                    at: new Date().toISOString(),
                    kind: 'user',
                    text: recoveredText,
                    attachments: [],
                    folders: [],
                  });
                }
              }
            } catch {
              // Post-turn fallback inside `consumeLiveSessionStream` will retry history recovery.
            }
          }
        }

        const missingMetaFirstId = queueItemIds.find(
          (id) => !this.nativeQueue.getItemMeta(id),
        );
        const existingInFlight = this.nativeQueue.getInFlight(opId);
        const preservedRequestId =
          existingInFlight?.requestId ?? primaryMeta?.requestId;
        const preservedFingerprint = existingInFlight?.fingerprint;
        try {
          this.nativeQueue.recordInFlight({
            id: opId,
            conversationId: input.conversationId,
            sessionId: input.sessionId,
            segmentId: expectedSegmentId,
            ...(preservedRequestId ? { requestId: preservedRequestId } : {}),
            ...(preservedFingerprint
              ? { fingerprint: preservedFingerprint }
              : {}),
            turnId: input.turnId,
            ...(primaryQueueItemId
              ? { queueItemId: primaryQueueItemId }
              : existingInFlight?.queueItemId
                ? { queueItemId: existingInFlight.queueItemId }
                : {}),
            deliveryMode: input.deliveryMode,
            text: combinedUserText || existingInFlight?.text || '',
            ...(existingInFlight?.promptContent !== undefined
              ? { promptContent: existingInFlight.promptContent }
              : primaryMeta?.promptContent !== undefined
                ? { promptContent: primaryMeta.promptContent }
                : {}),
            ...(primaryMeta?.attachments
              ? { attachments: primaryMeta.attachments }
              : existingInFlight?.attachments
                ? { attachments: existingInFlight.attachments }
                : {}),
            ...(primaryMeta?.folders
              ? { folders: primaryMeta.folders }
              : existingInFlight?.folders
                ? { folders: existingInFlight.folders }
                : {}),
            ...(primaryMeta?.folderGrantGenerations
              ? { folderGrantGenerations: primaryMeta.folderGrantGenerations }
              : existingInFlight?.folderGrantGenerations
                ? {
                    folderGrantGenerations:
                      existingInFlight.folderGrantGenerations,
                  }
                : {}),
            at: existingInFlight?.at ?? new Date().toISOString(),
            phase: 'running',
          });
        } catch (persistErr) {
          console.warn(
            `[tiny-bunny-core] Failed to persist observer inFlight record (${opId}): ${persistErr instanceof Error ? persistErr.message : String(persistErr)}`,
          );
        }

        const pendingDirectCardIdsBeforeTurn =
          this.getDirectPendingCardIdsForConversation(input.source);

        const resumed = await input.host.cliService.resumeSession({
          id: input.sessionId,
        });
        if (!resumed.ok) {
          throw new Error(`${resumed.body.key}: ${resumed.body.message}`);
        }

        const outcome = await this.consumeLiveSessionStream({
          host: input.host,
          source: input.source,
          segmentId: expectedSegmentId,
          targetSessionId: input.sessionId,
          requestedTurnId: input.turnId,
          stream: resumed.source,
          signal: controller.signal,
          streamTracker,
          trackedBunnyTurnIds,
          seenRuntimeMessageIds,
          pendingDirectCardIdsBeforeTurn,
          allowHistoryFallbackForTurnId: input.turnId,
          ...(missingMetaFirstId
            ? { recoverMissingUserPromptMsgId: `msg-q-u-${missingMetaFirstId}` }
            : {}),
          ...(primaryQueueItemId
            ? { currentUserMessageId: `msg-q-u-${primaryQueueItemId}` }
            : input.overrideUserMeta
              ? { currentUserMessageId: input.overrideUserMeta.id }
              : {}),
          folders:
            input.overrideUserMeta?.folders ?? primaryMeta?.folders ?? [],
          ...(input.completionPromise
            ? { completionPromise: input.completionPromise }
            : {}),
        });
        resolvedRuntimeTurnId = outcome.resolvedRuntimeTurnId;
        terminalOutcome = outcome.terminalOutcome;

        // Preserve `inFlight` on shutdown (`this.closed`) or unconfirmed abort (`stop-pending`)
        // so restart/reconnect reconciliation can backfill or surface unknown execution status.
        const abortReason = this.abortReasons.get(controller);
        const shouldClearInFlight =
          !this.closed &&
          (outcome.terminalOutcome === 'final' ||
            outcome.terminalOutcome === 'waiting' ||
            outcome.terminalOutcome === 'background' ||
            outcome.terminalOutcome === 'empty' ||
            outcome.terminalOutcome === 'stream-interrupted' ||
            abortReason === 'stop-confirmed' ||
            abortReason === 'turn-over');
        if (shouldClearInFlight) {
          if (
            preservedRequestId &&
            preservedFingerprint &&
            !this.requestDedupe
              .get(input.conversationId)
              ?.has(preservedRequestId) &&
            (outcome.terminalOutcome === 'final' ||
              outcome.terminalOutcome === 'waiting' ||
              outcome.terminalOutcome === 'background')
          ) {
            this.persistRequestDedupeBestEffortAfterAdmission(
              input.conversationId,
              {
                requestId: preservedRequestId,
                fingerprint: preservedFingerprint,
                result: {
                  deliveryMode:
                    input.acceptedDeliveryMode ??
                    (input.deliveryMode === 'steer' ? 'steer' : 'send'),
                  requestId: preservedRequestId,
                },
              },
            );
          }
          try {
            this.nativeQueue.clearInFlight(opId);
          } catch (clearErr) {
            console.warn(
              `[tiny-bunny-core] Failed to clear observer inFlight record (${opId}): ${clearErr instanceof Error ? clearErr.message : String(clearErr)}`,
            );
          }
        }
      } catch (error) {
        if (
          this.closed ||
          controller.signal.aborted ||
          this.currentSegmentId(input.source) !== expectedSegmentId
        ) {
          const abortReason = this.abortReasons.get(controller);
          if (
            !this.closed &&
            (abortReason === 'stop-confirmed' || abortReason === 'turn-over')
          ) {
            try {
              this.nativeQueue.clearInFlight(opId);
            } catch {
              // Best-effort cleanup.
            }
          }
          return;
        }
        terminalOutcome = 'error';
        const message = error instanceof Error ? error.message : String(error);
        const noticeId = streamTracker.emittedDelta
          ? streamTracker.assistantId
          : `msg-n-${randomUUID().slice(0, 8)}`;
        this.appendConversationMessage(input.source, {
          id: noticeId,
          at: new Date().toISOString(),
          kind: 'notice',
          tone: 'error',
          text:
            input.source.kind === 'bunny'
              ? `处理遇到问题：${message}`
              : `施工处理遇到问题：${message}`,
        });
        const activeRuntimeTurnAtError = this.activeRuntimeTurnBySession.get(
          input.sessionId,
        );
        const supersededByNewerRuntimeTurn = Boolean(
          activeRuntimeTurnAtError &&
            activeRuntimeTurnAtError.turnId !== input.turnId &&
            activeRuntimeTurnAtError.turnId !== resolvedRuntimeTurnId,
        );
        if (supersededByNewerRuntimeTurn && activeRuntimeTurnAtError) {
          const wake = this.externalWakeTurnStatusBySession.get(
            input.sessionId,
          );
          if (wake && wake.turnId === activeRuntimeTurnAtError.turnId) {
            wake.priorStatus = { ...FAILED_STATUS };
          }
          this.setConversationStatus(
            input.source,
            this.hasPendingCardsForConversation(input.source)
              ? WAITING_STATUS
              : WORKING_STATUS,
          );
        } else {
          this.setConversationStatus(input.source, FAILED_STATUS);
        }
        try {
          this.nativeQueue.clearInFlight(opId);
        } catch {
          // Best-effort cleanup after surfacing error notice.
        }
      } finally {
        try {
          const abortReason = this.abortReasons.get(controller);
          const committedTerminal =
            terminalOutcome === 'final' ||
            terminalOutcome === 'waiting' ||
            terminalOutcome === 'background';
          for (const id of queueItemIds) {
            if (
              enteredExecution &&
              !this.closed &&
              (committedTerminal ||
                terminalOutcome === 'empty' ||
                terminalOutcome === 'stream-interrupted' ||
                terminalOutcome === 'error' ||
                abortReason === 'stop-confirmed' ||
                abortReason === 'turn-over')
            ) {
              try {
                this.nativeQueue.deleteItemMeta(id);
              } catch (delErr) {
                console.warn(
                  `[tiny-bunny-core] Failed to delete completed queue item meta (${id}): ${delErr instanceof Error ? delErr.message : String(delErr)}`,
                );
              }
            }
          }
          if (input.source.kind === 'bunny') {
            // ONLY persist `bunnyProjectedRuntimeTurnIds` once a confirmed terminal outcome
            // has been committed — never while aborted/closing/interrupted before a reply!
            if (
              enteredExecution &&
              committedTerminal &&
              trackedBunnyTurnIds.size > 0
            ) {
              try {
                this.recordBunnyProjectedRuntimeIds({
                  messageIds: seenRuntimeMessageIds,
                  turnIds: [...trackedBunnyTurnIds, resolvedRuntimeTurnId],
                  persist: true,
                });
              } catch (projErr) {
                console.warn(
                  `[tiny-bunny-core] Failed to persist projected Bunny runtime IDs: ${projErr instanceof Error ? projErr.message : String(projErr)}`,
                );
              }
            }
            if (
              enteredExecution &&
              !this.closed &&
              this.runtimeHost === input.host
            ) {
              void this.syncBunnyBackgroundRepliesFromLiveRuntime(
                input.host,
              ).catch(() => undefined);
            }
          }
          if (!this.closed && this.runtimeHost === input.host) {
            void this.refreshNativeQueueProjection(
              input.conversationId,
              input.host,
              input.sessionId,
            ).catch(() => undefined);
          }
        } finally {
          // Guaranteed non-throwing in-memory cleanup so `waitForIdle()` can NEVER spin forever.
          if (this.activeTurnControllers.get(input.turnKey) === controller) {
            this.activeTurnControllers.delete(input.turnKey);
            this.activeTurnExecutionKind.delete(input.turnKey);
            this.flushDeferredExternalWakeRestore(input.turnKey);
          }
          if (
            this.activeTurnPromisesByKey.get(input.turnKey) === observerPromise
          ) {
            this.activeTurnPromisesByKey.delete(input.turnKey);
          }
          this.unregisterObserverHandle(
            input.turnKey,
            controller,
            observerPromise,
          );
          const abortReasonFinally = this.abortReasons.get(controller);
          const activeTracked = this.activeRuntimeTurnBySession.get(
            input.sessionId,
          );
          // Do NOT clear `activeRuntimeTurnBySession` when upstream abort was NOT confirmed
          // (`stop-pending`) so a subsequent turn-over cannot bypass abort confirmation (`47ffb9049c80`).
          if (
            abortReasonFinally !== 'stop-pending' &&
            (activeTracked?.turnId === input.turnId ||
              activeTracked?.turnId === resolvedRuntimeTurnId)
          ) {
            this.activeRuntimeTurnBySession.delete(input.sessionId);
          }
          for (const id of queueItemIds) {
            this.observedQueueItemIds.delete(id);
          }
          if (input.source.kind === 'bunny') {
            this.activeBunnyUserTurnIds.delete(input.turnId);
            for (const id of trackedBunnyTurnIds) {
              this.activeBunnyUserTurnIds.delete(id);
            }
          }
          this.activeNativeTurnObservers.delete(observerPromise);
        }
      }
    })();

    this.registerObserverHandle(input.turnKey, controller, observerPromise);
    this.activeTurnPromisesByKey.set(input.turnKey, observerPromise);
    this.activeNativeTurnObservers.add(observerPromise);
  }

  private async consumeLiveSessionStream(input: {
    readonly host: TinyBunnyRuntimeHost;
    readonly source: Conversation;
    readonly segmentId: string;
    readonly targetSessionId: string;
    readonly requestedTurnId: string;
    readonly stream:
      | AsyncIterable<SessionStreamFrameView>
      | Iterable<SessionStreamFrameView>;
    readonly signal: AbortSignal;
    readonly streamTracker: {
      readonly assistantId: string;
      emittedDelta: boolean;
    };
    readonly trackedBunnyTurnIds: Set<string>;
    readonly seenRuntimeMessageIds: string[];
    readonly pendingDirectCardIdsBeforeTurn: ReadonlySet<string>;
    readonly allowHistoryFallbackForTurnId?: string;
    readonly recoverMissingUserPromptMsgId?: string;
    readonly completionPromise?: Promise<unknown>;
    readonly currentUserMessageId?: string;
    readonly folders?: readonly FolderRef[];
    readonly liveArchiveCtx?: {
      readonly source: Conversation;
      readonly userMessage: ChatMessage;
      readonly userMessageIds: Set<string>;
      readonly userMessages: Map<string, ChatMessage>;
      readonly pendingStartupSteerIds: Set<string>;
      readonly assistantId: string;
      readonly segmentId: string;
      readonly folders: readonly FolderRef[];
      readonly projectId?: string;
      readonly sessionId?: string;
      turnId?: string;
      archivedSnapshotTaken: boolean;
      terminationArchived: boolean;
    };
  }): Promise<{
    readonly completedNaturally: boolean;
    readonly resolvedRuntimeTurnId: string;
    readonly terminalOutcome:
      | 'final'
      | 'waiting'
      | 'background'
      | 'aborted'
      | 'stream-interrupted'
      | 'empty';
  }> {
    const {
      host,
      source,
      segmentId,
      targetSessionId,
      requestedTurnId,
      stream,
      signal,
      streamTracker,
      trackedBunnyTurnIds,
      seenRuntimeMessageIds,
      pendingDirectCardIdsBeforeTurn,
      allowHistoryFallbackForTurnId,
      recoverMissingUserPromptMsgId,
      completionPromise,
      currentUserMessageId,
      folders = [],
      liveArchiveCtx,
    } = input;

    const isStillCurrent = (): boolean =>
      !signal.aborted && this.currentSegmentId(source) === segmentId;

    let resolvedRuntimeTurnId = requestedTurnId;
    const assistantId = streamTracker.assistantId;
    const xmlFiltersByKey = new Map<
      string,
      ReturnType<typeof createInternalXmlStreamFilter>
    >();
    const streamedChunksByMsgId = new Map<string, string>();
    const rejectedMsgIds = new Set<string>();
    const finalPartsByMsgId = new Map<string, string>();
    let anonMsgSeq = 0;
    const currentAnonKey = () => `__anon_${anonMsgSeq}`;
    const getXmlFilter = (key: string) => {
      let filter = xmlFiltersByKey.get(key);
      if (!filter) {
        filter = createInternalXmlStreamFilter();
        xmlFiltersByKey.set(key, filter);
      }
      return filter;
    };
    let sawDone = false;

    const processFrame = (frame: SessionStreamFrameView): boolean => {
      if (!isStillCurrent()) return true;
      const update = extractStreamFrameUpdate(frame);
      if (update.turnId) {
        resolvedRuntimeTurnId = update.turnId;
        if (
          liveArchiveCtx &&
          (!currentUserMessageId ||
            liveArchiveCtx.userMessage.id === currentUserMessageId)
        ) {
          liveArchiveCtx.turnId = resolvedRuntimeTurnId;
        }
        if (source.kind === 'bunny') {
          trackedBunnyTurnIds.add(update.turnId);
          this.activeBunnyUserTurnIds.add(update.turnId);
        }
      }
      if (update.messageId) {
        seenRuntimeMessageIds.push(update.messageId);
      }
      if (update.error) {
        throw new Error(update.error);
      }
      if (update.textDelta) {
        const chunkKey = update.messageId ?? currentAnonKey();
        if (!rejectedMsgIds.has(chunkKey)) {
          streamedChunksByMsgId.set(
            chunkKey,
            (streamedChunksByMsgId.get(chunkKey) ?? '') + update.textDelta,
          );
          const safeDelta = getXmlFilter(chunkKey).push(update.textDelta);
          if (safeDelta.length > 0) {
            streamTracker.emittedDelta = true;
            this.events.emit({
              type: 'message.delta',
              source,
              segmentId,
              messageId: assistantId,
              text: safeDelta,
            });
          }
        }
      }
      if (update.rejectedMessageId) {
        rejectedMsgIds.add(update.rejectedMessageId);
        streamedChunksByMsgId.delete(update.rejectedMessageId);
        finalPartsByMsgId.delete(update.rejectedMessageId);
        xmlFiltersByKey.delete(update.rejectedMessageId);
      } else if (update.rejectedAnonymousMessage) {
        const anonKey = currentAnonKey();
        rejectedMsgIds.add(anonKey);
        streamedChunksByMsgId.delete(anonKey);
        xmlFiltersByKey.delete(anonKey);
        anonMsgSeq += 1;
      }
      if (update.finalAssistantText) {
        const msgKey = update.messageId ?? currentAnonKey();
        rejectedMsgIds.delete(msgKey);
        finalPartsByMsgId.set(msgKey, update.finalAssistantText);
        xmlFiltersByKey.delete(msgKey);
        if (!update.messageId) {
          anonMsgSeq += 1;
        }
      }
      if (update.done) {
        for (const [key, filter] of xmlFiltersByKey.entries()) {
          if (rejectedMsgIds.has(key)) continue;
          const flushedTail = filter.flush();
          if (flushedTail.length > 0) {
            streamTracker.emittedDelta = true;
            this.events.emit({
              type: 'message.delta',
              source,
              segmentId,
              messageId: assistantId,
              text: flushedTail,
            });
          }
        }
        xmlFiltersByKey.clear();
        sawDone = true;
        return true;
      }
      return false;
    };

    if (Symbol.asyncIterator in stream) {
      const asyncIter = (stream as AsyncIterable<SessionStreamFrameView>)[
        Symbol.asyncIterator
      ]();
      let onAbortListener: (() => void) | undefined;
      const abortRace = new Promise<IteratorResult<SessionStreamFrameView>>(
        (resolve) => {
          if (signal.aborted) {
            void asyncIter.return?.().catch(() => undefined);
            resolve({ done: true, value: undefined });
            return;
          }
          onAbortListener = () => {
            void asyncIter.return?.().catch(() => undefined);
            resolve({ done: true, value: undefined });
          };
          signal.addEventListener('abort', onAbortListener, { once: true });
        },
      );
      try {
        while (isStillCurrent()) {
          const step = await Promise.race([asyncIter.next(), abortRace]);
          if (step.done || !isStillCurrent()) break;
          if (processFrame(step.value)) break;
        }
      } finally {
        if (onAbortListener) {
          signal.removeEventListener('abort', onAbortListener);
        }
        void asyncIter.return?.().catch(() => undefined);
      }
    } else {
      for (const frame of stream) {
        if (processFrame(frame)) break;
      }
    }

    if (!isStillCurrent()) {
      return {
        completedNaturally: false,
        resolvedRuntimeTurnId,
        terminalOutcome: 'aborted',
      };
    }

    let taskSync: { readonly synced: boolean; readonly hasOpenTasks: boolean } =
      {
        synced: false,
        hasOpenTasks: false,
      };
    if (source.kind === 'bunny') {
      taskSync = await this.syncTasksFromLiveRuntime(host).catch(() => ({
        synced: false,
        hasOpenTasks: false,
      }));
    }
    if (!isStillCurrent()) {
      return {
        completedNaturally: false,
        resolvedRuntimeTurnId,
        terminalOutcome: 'aborted',
      };
    }

    const settledFinalText = [...finalPartsByMsgId.values()]
      .map((part) => stripInternalRuntimeXml(part))
      .filter(Boolean)
      .join('\n\n');
    const fallbackChunkText = [...streamedChunksByMsgId.entries()]
      .filter(
        ([msgKey]) =>
          !rejectedMsgIds.has(msgKey) && !finalPartsByMsgId.has(msgKey),
      )
      .map(([, raw]) => stripInternalRuntimeXml(raw))
      .filter(Boolean)
      .join('\n\n');
    let resolvedText = (settledFinalText || fallbackChunkText).trim();

    // Fast-turn fallback for observed `queued-drain` / `activated` steer turns: if the turn
    // completed before `resumeSession` attached (or if a missing-metadata item's user prompt
    // wasn't readable yet at turn start), recover durable messages from upstream history once.
    const needsUserPromptRecovery =
      Boolean(recoverMissingUserPromptMsgId && allowHistoryFallbackForTurnId) &&
      !(
        source.kind === 'bunny'
          ? this.state.bunny.messages
          : this.ensureMiniAppDetail(source.appId).messages
      ).some((m) => m.id === recoverMissingUserPromptMsgId);
    if (
      (!resolvedText && allowHistoryFallbackForTurnId) ||
      needsUserPromptRecovery
    ) {
      if (completionPromise && !resolvedText) {
        await completionPromise.catch(() => undefined);
      }
      try {
        const resp = await host.cliService.getMessages({
          id: targetSessionId,
          limit: 30,
        });
        const messages = Array.isArray(resp.messages) ? resp.messages : [];
        if (
          needsUserPromptRecovery &&
          recoverMissingUserPromptMsgId &&
          allowHistoryFallbackForTurnId
        ) {
          const userParts = messages
            .filter(
              (m) =>
                m &&
                m.role === 'user' &&
                m.turnId?.trim() === allowHistoryFallbackForTurnId,
            )
            .map((m) => sanitizeFallbackNativeQueueText(m.msgContent ?? ''))
            .filter((t) => t.length > 0);
          const recoveredPrompt = userParts.join('\n\n').trim();
          if (recoveredPrompt) {
            const curMsgs =
              source.kind === 'bunny'
                ? this.state.bunny.messages
                : this.ensureMiniAppDetail(source.appId).messages;
            if (!curMsgs.some((m) => m.id === recoverMissingUserPromptMsgId)) {
              this.appendConversationMessage(source, {
                id: recoverMissingUserPromptMsgId,
                at: new Date().toISOString(),
                kind: 'user',
                text: recoveredPrompt,
                attachments: [],
                folders: [],
              });
            }
          }
        }
        if (!resolvedText && allowHistoryFallbackForTurnId) {
          const parts: string[] = [];
          for (const msg of messages) {
            if (!msg || msg.turnId?.trim() !== allowHistoryFallbackForTurnId)
              continue;
            const visible = extractVisibleAssistantReportText(msg);
            if (visible) {
              parts.push(visible);
              if (msg.msgId?.trim())
                seenRuntimeMessageIds.push(msg.msgId.trim());
            }
          }
          if (parts.length > 0) {
            resolvedText = parts.join('\n\n').trim();
            sawDone = true;
          }
        }
      } catch {
        // Leave resolvedText empty so honest unknown/failure notice handles it below.
      }
    }

    const hasOpenTasks =
      source.kind === 'bunny' && taskSync.synced && taskSync.hasOpenTasks;
    const currentPendingCardIds = this.getPendingCardIdsForConversation(source);
    const hasPendingCards = currentPendingCardIds.size > 0;
    const currentDirectPendingCardIds =
      this.getDirectPendingCardIdsForConversation(source);
    let hasNewDirectPendingCard = false;
    for (const cardId of currentDirectPendingCardIds) {
      if (!pendingDirectCardIdsBeforeTurn.has(cardId)) {
        hasNewDirectPendingCard = true;
        break;
      }
    }

    // Only commit a `final` assistant reply when the stream completed cleanly AND produced
    // non-empty user-visible text (not solely `<think>` / `<tool_call>` wrappers).
    const pureVisibleReply = sanitizePureHistoryText(resolvedText, {
      mode: 'strict',
    });
    const stageAdmittedUserTurnEntries = (): HistoryEntry[] => {
      if (liveArchiveCtx) {
        liveArchiveCtx.archivedSnapshotTaken = true;
      }
      const admittedIds = new Set<string>(
        liveArchiveCtx?.userMessageIds ??
          (currentUserMessageId ? [currentUserMessageId] : []),
      );
      if (admittedIds.size === 0) return [];
      const admittedTurnIds = this.buildTurnIdsByMessageId(
        admittedIds,
        resolvedRuntimeTurnId,
      );
      const segMessages =
        source.kind === 'bunny'
          ? this.state.bunny.messages
          : (this.state.details[source.appId]?.messages ?? []);
      const targetUsers = segMessages.filter(
        (m) =>
          admittedIds.has(m.id) &&
          !this.unadmittedStartupSteerMessageIds.has(m.id),
      );
      const userMeta = this.buildHistoryMetadata(source, {
        folders,
        ...(liveArchiveCtx ? { projectIdPinned: true } : {}),
        ...(liveArchiveCtx?.projectId
          ? { projectId: liveArchiveCtx.projectId }
          : {}),
        ...(liveArchiveCtx?.sessionId
          ? { sessionId: liveArchiveCtx.sessionId }
          : {}),
        ...(admittedTurnIds ? { turnIdsByMessageId: admittedTurnIds } : {}),
      });
      const userEntries = extractPureHistoryEntries(
        source,
        segmentId,
        targetUsers,
        userMeta,
      );
      this.stagePendingHistoryEntries(userEntries, { persist: false });
      return userEntries;
    };

    const activeRuntimeTurnAtSettle =
      this.activeRuntimeTurnBySession.get(targetSessionId);
    const supersededByNewerRuntimeTurn = Boolean(
      activeRuntimeTurnAtSettle &&
        activeRuntimeTurnAtSettle.turnId !== requestedTurnId &&
        activeRuntimeTurnAtSettle.turnId !== resolvedRuntimeTurnId,
    );

    if (sawDone && pureVisibleReply.length > 0) {
      const existingMsgs =
        source.kind === 'bunny'
          ? this.state.bunny.messages
          : this.ensureMiniAppDetail(source.appId).messages;
      const finalReplyMsg: ChatMessage = {
        id: assistantId,
        at: new Date().toISOString(),
        kind: 'assistant',
        phase: 'final',
        text: resolvedText,
        artifacts: [],
      };
      if (liveArchiveCtx) {
        liveArchiveCtx.archivedSnapshotTaken = true;
        liveArchiveCtx.terminationArchived = true;
      }
      const alreadyExists = existingMsgs.some((m) => m.id === assistantId);
      if (!alreadyExists) {
        this.appendConversationMessage(source, finalReplyMsg, {
          persist: false,
          emit: false,
        });
      }
      const turnMsgIds = new Set<string>(
        liveArchiveCtx?.userMessageIds ??
          (currentUserMessageId ? [currentUserMessageId] : []),
      );
      const turnIdsByMessageId = this.buildTurnIdsByMessageId(
        turnMsgIds,
        resolvedRuntimeTurnId,
        assistantId,
      );
      turnMsgIds.add(assistantId);
      const segMessages =
        source.kind === 'bunny'
          ? this.state.bunny.messages
          : (this.state.details[source.appId]?.messages ?? []);
      const targetMessages = segMessages.filter(
        (m) =>
          turnMsgIds.has(m.id) &&
          !this.unadmittedStartupSteerMessageIds.has(m.id),
      );
      const completedMeta = this.buildHistoryMetadata(source, {
        folders,
        ...(liveArchiveCtx ? { projectIdPinned: true } : {}),
        ...(liveArchiveCtx?.projectId
          ? { projectId: liveArchiveCtx.projectId }
          : {}),
        ...(liveArchiveCtx?.sessionId
          ? { sessionId: liveArchiveCtx.sessionId }
          : {}),
        ...(turnIdsByMessageId ? { turnIdsByMessageId } : {}),
      });
      const completedEntries = extractPureHistoryEntries(
        source,
        segmentId,
        targetMessages,
        completedMeta,
      );
      this.stagePendingHistoryEntries(completedEntries, { persist: false });
      if (hasPendingCards) {
        this.pausedQueueConversations.add(toPublicConversationId(source));
      }
      if (supersededByNewerRuntimeTurn && activeRuntimeTurnAtSettle) {
        const wake = this.externalWakeTurnStatusBySession.get(targetSessionId);
        if (wake && wake.turnId === activeRuntimeTurnAtSettle.turnId) {
          wake.priorStatus = hasOpenTasks
            ? { ...BACKGROUND_STATUS }
            : { ...IDLE_STATUS };
        }
      }
      this.setConversationStatus(
        source,
        hasPendingCards
          ? WAITING_STATUS
          : supersededByNewerRuntimeTurn
            ? WORKING_STATUS
            : hasOpenTasks
              ? BACKGROUND_STATUS
              : IDLE_STATUS,
        { persist: false },
      );
      this.persistState();
      if (!alreadyExists) {
        this.events.emit({
          type: 'message.upsert',
          source,
          segmentId,
          message: finalReplyMsg,
        });
      }
      if (completedEntries.length > 0) {
        this.scheduleHistoryArchiveTask(() =>
          this.archiveHistoryEntriesResilient(completedEntries),
        );
      }
      return {
        completedNaturally: !hasPendingCards,
        resolvedRuntimeTurnId,
        terminalOutcome: 'final',
      };
    }

    if (sawDone ? hasPendingCards : hasNewDirectPendingCard) {
      const admittedEntries = stageAdmittedUserTurnEntries();
      let settledNotice: ChatMessage | undefined;
      if (streamTracker.emittedDelta) {
        settledNotice = {
          id: assistantId,
          at: new Date().toISOString(),
          kind: 'notice',
          tone: 'info',
          text: '当前操作正在等待你的确认。',
        };
        this.appendConversationMessage(source, settledNotice, {
          persist: false,
          emit: false,
        });
      }
      this.pausedQueueConversations.add(toPublicConversationId(source));
      this.setConversationStatus(source, WAITING_STATUS, { persist: false });
      this.persistState();
      if (settledNotice) {
        this.events.emit({
          type: 'message.upsert',
          source,
          segmentId,
          message: settledNotice,
        });
      }
      if (admittedEntries.length > 0) {
        this.scheduleHistoryArchiveTask(() =>
          this.archiveHistoryEntriesResilient(admittedEntries),
        );
      }
      return {
        completedNaturally: false,
        resolvedRuntimeTurnId,
        terminalOutcome: 'waiting',
      };
    }
    if (sawDone && hasOpenTasks) {
      const admittedEntries = stageAdmittedUserTurnEntries();
      let settledNotice: ChatMessage | undefined;
      if (streamTracker.emittedDelta) {
        settledNotice = {
          id: assistantId,
          at: new Date().toISOString(),
          kind: 'notice',
          tone: 'info',
          text: '已转入后台继续处理。',
        };
        this.appendConversationMessage(source, settledNotice, {
          persist: false,
          emit: false,
        });
      }
      if (supersededByNewerRuntimeTurn && activeRuntimeTurnAtSettle) {
        const wake = this.externalWakeTurnStatusBySession.get(targetSessionId);
        if (wake && wake.turnId === activeRuntimeTurnAtSettle.turnId) {
          wake.priorStatus = { ...BACKGROUND_STATUS };
        }
      }
      this.setConversationStatus(
        source,
        supersededByNewerRuntimeTurn ? WORKING_STATUS : BACKGROUND_STATUS,
        { persist: false },
      );
      this.persistState();
      if (settledNotice) {
        this.events.emit({
          type: 'message.upsert',
          source,
          segmentId,
          message: settledNotice,
        });
      }
      if (admittedEntries.length > 0) {
        this.scheduleHistoryArchiveTask(() =>
          this.archiveHistoryEntriesResilient(admittedEntries),
        );
      }
      return {
        completedNaturally: true,
        resolvedRuntimeTurnId,
        terminalOutcome: 'background',
      };
    }

    const terminationReason: HistoryTerminationReason = !sawDone
      ? 'interrupted'
      : 'no-reply';
    const unknownNotice = !sawDone
      ? '请求已提交，但响应流意外中断，执行结果未知。请先核对任务或状态后再决定是否重试。'
      : '请求已提交，但模型未返回任何可见结果。请检查模型配置或核对状态后再重试。';
    const terminatedAt = new Date().toISOString();
    const noticeId = streamTracker.emittedDelta
      ? assistantId
      : `msg-n-${randomUUID().slice(0, 8)}`;
    const termNoticeMsg: ChatMessage = {
      id: noticeId,
      at: terminatedAt,
      kind: 'notice',
      tone: 'error',
      text: unknownNotice,
    };
    if (liveArchiveCtx) {
      liveArchiveCtx.archivedSnapshotTaken = true;
      liveArchiveCtx.terminationArchived = true;
    }
    const termMsgIds = new Set<string>(
      liveArchiveCtx?.userMessageIds ??
        (currentUserMessageId ? [currentUserMessageId] : []),
    );
    const turnIdsByMessageId = this.buildTurnIdsByMessageId(
      termMsgIds,
      resolvedRuntimeTurnId,
    );
    const termMeta = this.buildHistoryMetadata(source, {
      folders,
      ...(liveArchiveCtx ? { projectIdPinned: true } : {}),
      ...(liveArchiveCtx?.projectId
        ? { projectId: liveArchiveCtx.projectId }
        : {}),
      ...(liveArchiveCtx?.sessionId
        ? { sessionId: liveArchiveCtx.sessionId }
        : {}),
      ...(turnIdsByMessageId ? { turnIdsByMessageId } : {}),
    });
    const anchorId =
      currentUserMessageId ??
      liveArchiveCtx?.userMessage.id ??
      resolvedRuntimeTurnId;
    const terminationEntry = createTerminationHistoryEntry({
      source,
      segmentId,
      anchorId,
      at: terminatedAt,
      terminationReason,
      summary: unknownNotice,
      ...(termMeta.sessionId ? { sessionId: termMeta.sessionId } : {}),
      ...(termMeta.projectId ? { projectId: termMeta.projectId } : {}),
      turnId: resolvedRuntimeTurnId,
    });
    const segMessages =
      source.kind === 'bunny'
        ? this.state.bunny.messages
        : (this.state.details[source.appId]?.messages ?? []);
    const targetMessages = segMessages.filter(
      (m) =>
        termMsgIds.has(m.id) &&
        !this.unadmittedStartupSteerMessageIds.has(m.id),
    );
    const termEntries = [
      ...extractPureHistoryEntries(source, segmentId, targetMessages, termMeta),
      ...(terminationEntry ? [terminationEntry] : []),
    ];
    this.appendConversationMessage(source, termNoticeMsg, {
      persist: false,
      emit: false,
    });
    this.pausedQueueConversations.delete(toPublicConversationId(source));
    this.stagePendingHistoryEntries(termEntries, { persist: false });
    if (supersededByNewerRuntimeTurn && activeRuntimeTurnAtSettle) {
      const wake = this.externalWakeTurnStatusBySession.get(targetSessionId);
      if (wake && wake.turnId === activeRuntimeTurnAtSettle.turnId) {
        wake.priorStatus = { ...FAILED_STATUS };
      }
      this.setConversationStatus(
        source,
        hasPendingCards ? WAITING_STATUS : WORKING_STATUS,
        { persist: false },
      );
    } else {
      this.setConversationStatus(source, FAILED_STATUS, { persist: false });
    }
    this.persistState();
    this.events.emit({
      type: 'message.upsert',
      source,
      segmentId,
      message: termNoticeMsg,
    });
    if (termEntries.length > 0) {
      this.scheduleHistoryArchiveTask(() =>
        this.archiveHistoryEntriesResilient(termEntries),
      );
    }
    return {
      completedNaturally: false,
      resolvedRuntimeTurnId,
      terminalOutcome: sawDone ? 'empty' : 'stream-interrupted',
    };
  }

  private toConversationQueue(
    conversationId: ConversationId,
  ): ConversationQueue {
    if (this.usesNativeRuntimeQueue()) {
      return this.nativeQueue.getProjectedQueue(conversationId);
    }
    const record = this.getQueueRecordSnapshot(conversationId);
    return {
      conversationId,
      revision: `qrev-${record.revisionSeq}`,
      messages: record.messages,
    };
  }

  private emitQueueChanged(conversationId: ConversationId): ConversationQueue {
    const snapshot = this.toConversationQueue(conversationId);
    this.queueEvents.emit(snapshot);
    return snapshot;
  }

  private getActiveRuntimeSessionForConversation(source: Conversation):
    | {
        readonly sessionId: string;
        readonly agentName: string;
      }
    | undefined {
    if (!this.runtimeHost) return undefined;
    if (source.kind === 'bunny') {
      if (!this.bunnyMainSessionId) return undefined;
      return {
        sessionId: this.bunnyMainSessionId,
        agentName: this.bunnyAgentName || 'bunny',
      };
    }
    const binding = this.miniAppRuntimeSessions.get(source.appId);
    if (!binding) return undefined;
    return {
      sessionId: binding.runtimeSessionId,
      agentName: binding.agentName,
    };
  }

  private buildNextRequestDedupeEntries(
    conversationId: ConversationId,
    newEntry: RequestDedupeEntry,
    pendingQueueIds: ReadonlySet<string>,
  ): RequestDedupeEntry[] {
    const existing = getOwn(this.state.requestDedupe, conversationId) ?? [];
    const filtered = existing.filter((e) => e.requestId !== newEntry.requestId);
    filtered.push(newEntry);

    // Protect all entries tied to currently pending queued messages from LRU eviction.
    const pinned: RequestDedupeEntry[] = [];
    const nonPinned: RequestDedupeEntry[] = [];
    for (const entry of filtered) {
      if (entry.queuedMessageId && pendingQueueIds.has(entry.queuedMessageId)) {
        pinned.push(entry);
      } else {
        nonPinned.push(entry);
      }
    }
    const keptNonPinned =
      nonPinned.length > MAX_REQUEST_DEDUPE_PER_CONVERSATION
        ? nonPinned.slice(
            nonPinned.length - MAX_REQUEST_DEDUPE_PER_CONVERSATION,
          )
        : nonPinned;
    return [...pinned, ...keptNonPinned];
  }

  private recordRequestDedupeInMemory(
    conversationId: ConversationId,
    entry: RequestDedupeEntry,
    entriesForPersist?: readonly RequestDedupeEntry[],
  ): void {
    if (entriesForPersist) {
      const nextMap = new Map<string, RequestDedupeEntry>();
      for (const item of entriesForPersist) {
        nextMap.set(item.requestId, item);
      }
      this.requestDedupe.set(conversationId, nextMap);
      return;
    }
    let map = this.requestDedupe.get(conversationId);
    if (!map) {
      map = new Map();
      this.requestDedupe.set(conversationId, map);
    }
    map.set(entry.requestId, entry);
  }

  private persistRequestDedupeEntry(
    conversationId: ConversationId,
    entry: RequestDedupeEntry,
  ): void {
    const pendingIds = new Set(
      this.toConversationQueue(conversationId).messages.map((m) => m.id),
    );
    const nextEntries = this.buildNextRequestDedupeEntries(
      conversationId,
      entry,
      pendingIds,
    );
    const nextState: PersistedCoreState = {
      ...this.state,
      requestDedupe: {
        ...this.state.requestDedupe,
        [conversationId]: nextEntries,
      },
    };
    writeJsonAtomic(this.statePath, nextState);
    this.state = nextState;
    this.recordRequestDedupeInMemory(conversationId, entry, nextEntries);
  }

  private persistRequestDedupeBestEffortAfterAdmission(
    conversationId: ConversationId,
    entry: RequestDedupeEntry,
  ): void {
    const pendingIds = new Set(
      this.toConversationQueue(conversationId).messages.map((m) => m.id),
    );
    const nextEntries = this.buildNextRequestDedupeEntries(
      conversationId,
      entry,
      pendingIds,
    );
    // Always stage into in-memory `this.state.requestDedupe` and lookup map so subsequent
    // `persistState()` flushes it durably even if an immediate atomic write fails transiently.
    this.state = {
      ...this.state,
      requestDedupe: {
        ...this.state.requestDedupe,
        [conversationId]: nextEntries,
      },
    };
    this.recordRequestDedupeInMemory(conversationId, entry, nextEntries);
    try {
      writeJsonAtomic(this.statePath, this.state);
    } catch (error) {
      console.warn(
        `[tiny-bunny-core] Failed to persist requestDedupe (${entry.requestId}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private removeRequestDedupeEntry(
    conversationId: ConversationId,
    requestId: string,
  ): void {
    const map = this.requestDedupe.get(conversationId);
    const hadInMem = map?.delete(requestId) === true;
    const existingList = getOwn(this.state.requestDedupe, conversationId);
    const filteredList = existingList?.filter(
      (item) => item.requestId !== requestId,
    );
    const hadInState =
      existingList !== undefined &&
      filteredList !== undefined &&
      filteredList.length !== existingList.length;
    if (!hadInMem && !hadInState) return;
    if (hadInState && filteredList) {
      const nextState: PersistedCoreState = {
        ...this.state,
        requestDedupe: {
          ...this.state.requestDedupe,
          [conversationId]: filteredList,
        },
      };
      this.state = nextState;
      try {
        writeJsonAtomic(this.statePath, nextState);
      } catch {
        // Staged in memory; unknown barrier in `blockedUnknownRequests` already enforces rejection.
      }
    }
  }

  private assertNotBlockedUnknownRequest(
    conversationId: ConversationId,
    requestId: string,
  ): void {
    if (!this.usesNativeRuntimeQueue()) return;
    const opId = buildInFlightOpId(conversationId, requestId);
    if (
      this.nativeQueue.hasBlockedUnknownRequest(conversationId, requestId) ||
      this.nativeQueue.hasReconciledUnknown(opId)
    ) {
      throw new HttpError(
        409,
        'REQUEST_EXECUTION_UNKNOWN',
        `requestId "${requestId}" previously ended with unknown execution status; verify state and use a new requestId if you intend to resubmit.`,
      );
    }
  }

  private lookupRequestDedupe(
    conversationId: ConversationId,
    requestId: string,
    fingerprint: string,
  ): SendConversationResult | undefined {
    const existing = this.requestDedupe.get(conversationId)?.get(requestId);
    if (!existing) return undefined;
    if (existing.fingerprint !== fingerprint) {
      throw new HttpError(
        409,
        'REQUEST_ID_CONFLICT',
        `requestId "${requestId}" was already used with a different payload.`,
      );
    }
    return existing.result;
  }

  private lookupNativeInFlightOrUnknownRequest(
    conversationId: ConversationId,
    requestId: string,
    fingerprint: string,
  ): SendConversationResult | undefined {
    if (!this.usesNativeRuntimeQueue()) return undefined;
    const inFlight = this.nativeQueue.findInFlightByRequestId(
      conversationId,
      requestId,
    );
    if (inFlight) {
      if (inFlight.fingerprint && inFlight.fingerprint !== fingerprint) {
        throw new HttpError(
          409,
          'REQUEST_ID_CONFLICT',
          `requestId "${requestId}" was already used with a different payload.`,
        );
      }
      if (inFlight.phase === 'running') {
        if (inFlight.deliveryMode === 'enqueue' && inFlight.queueItemId) {
          return {
            deliveryMode: 'enqueue',
            requestId,
            message: {
              id: inFlight.queueItemId,
              enqueuedAt: inFlight.at,
              text: inFlight.text,
              attachments: (inFlight.attachments ?? []).map((a) => ({ ...a })),
              folders: (inFlight.folders ?? []).map((f) => ({ ...f })),
            },
          };
        }
        return {
          deliveryMode: inFlight.deliveryMode === 'steer' ? 'steer' : 'send',
          requestId,
        };
      }
      throw new HttpError(
        409,
        'REQUEST_EXECUTION_UNKNOWN',
        `requestId "${requestId}" has an unconfirmed prior submission; inspect conversation state before retrying with a new requestId.`,
      );
    }
    const opId = buildInFlightOpId(conversationId, requestId);
    if (
      this.nativeQueue.hasBlockedUnknownRequest(conversationId, requestId) ||
      this.nativeQueue.hasReconciledUnknown(opId)
    ) {
      throw new HttpError(
        409,
        'REQUEST_EXECUTION_UNKNOWN',
        `requestId "${requestId}" previously ended with unknown execution status; verify state and use a new requestId if you intend to resubmit.`,
      );
    }
    return undefined;
  }

  private isConversationBusy(turnKey: string): boolean {
    if (this.activeTurnControllers.has(turnKey)) return true;
    if (this.usesNativeRuntimeQueue()) {
      const sessionId =
        turnKey === BUNNY_CONVERSATION_ID
          ? this.bunnyMainSessionId
          : turnKey.startsWith('miniapp:')
            ? this.miniAppRuntimeSessions.get(turnKey.slice('miniapp:'.length))
                ?.runtimeSessionId
            : undefined;
      if (sessionId && this.activeRuntimeTurnBySession.has(sessionId)) {
        return true;
      }
    }
    return false;
  }

  private currentSegmentId(source: Conversation): string {
    if (source.kind === 'bunny') return this.state.bunny.segmentId;
    return this.ensureMiniAppDetail(source.appId).segmentId;
  }

  private async withConversationLock<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.conversationLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(
      () => gate,
      () => gate,
    );
    this.conversationLocks.set(key, tail);

    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.conversationLocks.get(key) === tail) {
        this.conversationLocks.delete(key);
      }
    }
  }

  private async abortAndAwaitActiveTurn(
    turnKey: string,
    sessionIdToAbort?: string,
    options: {
      readonly propagateRuntimeAbortError?: boolean;
      readonly reason?: 'user_stop' | 'session_leave';
    } = {},
  ): Promise<{
    readonly targetController?: AbortController;
    readonly abortedExternalWake?: {
      readonly resolved: NonNullable<
        ReturnType<TinyBunnyCoreEngine['resolveConversationByRuntimeSessionId']>
      >;
      readonly wake: {
        readonly turnId: string;
        readonly segmentId: string;
        readonly priorStatus: AgentStatus;
      };
    };
  }> {
    const controller = this.activeTurnControllers.get(turnKey);
    const observerControllers = [
      ...(this.activeObserverControllersByKey.get(turnKey) ?? []),
    ];
    const allControllers = new Set<AbortController>(observerControllers);
    if (controller) allControllers.add(controller);

    const activePromises = new Set<Promise<void>>(
      this.activeObserverPromisesByKey.get(turnKey) ?? [],
    );
    const primaryPromise = this.activeTurnPromisesByKey.get(turnKey);
    if (primaryPromise) activePromises.add(primaryPromise);

    const preAbortTurnId = sessionIdToAbort
      ? this.activeRuntimeTurnBySession.get(sessionIdToAbort)?.turnId
      : undefined;

    // ALWAYS mark `'stop-pending'` BEFORE upstream confirms abort (including `session_leave`),
    // so an unconfirmed abort NEVER clears `inFlight` prematurely (`d3286eb94557`).
    const initialReason = 'stop-pending';
    for (const ctrl of allControllers) {
      this.abortReasons.set(ctrl, initialReason);
      ctrl.abort();
    }

    let upstreamAbortConfirmed = !sessionIdToAbort || !this.runtimeHost;
    let abortError: unknown;
    if (sessionIdToAbort && this.runtimeHost) {
      try {
        const abortRes = await this.runtimeHost.cliService.abortSession({
          id: sessionIdToAbort,
          reason: options.reason ?? 'user_stop',
        });
        if (abortRes && abortRes.success === false) {
          if (options.propagateRuntimeAbortError) {
            abortError = new HttpError(
              502,
              'STOP_FAILED',
              `Runtime did not confirm stop for session "${sessionIdToAbort}".`,
            );
          }
        } else {
          upstreamAbortConfirmed = true;
        }
      } catch (error) {
        if (options.propagateRuntimeAbortError) {
          abortError =
            error instanceof HttpError
              ? error
              : new HttpError(
                  502,
                  'STOP_FAILED',
                  `Failed to stop runtime turn: ${error instanceof Error ? error.message : String(error)}`,
                );
        }
      }
    }

    const confirmedTurnId =
      upstreamAbortConfirmed && sessionIdToAbort
        ? (preAbortTurnId ??
          this.activeRuntimeTurnBySession.get(sessionIdToAbort)?.turnId)
        : undefined;
    let abortedExternalWake:
      | {
          readonly resolved: NonNullable<
            ReturnType<
              TinyBunnyCoreEngine['resolveConversationByRuntimeSessionId']
            >
          >;
          readonly wake: {
            readonly turnId: string;
            readonly segmentId: string;
            readonly priorStatus: AgentStatus;
          };
        }
      | undefined;

    if (upstreamAbortConfirmed) {
      const confirmedReason =
        options.reason === 'session_leave' ? 'turn-over' : 'stop-confirmed';
      for (const ctrl of allControllers) {
        this.abortReasons.set(ctrl, confirmedReason);
      }
    }

    if (activePromises.size > 0) {
      await Promise.allSettled([...activePromises]);
    }

    if (abortError !== undefined) {
      throw abortError;
    }

    if (sessionIdToAbort && upstreamAbortConfirmed) {
      if (confirmedTurnId) {
        const currentActive =
          this.activeRuntimeTurnBySession.get(sessionIdToAbort);
        if (currentActive?.turnId === confirmedTurnId) {
          this.activeRuntimeTurnBySession.delete(sessionIdToAbort);
        }
        const currentWake =
          this.externalWakeTurnStatusBySession.get(sessionIdToAbort);
        if (currentWake?.turnId === confirmedTurnId) {
          const resolved =
            this.resolveConversationByRuntimeSessionId(sessionIdToAbort);
          if (resolved) {
            abortedExternalWake = { resolved, wake: currentWake };
          }
          this.externalWakeTurnStatusBySession.delete(sessionIdToAbort);
        }
      }
      if (this.usesNativeRuntimeQueue()) {
        for (const op of this.nativeQueue.listAllInFlight()) {
          if (
            op.sessionId === sessionIdToAbort &&
            op.phase === 'running' &&
            (!confirmedTurnId || !op.turnId || op.turnId === confirmedTurnId)
          ) {
            try {
              this.nativeQueue.clearInFlight(op.id);
            } catch {
              // Best-effort cleanup after confirmed stop.
            }
          }
        }
      }
    }
    return {
      targetController: controller,
      ...(abortedExternalWake ? { abortedExternalWake } : {}),
    };
  }

  private ensureMiniAppPresentForChat(
    appId: string,
    options: {
      readonly clearDraft?: boolean;
      readonly clearDraftSnapshot?: string;
    } = {},
  ): DetailState {
    const existingApp = this.state.board.miniapps.find((a) => a.id === appId);
    if (!existingApp) {
      const created = this.upsertMiniAppRecord({
        id: appId,
        name: appId,
        purpose: '',
        category: 'miniapp',
        state: 'running',
        lastUsedAt: new Date().toISOString(),
      });
      this.events.emit({ type: 'miniapp.changed', app: created });
    }
    const detail = this.ensureMiniAppDetail(appId);
    if (options.clearDraft !== false) {
      const currentDraft = this.miniAppGateway.getDraft(appId);
      const snapshot = options.clearDraftSnapshot;
      if (
        snapshot !== undefined &&
        currentDraft !== undefined &&
        currentDraft.length > snapshot.length &&
        currentDraft.startsWith(snapshot)
      ) {
        // Preserve any draft suffix appended asynchronously during hidden-session preflight.
        const remainder = currentDraft
          .slice(snapshot.length)
          .replace(/^\n+/u, '');
        this.miniAppGateway.clearDraft(appId);
        if (remainder.length > 0) {
          this.miniAppGateway.restoreDraft(appId, remainder);
          this.state.miniAppDrafts[appId] = remainder;
        } else if (getOwn(this.state.miniAppDrafts, appId) !== undefined) {
          delete this.state.miniAppDrafts[appId];
        }
      } else {
        this.miniAppGateway.clearDraft(appId);
        if (getOwn(this.state.miniAppDrafts, appId) !== undefined) {
          delete this.state.miniAppDrafts[appId];
        }
      }
    }
    return detail;
  }

  private async openLiveDirectSendStreamLocked(input: {
    readonly conversationId: ConversationId;
    readonly source: Conversation;
    readonly text: string;
    readonly attachmentRefs: readonly AttachmentRef[];
    readonly legacyAttachments: readonly Attachment[];
    readonly resolvedAttachments: readonly ResolvedAttachment[];
    readonly folders: readonly FolderRef[];
    readonly requestId: string;
    readonly fingerprint: string;
    readonly runtimeExtras?: SendConversationRuntimeExtras;
  }): Promise<
    | { readonly kind: 'busy' }
    | {
        readonly kind: 'opened';
        readonly preOpened: {
          readonly host: TinyBunnyRuntimeHost;
          readonly targetSessionId: string;
          readonly requestedTurnId: string;
          readonly stream:
            | AsyncIterable<SessionStreamFrameView>
            | Iterable<SessionStreamFrameView>;
          readonly miniAppBinding?: MiniAppHiddenRuntimeSession;
          readonly inFlightOpId: string;
        };
      }
  > {
    const {
      conversationId,
      source,
      text,
      attachmentRefs,
      legacyAttachments,
      resolvedAttachments,
      folders,
      requestId,
      fingerprint,
      runtimeExtras,
    } = input;

    const host = await this.ensureLiveExecutionReady(source);
    const segmentId = this.currentSegmentId(source);
    let targetSessionId: string | undefined;
    let miniAppBinding: MiniAppHiddenRuntimeSession | undefined;
    if (source.kind === 'bunny') {
      targetSessionId = this.bunnyMainSessionId;
    } else {
      miniAppBinding = await this.ensureMiniAppHiddenRuntimeSession(
        source.appId,
        segmentId,
      );
      targetSessionId = miniAppBinding?.runtimeSessionId;
    }
    if (!targetSessionId) {
      throw new HttpError(
        503,
        'RUNTIME_UNAVAILABLE',
        '目标会话未就绪，消息未发送。请稍后重试。',
      );
    }

    const folderAuth = this.captureAuthorizedFolderSnapshot(folders);
    const resolvedIds = new Set(resolvedAttachments.map((r) => r.ref.id));
    const unresolvedLegacy = legacyAttachments.filter(
      (a) => !resolvedIds.has(a.id),
    );
    const upstreamAttachments: AttachmentInput[] = resolvedAttachments.map(
      (r) => r.upstream,
    );
    const rawBasePrompt = formatWishPrompt(
      text,
      folders,
      (id) => folderAuth.pathsById.get(id),
      unresolvedLegacy,
    );
    const basePromptContent = runtimeExtras?.promptPrefix
      ? rawBasePrompt
        ? `${runtimeExtras.promptPrefix}\n\n${rawBasePrompt}`
        : runtimeExtras.promptPrefix
      : rawBasePrompt;
    const replayPrefix =
      source.kind === 'miniapp' && miniAppBinding?.needsContextReplay
        ? buildSegmentContextReplayPrefix(
            this.ensureMiniAppDetail(source.appId).messages,
          )
        : undefined;
    const promptContent = replayPrefix
      ? `${replayPrefix}\n\n${basePromptContent}`
      : basePromptContent;
    const requestedTurnId = `${source.kind === 'bunny' ? 'wish' : 'miniapp'}-${randomUUID().slice(0, 8)}`;
    const inFlightOpId = buildInFlightOpId(conversationId, requestId);

    this.nativeQueue.recordInFlight({
      id: inFlightOpId,
      conversationId,
      sessionId: targetSessionId,
      segmentId,
      requestId,
      fingerprint,
      turnId: requestedTurnId,
      deliveryMode: 'send',
      text,
      promptContent,
      attachments: attachmentRefs,
      folders: folders.map((f) => ({ ...f })),
      folderGrantGenerations: folderAuth.generations,
      at: new Date().toISOString(),
      phase: 'submitting',
    });

    this.activeOwnedLiveTurnIds.add(requestedTurnId);
    if (source.kind === 'bunny') {
      this.activeBunnyUserTurnIds.add(requestedTurnId);
    }

    const sendReq = {
      id: targetSessionId,
      content: promptContent,
      ...(upstreamAttachments.length > 0
        ? { attachments: upstreamAttachments }
        : {}),
      ...(runtimeExtras?.clientIntent
        ? { clientIntent: runtimeExtras.clientIntent }
        : {}),
      ...(runtimeExtras?.reviewRequest
        ? { reviewRequest: runtimeExtras.reviewRequest }
        : {}),
      turnId: requestedTurnId,
    };

    let upstreamAdmitted = false;
    try {
      let opened = await host.cliService.sendMessage(sendReq);
      if (
        !opened.ok &&
        (opened.body.key === 'local_session_has_queued_messages' ||
          opened.body.key === 'local_session_queue_paused' ||
          opened.body.key === 'local_queue_paused')
      ) {
        if (
          this.nativeQueue.hasPendingInvalidCancellationsForConversation(
            conversationId,
          )
        ) {
          await this.cancelNativeQueuedItemsForInvalidFolders(host).catch(
            () => undefined,
          );
          if (
            this.nativeQueue.hasPendingInvalidCancellationsForConversation(
              conversationId,
            )
          ) {
            this.activeOwnedLiveTurnIds.delete(requestedTurnId);
            if (source.kind === 'bunny') {
              this.activeBunnyUserTurnIds.delete(requestedTurnId);
            }
            this.nativeQueue.clearInFlight(inFlightOpId);
            throw new HttpError(
              503,
              'QUEUE_AUTH_CANCEL_PENDING',
              '存在关联已失效目录授权且尚未确认撤销的排队消息，已阻止恢复队列派发，请稍后重试。',
            );
          }
        }
        opened = await host.cliService.sendMessage(
          sendReq,
          {},
          { pausedQueueAction: 'keep' },
        );
      }
      if (!opened.ok) {
        this.activeOwnedLiveTurnIds.delete(requestedTurnId);
        if (source.kind === 'bunny') {
          this.activeBunnyUserTurnIds.delete(requestedTurnId);
        }
        this.nativeQueue.clearInFlight(inFlightOpId);
        if (opened.status === 409 && opened.body.key === 'local_session_busy') {
          return { kind: 'busy' };
        }
        throw new HttpError(
          opened.status >= 400 && opened.status < 600 ? opened.status : 502,
          opened.body.key || 'SEND_FAILED',
          opened.body.message || 'Upstream rejected message submission.',
        );
      }

      // Upstream admission is now IRREVERSIBLE: never abandon the opened stream or return 500
      // if secondary metadata persistence fails; `submitting` + `requestedTurnId` is already on disk.
      upstreamAdmitted = true;
      this.externalWakeTurnStatusBySession.delete(targetSessionId);
      this.activeRuntimeTurnBySession.set(targetSessionId, {
        turnId: requestedTurnId,
        source: 'direct-send',
      });
      try {
        this.nativeQueue.updateInFlight(inFlightOpId, {
          turnId: requestedTurnId,
          phase: 'running',
        });
      } catch (persistErr) {
        console.warn(
          `[tiny-bunny-core] Failed to advance inFlight (${inFlightOpId}) to running after admission: ${persistErr instanceof Error ? persistErr.message : String(persistErr)}`,
        );
      }
      if (source.kind === 'miniapp' && miniAppBinding?.needsContextReplay) {
        this.clearMiniAppContextReplayFlag(
          source.appId,
          miniAppBinding.runtimeSessionId,
        );
      }

      return {
        kind: 'opened',
        preOpened: {
          host,
          targetSessionId,
          requestedTurnId,
          stream: opened.source,
          ...(miniAppBinding ? { miniAppBinding } : {}),
          inFlightOpId,
        },
      };
    } catch (error) {
      if (!upstreamAdmitted) {
        this.activeOwnedLiveTurnIds.delete(requestedTurnId);
        if (source.kind === 'bunny') {
          this.activeBunnyUserTurnIds.delete(requestedTurnId);
        }
        if (error instanceof HttpError) {
          try {
            this.nativeQueue.clearInFlight(inFlightOpId);
          } catch {
            // Best-effort cleanup on deterministic rejection.
          }
        }
      }
      throw error;
    }
  }

  private startConversationTurnLocked(input: {
    readonly conversationId: ConversationId;
    readonly source: Conversation;
    readonly turnKey: string;
    readonly text: string;
    readonly attachmentRefs: readonly AttachmentRef[];
    readonly legacyAttachments: readonly Attachment[];
    readonly resolvedAttachments: readonly ResolvedAttachment[];
    readonly folders: readonly FolderRef[];
    readonly clearMiniAppDraft?: boolean;
    readonly clearMiniAppDraftSnapshot?: string;
    readonly runtimeExtras?: SendConversationRuntimeExtras;
    readonly preOpenedLiveStream?: {
      readonly host: TinyBunnyRuntimeHost;
      readonly targetSessionId: string;
      readonly requestedTurnId: string;
      readonly stream:
        | AsyncIterable<SessionStreamFrameView>
        | Iterable<SessionStreamFrameView>;
      readonly miniAppBinding?: MiniAppHiddenRuntimeSession;
      readonly inFlightOpId: string;
    };
  }): void {
    const {
      conversationId,
      source,
      turnKey,
      text,
      attachmentRefs,
      legacyAttachments,
      resolvedAttachments,
      folders,
      clearMiniAppDraft = true,
      clearMiniAppDraftSnapshot,
      runtimeExtras,
      preOpenedLiveStream,
    } = input;

    let expectedSegmentId: string;
    if (source.kind === 'bunny') {
      expectedSegmentId = this.state.bunny.segmentId;
    } else {
      expectedSegmentId = this.ensureMiniAppPresentForChat(source.appId, {
        clearDraft: clearMiniAppDraft,
        ...(clearMiniAppDraftSnapshot !== undefined
          ? { clearDraftSnapshot: clearMiniAppDraftSnapshot }
          : {}),
      }).segmentId;
    }

    const pinnedProjectId = this.getOrPinSegmentProjectId(source);
    const pinnedSessionId = this.resolvePublicHistorySessionId(source);
    const userMsg: ChatMessage = {
      id: `msg-u-${randomUUID().slice(0, 8)}`,
      at: new Date().toISOString(),
      kind: 'user',
      text,
      attachments: legacyAttachments.map((a) => ({ ...a })),
      ...(attachmentRefs.length > 0
        ? { attachmentRefs: attachmentRefs.map((a) => ({ ...a })) }
        : {}),
      folders: folders.map((f) => ({ ...f })),
    };
    this.appendConversationMessage(source, userMsg);

    const controller = new AbortController();
    const executionKind: 'live' | 'offline' =
      preOpenedLiveStream ||
      !this.allowOfflineConversationExecutor ||
      (this.runtimeMode !== 'offline' && this.hasAnyRunnableLiveModelSource())
        ? 'live'
        : 'offline';
    const streamTracker = {
      assistantId: preOpenedLiveStream
        ? `msg-rt-a-${preOpenedLiveStream.requestedTurnId}`
        : `msg-a-${randomUUID().slice(0, 8)}`,
      emittedDelta: false,
    };
    const archiveTurnCtx = {
      source,
      userMessage: userMsg,
      userMessageIds: new Set<string>([userMsg.id]),
      userMessages: new Map<string, ChatMessage>([[userMsg.id, userMsg]]),
      pendingStartupSteerIds: new Set<string>(),
      assistantId: streamTracker.assistantId,
      segmentId: expectedSegmentId,
      folders,
      ...(pinnedProjectId ? { projectId: pinnedProjectId } : {}),
      ...(pinnedSessionId ? { sessionId: pinnedSessionId } : {}),
      turnId: undefined as string | undefined,
      archivedSnapshotTaken: false,
      terminationArchived: false,
    };
    this.activeTurnControllers.set(turnKey, controller);
    this.activeTurnExecutionKind.set(turnKey, executionKind);
    this.activeTurnArchiveContext.set(turnKey, archiveTurnCtx);
    this.activeTurnSteers.set(turnKey, []);
    this.pendingStartupSteers.set(turnKey, []);

    let completedNaturally = false;
    const runPromise = this.executeConversationTurn({
      source,
      turnKey,
      currentUserMessageId: userMsg.id,
      text,
      legacyAttachments,
      resolvedAttachments,
      folders,
      expectedSegmentId,
      controller,
      signal: controller.signal,
      streamTracker,
      ...(runtimeExtras ? { runtimeExtras } : {}),
      ...(preOpenedLiveStream ? { preOpenedLiveStream } : {}),
    })
      .then((finishedOk) => {
        completedNaturally = finishedOk;
      })
      .catch((error) => {
        if (
          controller.signal.aborted ||
          this.currentSegmentId(source) !== expectedSegmentId
        ) {
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        const failedAt = new Date().toISOString();
        const failureSummary =
          source.kind === 'bunny'
            ? `处理遇到问题：${message}`
            : `施工处理遇到问题：${message}`;
        // Reuse the streaming assistantId if deltas were already emitted so connected UIs
        // replace the dangling streaming bubble cleanly via `message.upsert`.
        const noticeId = streamTracker.emittedDelta
          ? streamTracker.assistantId
          : `msg-n-${randomUUID().slice(0, 8)}`;
        const failNoticeMsg: ChatMessage = {
          id: noticeId,
          at: failedAt,
          kind: 'notice',
          tone: 'error',
          text: failureSummary,
        };
        archiveTurnCtx.archivedSnapshotTaken = true;
        archiveTurnCtx.terminationArchived = true;
        const turnMessageIds = new Set<string>(archiveTurnCtx.userMessageIds);
        const turnIdsByMessageId = this.buildTurnIdsByMessageId(
          turnMessageIds,
          archiveTurnCtx.turnId,
        );
        const failMeta = this.buildHistoryMetadata(source, {
          folders,
          projectIdPinned: true,
          ...(archiveTurnCtx.projectId
            ? { projectId: archiveTurnCtx.projectId }
            : {}),
          ...(archiveTurnCtx.sessionId
            ? { sessionId: archiveTurnCtx.sessionId }
            : {}),
          ...(turnIdsByMessageId ? { turnIdsByMessageId } : {}),
        });
        const historyFailureSummary =
          this.formatAllowlistedFailureHistorySummary(source, error);
        const terminationEntry = createTerminationHistoryEntry({
          source,
          segmentId: expectedSegmentId,
          anchorId: userMsg.id,
          at: failedAt,
          terminationReason: 'failed',
          summary: historyFailureSummary,
          ...(failMeta.sessionId ? { sessionId: failMeta.sessionId } : {}),
          ...(failMeta.projectId ? { projectId: failMeta.projectId } : {}),
          ...(archiveTurnCtx.turnId ? { turnId: archiveTurnCtx.turnId } : {}),
        });
        const admittedUsers: ChatMessage[] = [];
        for (const id of turnMessageIds) {
          const msg = archiveTurnCtx.userMessages.get(id);
          if (msg) admittedUsers.push(msg);
        }
        const stagedEntries = [
          ...extractPureHistoryEntries(
            source,
            expectedSegmentId,
            admittedUsers,
            failMeta,
          ),
          ...(terminationEntry ? [terminationEntry] : []),
        ];
        // Commit error notice, FAILED status, and pendingHistoryEntries atomically in ONE state write!
        this.appendConversationMessage(source, failNoticeMsg, {
          persist: false,
          emit: false,
        });
        this.pausedQueueConversations.delete(conversationId);
        this.stagePendingHistoryEntries(stagedEntries, { persist: false });
        const failSessionId =
          preOpenedLiveStream?.targetSessionId ??
          this.getActiveRuntimeSessionForConversation(source)?.sessionId;
        const activeRuntimeTurnAtFail = failSessionId
          ? this.activeRuntimeTurnBySession.get(failSessionId)
          : undefined;
        const supersededAtFail = Boolean(
          activeRuntimeTurnAtFail &&
            activeRuntimeTurnAtFail.turnId !== archiveTurnCtx.turnId &&
            activeRuntimeTurnAtFail.turnId !==
              preOpenedLiveStream?.requestedTurnId,
        );
        if (supersededAtFail && failSessionId && activeRuntimeTurnAtFail) {
          const wake = this.externalWakeTurnStatusBySession.get(failSessionId);
          if (wake && wake.turnId === activeRuntimeTurnAtFail.turnId) {
            wake.priorStatus = { ...FAILED_STATUS };
          }
          this.setConversationStatus(
            source,
            this.hasPendingCardsForConversation(source)
              ? WAITING_STATUS
              : WORKING_STATUS,
            { persist: false },
          );
        } else {
          this.setConversationStatus(source, FAILED_STATUS, { persist: false });
        }
        this.persistState();
        this.events.emit({
          type: 'message.upsert',
          source,
          segmentId: expectedSegmentId,
          message: failNoticeMsg,
        });
        this.scheduleHistoryArchiveTask(() =>
          this.archiveHistoryEntriesResilient(stagedEntries),
        );
      })
      .finally(() => {
        if (this.activeTurnControllers.get(turnKey) === controller) {
          this.activeTurnControllers.delete(turnKey);
          this.activeTurnExecutionKind.delete(turnKey);
          this.flushDeferredExternalWakeRestore(turnKey);
        }
        if (this.activeTurnArchiveContext.get(turnKey) === archiveTurnCtx) {
          this.activeTurnArchiveContext.delete(turnKey);
        }
        if (this.activeTurnPromisesByKey.get(turnKey) === runPromise) {
          this.activeTurnPromisesByKey.delete(turnKey);
        }
        this.activeTurnSteers.delete(turnKey);
        this.pendingStartupSteers.delete(turnKey);

        // In live mode, upstream `QueueDispatcher` is the SOLE queue executor.
        // Only the isolated test-only offline executor drains Core's local offline queue.
        if (
          !this.usesNativeRuntimeQueue() &&
          completedNaturally &&
          !this.closed &&
          !controller.signal.aborted &&
          this.currentSegmentId(source) === expectedSegmentId
        ) {
          const drainPromise = this.drainNextQueuedMessage(
            conversationId,
            source,
            turnKey,
          ).finally(() => {
            this.pendingDrainPromises.delete(drainPromise);
          });
          this.pendingDrainPromises.add(drainPromise);
        }

        this.activeTurnPromises.delete(runPromise);
      });

    this.activeTurnPromisesByKey.set(turnKey, runPromise);
    this.activeTurnPromises.add(runPromise);
  }

  private async drainNextQueuedMessage(
    conversationId: ConversationId,
    source: Conversation,
    turnKey: string,
  ): Promise<void> {
    if (this.closed || this.usesNativeRuntimeQueue()) return;
    await this.withConversationLock(turnKey, async () => {
      if (this.closed || this.isConversationBusy(turnKey)) return;
      if (this.hasPendingCardsForConversation(source)) {
        this.pausedQueueConversations.add(conversationId);
        return;
      }

      // Core's persisted queue is the sole dispatcher for BOTH online and offline turns so every
      // dequeued message becomes a visible user turn, streamed reply, and pure-history entry.
      while (!this.closed && !this.isConversationBusy(turnKey)) {
        const currentQueue = this.getQueueRecordSnapshot(conversationId);
        if (currentQueue.messages.length === 0) return;

        // Fail-closed before consuming the queue when production live runtime/model is unavailable:
        // never silently drop queued messages, fall back to fake simulated replies, or conflate
        // pre-send readiness failures with approval-card pauses (`pausedQueueConversations`).
        if (!this.allowOfflineConversationExecutor) {
          try {
            await this.ensureLiveExecutionReady(source);
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            this.appendConversationMessage(source, {
              id: `msg-n-${randomUUID().slice(0, 8)}`,
              at: new Date().toISOString(),
              kind: 'notice',
              tone: 'error',
              text: `排队消息暂未发送：${message}`,
            });
            this.setConversationStatus(source, FAILED_STATUS);
            return;
          }
        }

        const [next, ...remaining] = currentQueue.messages;
        const nextQueues: Record<string, PersistedConversationQueue> = {
          ...this.state.queues,
          [conversationId]: {
            revisionSeq: currentQueue.revisionSeq + 1,
            messages: remaining,
          },
        };
        const nextState: PersistedCoreState = {
          ...this.state,
          queues: nextQueues,
        };
        writeJsonAtomic(this.statePath, nextState);
        this.state = nextState;
        this.emitQueueChanged(conversationId);

        try {
          this.assertFoldersAuthorized(next.folders);
          const resolved = this.resolveOwnedAttachments(next.attachments);
          this.startConversationTurnLocked({
            conversationId,
            source,
            turnKey,
            text: next.text,
            attachmentRefs: resolved.map((r) => r.ref),
            legacyAttachments: toLegacyAttachments(resolved.map((r) => r.ref)),
            resolvedAttachments: resolved,
            folders: next.folders,
            clearMiniAppDraft: false,
          });
          return;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          this.appendConversationMessage(source, {
            id: `msg-n-${randomUUID().slice(0, 8)}`,
            at: new Date().toISOString(),
            kind: 'notice',
            tone: 'error',
            text: `排队消息无法发送：${message}`,
          });
          // Continue to dispatch any subsequent valid queued items instead of stalling the queue.
        }
      }
    });
  }

  private async ensureLiveExecutionReady(
    source: Conversation,
  ): Promise<TinyBunnyRuntimeHost> {
    await this.cliAccount.ensureRestoredAuthState();
    if (!this.hasAnyRunnableLiveModelSource()) {
      throw new HttpError(
        503,
        'MODEL_NOT_CONFIGURED',
        '当前未配置可用的模型或凭据，消息未发送。请先在设置中配置模型后再重试。',
      );
    }
    const host = await this.ensureLiveRuntime();
    if (!host) {
      throw new HttpError(
        503,
        'RUNTIME_UNAVAILABLE',
        '本地运行时初始化失败或不可用，消息未发送。请稍后重试。',
      );
    }
    if (source.kind === 'bunny') {
      if (!this.bunnyMainSessionId) {
        throw new HttpError(
          503,
          'RUNTIME_UNAVAILABLE',
          'Bunny 主会话未就绪，消息未发送。请稍后重试。',
        );
      }
      return host;
    }

    // Validate/create the MiniApp hidden runtime session BEFORE clearing the MiniApp draft,
    // appending the user message, or persisting requestDedupe.
    try {
      const binding = await this.ensureMiniAppHiddenRuntimeSession(
        source.appId,
        this.currentSegmentId(source),
      );
      if (!binding?.runtimeSessionId) {
        throw new HttpError(
          503,
          'RUNTIME_UNAVAILABLE',
          `MiniApp「${source.appId}」会话未就绪，消息未发送。请稍后重试。`,
        );
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new HttpError(
        503,
        'RUNTIME_UNAVAILABLE',
        `MiniApp「${source.appId}」会话初始化失败，消息未发送：${detail}`,
      );
    }
    return host;
  }

  async sendConversationMessage(
    rawConversationId: string,
    input: SendConversationInput,
    runtimeExtras?: SendConversationRuntimeExtras,
  ): Promise<SendConversationResult> {
    const { conversationId, source, turnKey } =
      this.resolvePublicConversation(rawConversationId);
    const deliveryMode = input.deliveryMode ?? 'send';
    const fingerprint = JSON.stringify({
      deliveryMode,
      text: input.text,
      attachments: input.attachments.map((a) => a.id),
      folders: input.folders.map((f) => ({
        id: f.id,
        name: f.name,
        kind: f.kind,
      })),
      ...(runtimeExtras?.clientIntent
        ? { clientIntent: runtimeExtras.clientIntent }
        : {}),
      ...(runtimeExtras?.reviewRequest
        ? { reviewRequest: runtimeExtras.reviewRequest }
        : {}),
      ...(runtimeExtras?.promptPrefix
        ? { promptPrefix: runtimeExtras.promptPrefix }
        : {}),
    });

    // Always check persisted unknown-execution barrier BEFORE cached success receipts (`e73d615ce695`).
    this.assertNotBlockedUnknownRequest(conversationId, input.requestId);
    const cachedBeforeLock =
      this.lookupRequestDedupe(conversationId, input.requestId, fingerprint) ??
      this.lookupNativeInFlightOrUnknownRequest(
        conversationId,
        input.requestId,
        fingerprint,
      );
    if (cachedBeforeLock) return cachedBeforeLock;

    this.assertFoldersAuthorized(input.folders);
    const resolvedAttachments = this.resolveOwnedAttachments(input.attachments);
    const authoritativeRefs = resolvedAttachments.map((r) => r.ref);
    const legacyAttachments = toLegacyAttachments(authoritativeRefs);

    return this.withConversationLock(turnKey, async () => {
      this.assertNotBlockedUnknownRequest(conversationId, input.requestId);
      const cached =
        this.lookupRequestDedupe(
          conversationId,
          input.requestId,
          fingerprint,
        ) ??
        this.lookupNativeInFlightOrUnknownRequest(
          conversationId,
          input.requestId,
          fingerprint,
        );
      if (cached) return cached;

      const busy = this.isConversationBusy(turnKey);
      const useNativeQueue = this.usesNativeRuntimeQueue();

      if (deliveryMode === 'send') {
        if (busy) {
          throw new HttpError(
            409,
            'CONVERSATION_BUSY',
            'Conversation is currently busy; plain send will not abort or silently convert.',
          );
        }
        const draftSnapshotBeforePreflight =
          source.kind === 'miniapp'
            ? this.miniAppGateway.getDraft(source.appId)
            : undefined;
        let preOpenedLiveStream:
          | {
              readonly host: TinyBunnyRuntimeHost;
              readonly targetSessionId: string;
              readonly requestedTurnId: string;
              readonly stream:
                | AsyncIterable<SessionStreamFrameView>
                | Iterable<SessionStreamFrameView>;
              readonly miniAppBinding?: MiniAppHiddenRuntimeSession;
              readonly inFlightOpId: string;
            }
          | undefined;
        if (useNativeQueue) {
          const openOutcome = await this.openLiveDirectSendStreamLocked({
            conversationId,
            source,
            text: input.text,
            attachmentRefs: authoritativeRefs,
            legacyAttachments,
            resolvedAttachments,
            folders: input.folders,
            requestId: input.requestId,
            fingerprint,
            ...(runtimeExtras ? { runtimeExtras } : {}),
          });
          if (openOutcome.kind === 'busy') {
            throw new HttpError(
              409,
              'CONVERSATION_BUSY',
              'Conversation is currently busy; plain send will not abort or silently convert.',
            );
          }
          preOpenedLiveStream = openOutcome.preOpened;
        }
        this.startConversationTurnLocked({
          conversationId,
          source,
          turnKey,
          text: input.text,
          attachmentRefs: authoritativeRefs,
          legacyAttachments,
          resolvedAttachments,
          folders: input.folders,
          clearMiniAppDraft: true,
          ...(draftSnapshotBeforePreflight !== undefined
            ? { clearMiniAppDraftSnapshot: draftSnapshotBeforePreflight }
            : {}),
          ...(runtimeExtras ? { runtimeExtras } : {}),
          ...(preOpenedLiveStream ? { preOpenedLiveStream } : {}),
        });
        const result: SendConversationResult = {
          deliveryMode: 'send',
          requestId: input.requestId,
        };
        if (preOpenedLiveStream) {
          this.persistRequestDedupeBestEffortAfterAdmission(conversationId, {
            requestId: input.requestId,
            fingerprint,
            result,
          });
        } else {
          this.persistRequestDedupeEntry(conversationId, {
            requestId: input.requestId,
            fingerprint,
            result,
          });
        }
        return result;
      }

      if (deliveryMode === 'steer') {
        if (useNativeQueue) {
          const draftSnapshotBeforePreflight =
            source.kind === 'miniapp'
              ? this.miniAppGateway.getDraft(source.appId)
              : undefined;
          let shouldSteerLive = busy;
          if (!shouldSteerLive) {
            const openOutcome = await this.openLiveDirectSendStreamLocked({
              conversationId,
              source,
              text: input.text,
              attachmentRefs: authoritativeRefs,
              legacyAttachments,
              resolvedAttachments,
              folders: input.folders,
              requestId: input.requestId,
              fingerprint,
              ...(runtimeExtras ? { runtimeExtras } : {}),
            });
            if (openOutcome.kind === 'opened') {
              // Idle steer starts a fresh turn; honestly report deliveryMode: 'send'.
              this.startConversationTurnLocked({
                conversationId,
                source,
                turnKey,
                text: input.text,
                attachmentRefs: authoritativeRefs,
                legacyAttachments,
                resolvedAttachments,
                folders: input.folders,
                clearMiniAppDraft: true,
                ...(draftSnapshotBeforePreflight !== undefined
                  ? { clearMiniAppDraftSnapshot: draftSnapshotBeforePreflight }
                  : {}),
                ...(runtimeExtras ? { runtimeExtras } : {}),
                preOpenedLiveStream: openOutcome.preOpened,
              });
              const result: SendConversationResult = {
                deliveryMode: 'send',
                requestId: input.requestId,
              };
              this.persistRequestDedupeBestEffortAfterAdmission(
                conversationId,
                {
                  requestId: input.requestId,
                  fingerprint,
                  result,
                },
              );
              return result;
            }
            shouldSteerLive = true;
          }

          // Busy steer in live mode: delegate directly to upstream `steer({ raceFallback: 'queue' })`.
          // NEVER delete-then-copy when upstream returns `mode: 'queued'`; upstream SQLite is the sole queue.
          const host = await this.ensureLiveExecutionReady(source);
          const segmentId = this.currentSegmentId(source);
          const targetSessionId =
            source.kind === 'bunny'
              ? this.bunnyMainSessionId
              : (
                  await this.ensureMiniAppHiddenRuntimeSession(
                    source.appId,
                    segmentId,
                  )
                )?.runtimeSessionId;
          if (!targetSessionId) {
            throw new HttpError(
              503,
              'RUNTIME_UNAVAILABLE',
              '目标会话未就绪，插话未发送。请稍后重试。',
            );
          }

          const folderAuth = this.captureAuthorizedFolderSnapshot(
            input.folders,
          );
          const rawSteerPrompt = formatWishPrompt(
            input.text,
            input.folders,
            (id) => folderAuth.pathsById.get(id),
          );
          const promptContent = runtimeExtras?.promptPrefix
            ? rawSteerPrompt
              ? `${runtimeExtras.promptPrefix}\n\n${rawSteerPrompt}`
              : runtimeExtras.promptPrefix
            : rawSteerPrompt;
          const steerAttachments = resolvedAttachments.map((item) => ({
            type: (item.ref.kind === 'image' ? 'image' : 'file') as
              | 'image'
              | 'file',
            filePath: item.filePath,
            fileName: item.ref.name,
            mimeType: item.ref.mimeType,
            sizeBytes: item.ref.sizeBytes,
          }));
          const priorQueueItemIds =
            this.nativeQueue.getKnownItemIdsForConversation(
              conversationId,
              targetSessionId,
            );
          const inFlightOpId = buildInFlightOpId(
            conversationId,
            input.requestId,
          );
          this.activeSubmittingOpIds.add(inFlightOpId);
          try {
            this.nativeQueue.recordInFlight({
              id: inFlightOpId,
              conversationId,
              sessionId: targetSessionId,
              segmentId,
              requestId: input.requestId,
              fingerprint,
              deliveryMode: 'steer',
              text: input.text,
              promptContent,
              attachments: authoritativeRefs,
              folders: input.folders.map((f) => ({ ...f })),
              folderGrantGenerations: folderAuth.generations,
              priorQueueItemIds,
              at: new Date().toISOString(),
              phase: 'submitting',
            });

            const turnCtxBeforeSteer =
              this.activeTurnArchiveContext.get(turnKey);
            const releaseMetaCommit =
              this.registerPendingQueueMetaCommit(turnKey);
            let steerReceipt: Awaited<ReturnType<typeof host.cliService.steer>>;
            try {
              steerReceipt = await host.cliService.steer({
                sessionId: targetSessionId,
                source: 'api',
                message: {
                  content: promptContent,
                  ...(steerAttachments.length > 0
                    ? { attachments: steerAttachments }
                    : {}),
                },
                producerId: 'tiny-bunny',
                idempotencyKey: input.requestId,
                raceFallback: 'queue',
              });
            } catch (error) {
              releaseMetaCommit();
              const mapped = mapUpstreamQueueError(error, 'steer');
              // Preserve `inFlightOpId` ONLY on ambiguous transport/runtime failures; clear on deterministic 4xx rejections.
              if (mapped.status >= 400 && mapped.status < 500) {
                try {
                  this.nativeQueue.clearInFlight(inFlightOpId);
                } catch {
                  // Best-effort cleanup.
                }
              }
              throw mapped;
            }

            if (steerReceipt.mode === 'queued') {
              const itemId = steerReceipt.queue.itemId;
              const enqueuedAt = new Date().toISOString();
              const queuedMsg: QueuedMessage = {
                id: itemId,
                enqueuedAt,
                text: input.text,
                attachments: authoritativeRefs,
                folders: input.folders.map((f) => ({ ...f })),
              };
              const itemMeta: NativeQueueItemMeta = {
                itemId,
                conversationId,
                sessionId: targetSessionId,
                segmentId,
                requestId: input.requestId,
                enqueuedAt,
                text: input.text,
                promptContent,
                ...(runtimeExtras?.clientIntent
                  ? { clientIntent: runtimeExtras.clientIntent }
                  : {}),
                ...(runtimeExtras?.reviewRequest
                  ? { reviewRequest: runtimeExtras.reviewRequest }
                  : {}),
                attachments: authoritativeRefs,
                folders: input.folders.map((f) => ({ ...f })),
                folderGrantGenerations: folderAuth.generations,
              };
              let metaPersisted = false;
              try {
                this.nativeQueue.setItemMeta(itemMeta);
                metaPersisted = true;
              } catch (metaErr) {
                console.warn(
                  `[tiny-bunny-core] Failed to persist steer queued item meta (${itemId}): ${metaErr instanceof Error ? metaErr.message : String(metaErr)}`,
                );
                try {
                  this.nativeQueue.updateInFlight(inFlightOpId, {
                    queueItemId: itemId,
                  });
                } catch {
                  // Original submitting record with full folders/attachments stays on disk.
                }
              } finally {
                releaseMetaCommit();
              }

              // Re-validate captured folder generations immediately after admission to close TOCTOU re-grants.
              if (
                input.folders.length > 0 &&
                !this.isQueuedItemFolderAuthValid(itemMeta).valid
              ) {
                await this.cancelNativeQueuedItemsForInvalidFolders(
                  host,
                  input.folders.map((f) => f.id),
                ).catch(() => undefined);
                if (metaPersisted) {
                  try {
                    this.nativeQueue.clearInFlight(inFlightOpId);
                  } catch {
                    // Best-effort cleanup.
                  }
                }
                throw new HttpError(
                  403,
                  'FOLDER_NOT_AUTHORIZED',
                  '目录授权在排队提交期间发生变更，已自动撤销该排队消息，请刷新后重新提交。',
                );
              }

              if (source.kind === 'miniapp') {
                this.ensureMiniAppPresentForChat(source.appId, {
                  clearDraft: true,
                });
              }
              const result: SendConversationResult = {
                deliveryMode: 'enqueue',
                requestId: input.requestId,
                message: queuedMsg,
              };
              // Persist dedupe receipt BEFORE refreshing queue & clearing `inFlightOpId` (`2051503f53a9`).
              this.persistRequestDedupeBestEffortAfterAdmission(
                conversationId,
                {
                  requestId: input.requestId,
                  fingerprint,
                  result,
                  queuedMessageId: itemId,
                },
              );
              await this.refreshNativeQueueProjection(
                conversationId,
                host,
                targetSessionId,
              ).catch(() => undefined);
              if (metaPersisted) {
                try {
                  this.nativeQueue.clearInFlight(inFlightOpId);
                } catch {
                  // Best-effort cleanup.
                }
              }
              return result;
            }

            releaseMetaCommit();

            if (steerReceipt.mode === 'activated') {
              if (source.kind === 'miniapp') {
                this.ensureMiniAppPresentForChat(source.appId, {
                  clearDraft: true,
                });
              }
              this.externalWakeTurnStatusBySession.delete(targetSessionId);
              this.activeRuntimeTurnBySession.set(targetSessionId, {
                turnId: steerReceipt.turnId,
                source: 'steer-activated',
              });
              try {
                this.nativeQueue.updateInFlight(inFlightOpId, {
                  turnId: steerReceipt.turnId,
                  phase: 'running',
                });
              } catch {
                // Submitting op already on disk; observer will also track turnId.
              }
              const result: SendConversationResult = {
                deliveryMode: 'send',
                requestId: input.requestId,
              };
              this.persistRequestDedupeBestEffortAfterAdmission(
                conversationId,
                {
                  requestId: input.requestId,
                  fingerprint,
                  result,
                },
              );
              this.launchNativeRuntimeTurnObserver({
                host,
                conversationId,
                source,
                turnKey,
                sessionId: targetSessionId,
                turnId: steerReceipt.turnId,
                inFlightOpId,
                deliveryMode: 'steer',
                acceptedDeliveryMode: 'send',
                overrideUserMeta: {
                  id: `msg-steer-u-${input.requestId}`,
                  text: input.text,
                  attachments: authoritativeRefs,
                  folders: input.folders.map((f) => ({ ...f })),
                },
                completionPromise: steerReceipt.completion,
              });
              return result;
            }

            if (steerReceipt.mode === 'duplicate') {
              const existingMeta = this.nativeQueue.findItemMetaByRequestId(
                conversationId,
                input.requestId,
              );
              const projected = await this.refreshNativeQueueProjection(
                conversationId,
                host,
                targetSessionId,
              ).catch(() => this.nativeQueue.getProjectedQueue(conversationId));
              const stillQueued = existingMeta
                ? projected.messages.find((m) => m.id === existingMeta.itemId)
                : undefined;
              const result: SendConversationResult = stillQueued
                ? {
                    deliveryMode: 'enqueue',
                    requestId: input.requestId,
                    message: stillQueued,
                  }
                : {
                    deliveryMode: 'steer',
                    requestId: input.requestId,
                  };
              this.persistRequestDedupeBestEffortAfterAdmission(
                conversationId,
                {
                  requestId: input.requestId,
                  fingerprint,
                  result,
                  ...(stillQueued ? { queuedMessageId: stillQueued.id } : {}),
                },
              );
              try {
                this.nativeQueue.clearInFlight(inFlightOpId);
              } catch {
                // Best-effort cleanup.
              }
              return result;
            }

            // steerReceipt.mode === 'steered'
            if (source.kind === 'miniapp') {
              this.ensureMiniAppPresentForChat(source.appId, {
                clearDraft: true,
              });
            }
            const steerUserMsgId = `msg-steer-u-${input.requestId}`;
            const currentMsgs =
              source.kind === 'bunny'
                ? this.state.bunny.messages
                : this.ensureMiniAppDetail(source.appId).messages;
            if (!currentMsgs.some((m) => m.id === steerUserMsgId)) {
              const steerUserMsg: ChatMessage = {
                id: steerUserMsgId,
                at: new Date().toISOString(),
                kind: 'user',
                text: input.text,
                attachments: legacyAttachments,
                ...(authoritativeRefs.length > 0
                  ? { attachmentRefs: authoritativeRefs }
                  : {}),
                folders: input.folders.map((f) => ({ ...f })),
              };
              this.appendConversationMessage(source, steerUserMsg);
              if (
                turnCtxBeforeSteer &&
                this.activeTurnArchiveContext.get(turnKey) ===
                  turnCtxBeforeSteer &&
                !turnCtxBeforeSteer.archivedSnapshotTaken
              ) {
                turnCtxBeforeSteer.userMessageIds.add(steerUserMsgId);
                turnCtxBeforeSteer.userMessages.set(
                  steerUserMsgId,
                  steerUserMsg,
                );
              } else if (turnCtxBeforeSteer) {
                const lateMeta = this.buildHistoryMetadata(source, {
                  folders: turnCtxBeforeSteer.folders,
                  projectIdPinned: true,
                  ...(turnCtxBeforeSteer.projectId
                    ? { projectId: turnCtxBeforeSteer.projectId }
                    : {}),
                  ...(turnCtxBeforeSteer.sessionId
                    ? { sessionId: turnCtxBeforeSteer.sessionId }
                    : {}),
                  ...(turnCtxBeforeSteer.turnId
                    ? {
                        turnIdsByMessageId: {
                          [steerUserMsgId]: turnCtxBeforeSteer.turnId,
                        },
                      }
                    : {}),
                });
                const lateEntries = extractPureHistoryEntries(
                  source,
                  turnCtxBeforeSteer.segmentId,
                  [steerUserMsg],
                  lateMeta,
                );
                this.stagePendingHistoryEntries(lateEntries);
                this.scheduleHistoryArchiveTask(() =>
                  this.archiveHistoryEntriesResilient(lateEntries),
                );
              }
            }
            const result: SendConversationResult = {
              deliveryMode: 'steer',
              requestId: input.requestId,
            };
            this.persistRequestDedupeBestEffortAfterAdmission(conversationId, {
              requestId: input.requestId,
              fingerprint,
              result,
            });
            try {
              this.nativeQueue.clearInFlight(inFlightOpId);
            } catch {
              // Best-effort cleanup.
            }
            return result;
          } finally {
            this.activeSubmittingOpIds.delete(inFlightOpId);
          }
        }

        // Isolated offline test executor steer path (unreachable in live/production mode).
        if (!busy) {
          const draftSnapshotBeforePreflight =
            source.kind === 'miniapp'
              ? this.miniAppGateway.getDraft(source.appId)
              : undefined;
          this.startConversationTurnLocked({
            conversationId,
            source,
            turnKey,
            text: input.text,
            attachmentRefs: authoritativeRefs,
            legacyAttachments,
            resolvedAttachments,
            folders: input.folders,
            clearMiniAppDraft: true,
            ...(draftSnapshotBeforePreflight !== undefined
              ? { clearMiniAppDraftSnapshot: draftSnapshotBeforePreflight }
              : {}),
            ...(runtimeExtras ? { runtimeExtras } : {}),
          });
          const result: SendConversationResult = {
            deliveryMode: 'send',
            requestId: input.requestId,
          };
          this.persistRequestDedupeEntry(conversationId, {
            requestId: input.requestId,
            fingerprint,
            result,
          });
          return result;
        }

        // Offline non-destructive steer: inject into running turn without aborting it.
        if (source.kind === 'miniapp') {
          this.ensureMiniAppPresentForChat(source.appId, { clearDraft: true });
        }
        const offlineSteerMsgId = `msg-u-${randomUUID().slice(0, 8)}`;
        const offlineSteerMsg: ChatMessage = {
          id: offlineSteerMsgId,
          at: new Date().toISOString(),
          kind: 'user',
          text: input.text,
          attachments: legacyAttachments,
          ...(authoritativeRefs.length > 0
            ? { attachmentRefs: authoritativeRefs }
            : {}),
          folders: input.folders.map((f) => ({ ...f })),
        };
        this.appendConversationMessage(source, offlineSteerMsg);
        const offlineTurnCtx = this.activeTurnArchiveContext.get(turnKey);
        if (offlineTurnCtx) {
          offlineTurnCtx.userMessageIds.add(offlineSteerMsgId);
          offlineTurnCtx.userMessages.set(offlineSteerMsgId, offlineSteerMsg);
        }
        const pendingSteers = this.activeTurnSteers.get(turnKey);
        if (pendingSteers) {
          pendingSteers.push(input.text);
        }
        const result: SendConversationResult = {
          deliveryMode: 'steer',
          requestId: input.requestId,
        };
        this.persistRequestDedupeEntry(conversationId, {
          requestId: input.requestId,
          fingerprint,
          result,
        });
        return result;
      }

      // deliveryMode === 'enqueue'
      if (useNativeQueue) {
        const host = await this.ensureLiveExecutionReady(source);
        const segmentId = this.currentSegmentId(source);
        const targetSessionId =
          source.kind === 'bunny'
            ? this.bunnyMainSessionId
            : (
                await this.ensureMiniAppHiddenRuntimeSession(
                  source.appId,
                  segmentId,
                )
              )?.runtimeSessionId;
        if (!targetSessionId) {
          throw new HttpError(
            503,
            'RUNTIME_UNAVAILABLE',
            '目标会话未就绪，排队消息未提交。请稍后重试。',
          );
        }

        const folderAuth = this.captureAuthorizedFolderSnapshot(input.folders);
        const rawEnqueuePrompt = formatWishPrompt(
          input.text,
          input.folders,
          (id) => folderAuth.pathsById.get(id),
        );
        const promptContent = runtimeExtras?.promptPrefix
          ? rawEnqueuePrompt
            ? `${runtimeExtras.promptPrefix}\n\n${rawEnqueuePrompt}`
            : runtimeExtras.promptPrefix
          : rawEnqueuePrompt;
        const upstreamAttachments: AttachmentInput[] = resolvedAttachments.map(
          (r) => r.upstream,
        );
        const priorQueueItemIds =
          this.nativeQueue.getKnownItemIdsForConversation(
            conversationId,
            targetSessionId,
          );
        const inFlightOpId = buildInFlightOpId(conversationId, input.requestId);
        this.activeSubmittingOpIds.add(inFlightOpId);
        try {
          this.nativeQueue.recordInFlight({
            id: inFlightOpId,
            conversationId,
            sessionId: targetSessionId,
            segmentId,
            requestId: input.requestId,
            fingerprint,
            deliveryMode: 'enqueue',
            text: input.text,
            promptContent,
            attachments: authoritativeRefs,
            folders: input.folders.map((f) => ({ ...f })),
            folderGrantGenerations: folderAuth.generations,
            priorQueueItemIds,
            at: new Date().toISOString(),
            phase: 'submitting',
          });

          const releaseMetaCommit =
            this.registerPendingQueueMetaCommit(turnKey);
          let enqueued: Awaited<
            ReturnType<typeof host.cliService.enqueueMessage>
          >;
          try {
            enqueued = await host.cliService.enqueueMessage({
              id: targetSessionId,
              content: promptContent,
              ...(upstreamAttachments.length > 0
                ? { attachments: upstreamAttachments }
                : {}),
              clientRequestId: input.requestId,
              ...(runtimeExtras?.clientIntent
                ? { clientIntent: runtimeExtras.clientIntent }
                : {}),
              ...(runtimeExtras?.reviewRequest
                ? { reviewRequest: runtimeExtras.reviewRequest }
                : {}),
            });
          } catch (error) {
            releaseMetaCommit();
            const mapped = mapUpstreamQueueError(error, 'enqueue');
            if (mapped.status >= 400 && mapped.status < 500) {
              try {
                this.nativeQueue.clearInFlight(inFlightOpId);
              } catch {
                // Best-effort cleanup.
              }
            }
            throw mapped;
          }

          const itemId = enqueued.itemId?.trim();
          if (!itemId) {
            releaseMetaCommit();
            throw new HttpError(
              502,
              'NATIVE_QUEUE_ERROR',
              'Upstream enqueueMessage did not return an itemId.',
            );
          }

          const enqueuedAt = new Date().toISOString();
          const queuedMsg: QueuedMessage = {
            id: itemId,
            enqueuedAt,
            text: input.text,
            attachments: authoritativeRefs,
            folders: input.folders.map((f) => ({ ...f })),
          };
          const itemMeta: NativeQueueItemMeta = {
            itemId,
            conversationId,
            sessionId: targetSessionId,
            segmentId,
            requestId: input.requestId,
            enqueuedAt,
            text: input.text,
            promptContent,
            ...(runtimeExtras?.clientIntent
              ? { clientIntent: runtimeExtras.clientIntent }
              : {}),
            ...(runtimeExtras?.reviewRequest
              ? { reviewRequest: runtimeExtras.reviewRequest }
              : {}),
            attachments: authoritativeRefs,
            folders: input.folders.map((f) => ({ ...f })),
            folderGrantGenerations: folderAuth.generations,
          };
          let metaPersisted = false;
          try {
            this.nativeQueue.setItemMeta(itemMeta);
            metaPersisted = true;
          } catch (metaErr) {
            console.warn(
              `[tiny-bunny-core] Failed to persist enqueued item meta (${itemId}): ${metaErr instanceof Error ? metaErr.message : String(metaErr)}`,
            );
            try {
              this.nativeQueue.updateInFlight(inFlightOpId, {
                queueItemId: itemId,
              });
            } catch {
              // Submitting op with full folders/attachments stays on disk.
            }
          } finally {
            releaseMetaCommit();
          }

          // Re-validate captured folder generations immediately after admission to close TOCTOU re-grants.
          if (
            input.folders.length > 0 &&
            !this.isQueuedItemFolderAuthValid(itemMeta).valid
          ) {
            await this.cancelNativeQueuedItemsForInvalidFolders(
              host,
              input.folders.map((f) => f.id),
            ).catch(() => undefined);
            if (metaPersisted) {
              try {
                this.nativeQueue.clearInFlight(inFlightOpId);
              } catch {
                // Best-effort cleanup.
              }
            }
            throw new HttpError(
              403,
              'FOLDER_NOT_AUTHORIZED',
              '目录授权在排队提交期间发生变更，已自动撤销该排队消息，请刷新后重新提交。',
            );
          }

          if (source.kind === 'miniapp') {
            this.ensureMiniAppPresentForChat(source.appId, {
              clearDraft: true,
            });
          }
          const result: SendConversationResult = {
            deliveryMode: 'enqueue',
            requestId: input.requestId,
            message: queuedMsg,
          };
          // Persist dedupe receipt BEFORE refreshing queue & clearing `inFlightOpId` (`bc6d042ca5b5`).
          this.persistRequestDedupeBestEffortAfterAdmission(conversationId, {
            requestId: input.requestId,
            fingerprint,
            result,
            queuedMessageId: itemId,
          });
          await this.refreshNativeQueueProjection(
            conversationId,
            host,
            targetSessionId,
          ).catch(() => undefined);
          if (metaPersisted) {
            try {
              this.nativeQueue.clearInFlight(inFlightOpId);
            } catch {
              // Best-effort cleanup.
            }
          }
          return result;
        } finally {
          this.activeSubmittingOpIds.delete(inFlightOpId);
        }
      }

      // Isolated offline test executor enqueue path (unreachable in live/production mode).
      const queuedMsg: QueuedMessage = {
        id: `q-${randomUUID().slice(0, 8)}`,
        enqueuedAt: new Date().toISOString(),
        text: input.text,
        attachments: authoritativeRefs,
        folders: input.folders.map((f) => ({ ...f })),
      };
      const currentQueue = this.getQueueRecordSnapshot(conversationId);
      const nextMessages = [...currentQueue.messages, queuedMsg];
      const result: SendConversationResult = {
        deliveryMode: 'enqueue',
        requestId: input.requestId,
        message: queuedMsg,
      };
      const pendingIds = new Set(nextMessages.map((m) => m.id));
      const dedupeEntry: RequestDedupeEntry = {
        requestId: input.requestId,
        fingerprint,
        result,
        queuedMessageId: queuedMsg.id,
      };
      const nextDedupe = this.buildNextRequestDedupeEntries(
        conversationId,
        dedupeEntry,
        pendingIds,
      );
      const nextDrafts = { ...this.state.miniAppDrafts };
      if (source.kind === 'miniapp') {
        delete nextDrafts[source.appId];
      }
      const nextState: PersistedCoreState = {
        ...this.state,
        miniAppDrafts: nextDrafts,
        queues: {
          ...this.state.queues,
          [conversationId]: {
            revisionSeq: currentQueue.revisionSeq + 1,
            messages: nextMessages,
          },
        },
        requestDedupe: {
          ...this.state.requestDedupe,
          [conversationId]: nextDedupe,
        },
      };
      writeJsonAtomic(this.statePath, nextState);
      this.state = nextState;
      if (source.kind === 'miniapp') {
        this.miniAppGateway.clearDraft(source.appId);
      }
      this.recordRequestDedupeInMemory(conversationId, dedupeEntry, nextDedupe);
      this.emitQueueChanged(conversationId);
      return result;
    });
  }

  async listConversationQueue(
    rawConversationId: string,
  ): Promise<ConversationQueue> {
    const { conversationId, source } =
      this.resolvePublicConversation(rawConversationId);
    if (this.usesNativeRuntimeQueue()) {
      const runtimeSession =
        this.getActiveRuntimeSessionForConversation(source);
      if (this.runtimeHost && runtimeSession) {
        return this.refreshNativeQueueProjection(
          conversationId,
          this.runtimeHost,
          runtimeSession.sessionId,
        );
      }
      return this.nativeQueue.getProjectedQueue(conversationId);
    }
    return this.toConversationQueue(conversationId);
  }

  attachQueueSseClient(
    rawConversationId: string,
    res: ServerResponse,
    afterCursor?: Cursor,
  ): () => void {
    const { conversationId } =
      this.resolvePublicConversation(rawConversationId);
    return this.queueEvents.attachSseClient(conversationId, res, afterCursor);
  }

  async updateQueuedMessage(
    rawConversationId: string,
    messageId: string,
    input: UpdateQueuedMessageInput,
  ): Promise<ConversationQueue> {
    const { conversationId, source, turnKey } =
      this.resolvePublicConversation(rawConversationId);
    this.assertFoldersAuthorized(input.content.folders);
    const resolvedAttachments = this.resolveOwnedAttachments(
      input.content.attachments,
    );
    const authoritativeRefs = resolvedAttachments.map((r) => r.ref);

    return this.withConversationLock(turnKey, async () => {
      if (this.usesNativeRuntimeQueue()) {
        const host = this.runtimeHost ?? (await this.ensureLiveRuntime());
        const runtimeSession =
          this.getActiveRuntimeSessionForConversation(source);
        if (!host || !runtimeSession) {
          throw new HttpError(
            503,
            'RUNTIME_UNAVAILABLE',
            '本地运行时不可用，无法修改排队消息。',
          );
        }

        const listed = await host.cliService.listQueueMessages({
          id: runtimeSession.sessionId,
        });
        const rawItems = Array.isArray(listed.items) ? listed.items : [];
        const rawUpstreamItem = rawItems.find(
          (item) => item.itemId === messageId,
        );

        // Reconcile any unresolved previous pendingEdit BEFORE accepting a new edit so a second
        // edit can NEVER overwrite an unconfirmed prior edit (`fcac4d1246af`).
        const existingPendingEdit = this.nativeQueue.getPendingEdit(messageId);
        if (existingPendingEdit && rawUpstreamItem) {
          const editState = this.reconcilePendingEditAgainstUpstreamItem(
            existingPendingEdit,
            rawUpstreamItem,
          );
          if (editState === 'ambiguous') {
            throw new HttpError(
              409,
              'QUEUE_EDIT_RECONCILE_REQUIRED',
              '该排队消息存在尚未对账的编辑记录，请刷新后核对或删除后重新提交。',
            );
          }
        }

        const synced = this.nativeQueue.applyUpstreamSnapshot(
          conversationId,
          rawItems,
          {
            paused: listed.paused === true,
          },
        );
        if (synced.changed) {
          this.queueEvents.emit(synced.queue);
        }
        const currentProjection = synced.queue;
        if (input.expectedRevision !== currentProjection.revision) {
          throw new HttpError(
            409,
            'QUEUE_REVISION_CONFLICT',
            `Queue revision mismatch: expected "${input.expectedRevision}", current is "${currentProjection.revision}".`,
          );
        }
        const target = currentProjection.messages.find(
          (m) => m.id === messageId,
        );
        if (!target) {
          throw new HttpError(
            404,
            'NOT_FOUND',
            `Queued message "${messageId}" was not found.`,
          );
        }
        if (this.nativeQueue.hasPendingInvalidCancellation(messageId)) {
          throw new HttpError(
            409,
            'QUEUE_ITEM_CANCEL_PENDING',
            '该排队消息因目录授权失效正在等待撤销，暂不支持编辑，请刷新后重新提交。',
          );
        }

        const existingMeta = this.nativeQueue.getItemMeta(messageId);
        // Protect against silently wiping hidden native attachments/folders when host metadata
        // is missing and the client submits empty attachment/folder arrays from fallback projection.
        if (
          !existingMeta &&
          rawUpstreamItem &&
          ((Array.isArray(rawUpstreamItem.attachments) &&
            rawUpstreamItem.attachments.length > 0) ||
            hasRawHostPromptMarkers(rawUpstreamItem.content ?? '')) &&
          input.content.attachments.length === 0 &&
          input.content.folders.length === 0
        ) {
          throw new HttpError(
            409,
            'QUEUE_ITEM_METADATA_UNAVAILABLE',
            '该排队消息缺少宿主附件或目录元数据，为防止覆盖丢失原引用暂不支持直接编辑，请删除后重新提交。',
          );
        }

        const folderAuth = this.captureAuthorizedFolderSnapshot(
          input.content.folders,
        );
        const promptContent = formatWishPrompt(
          input.content.text,
          input.content.folders,
          (id) => folderAuth.pathsById.get(id),
        );
        const upstreamAttachments: AttachmentInput[] = resolvedAttachments.map(
          (r) => r.upstream,
        );
        const nextAttachmentSignature =
          computeAttachmentSignatureFromInputs(upstreamAttachments);
        const previousPromptContent =
          rawUpstreamItem?.content ?? existingMeta?.promptContent;
        const previousAttachmentSignature =
          computeAttachmentSignatureFromUpstream(rawUpstreamItem?.attachments);
        const nextMeta: NativeQueueItemMeta = {
          itemId: messageId,
          conversationId,
          sessionId: runtimeSession.sessionId,
          segmentId: existingMeta?.segmentId ?? this.currentSegmentId(source),
          requestId: existingMeta?.requestId ?? `edit-${messageId}`,
          enqueuedAt: existingMeta?.enqueuedAt ?? target.enqueuedAt,
          text: input.content.text,
          promptContent,
          attachments: authoritativeRefs,
          folders: input.content.folders.map((f) => ({ ...f })),
          folderGrantGenerations: folderAuth.generations,
        };
        // Persist pending edit (including BOTH text & attachment signatures) BEFORE calling upstream
        // so crash recovery distinguishes text edits and attachment-only edits cleanly (`224bd30e4034`).
        this.nativeQueue.setPendingEdit({
          itemId: messageId,
          conversationId,
          sessionId: runtimeSession.sessionId,
          ...(previousPromptContent !== undefined
            ? { previousPromptContent }
            : {}),
          previousAttachmentSignature,
          nextPromptContent: promptContent,
          nextAttachmentSignature,
          nextMeta,
          at: new Date().toISOString(),
        });

        const revBeforeMutation =
          this.nativeQueue.getRevisionSeq(conversationId);
        try {
          await host.cliService.updateQueueItem({
            id: runtimeSession.sessionId,
            itemId: messageId,
            content: promptContent,
            attachments: upstreamAttachments,
          });
        } catch (error) {
          const mapped = mapUpstreamQueueError(error, 'update');
          if (mapped.status >= 400 && mapped.status < 500) {
            try {
              this.nativeQueue.clearPendingEdit(messageId);
            } catch {
              // Best-effort cleanup on deterministic rejection.
            }
          }
          await this.refreshNativeQueueProjection(
            conversationId,
            host,
            runtimeSession.sessionId,
          ).catch(() => undefined);
          throw mapped;
        }

        this.nativeQueue.commitPendingEdit(messageId, nextMeta);

        // Re-validate captured folder generations immediately after edit to close TOCTOU re-grants.
        if (
          input.content.folders.length > 0 &&
          !this.isQueuedItemFolderAuthValid(nextMeta).valid
        ) {
          await this.cancelNativeQueuedItemsForInvalidFolders(
            host,
            input.content.folders.map((f) => f.id),
          ).catch(() => undefined);
          throw new HttpError(
            403,
            'FOLDER_NOT_AUTHORIZED',
            '目录授权在编辑排队消息期间发生变更，已自动撤销该排队消息，请刷新后重新提交。',
          );
        }

        return this.refreshNativeQueueProjection(
          conversationId,
          host,
          runtimeSession.sessionId,
          { forceBumpOnlyIfRevisionStillSeq: revBeforeMutation },
        );
      }

      const currentQueue = this.getQueueRecordSnapshot(conversationId);
      const currentRevision = `qrev-${currentQueue.revisionSeq}`;
      if (input.expectedRevision !== currentRevision) {
        throw new HttpError(
          409,
          'QUEUE_REVISION_CONFLICT',
          `Queue revision mismatch: expected "${input.expectedRevision}", current is "${currentRevision}".`,
        );
      }
      const idx = currentQueue.messages.findIndex((m) => m.id === messageId);
      if (idx < 0) {
        throw new HttpError(
          404,
          'NOT_FOUND',
          `Queued message "${messageId}" was not found.`,
        );
      }

      const nextMessages = [...currentQueue.messages];
      nextMessages[idx] = {
        ...nextMessages[idx],
        text: input.content.text,
        attachments: authoritativeRefs,
        folders: input.content.folders.map((f) => ({ ...f })),
      };
      const nextState: PersistedCoreState = {
        ...this.state,
        queues: {
          ...this.state.queues,
          [conversationId]: {
            revisionSeq: currentQueue.revisionSeq + 1,
            messages: nextMessages,
          },
        },
      };
      writeJsonAtomic(this.statePath, nextState);
      this.state = nextState;
      return this.emitQueueChanged(conversationId);
    });
  }

  async reorderQueuedMessages(
    rawConversationId: string,
    input: ReorderQueuedMessagesInput,
  ): Promise<ConversationQueue> {
    const { conversationId, source, turnKey } =
      this.resolvePublicConversation(rawConversationId);

    return this.withConversationLock(turnKey, async () => {
      if (this.usesNativeRuntimeQueue()) {
        const host = this.runtimeHost ?? (await this.ensureLiveRuntime());
        const runtimeSession =
          this.getActiveRuntimeSessionForConversation(source);
        if (!host || !runtimeSession) {
          throw new HttpError(
            503,
            'RUNTIME_UNAVAILABLE',
            '本地运行时不可用，无法调整排队顺序。',
          );
        }

        const listed = await host.cliService.listQueueMessages({
          id: runtimeSession.sessionId,
        });
        const rawItems = Array.isArray(listed.items) ? listed.items : [];
        const synced = this.nativeQueue.applyUpstreamSnapshot(
          conversationId,
          rawItems,
          {
            paused: listed.paused === true,
          },
        );
        if (synced.changed) {
          this.queueEvents.emit(synced.queue);
        }
        if (input.expectedRevision !== synced.queue.revision) {
          throw new HttpError(
            409,
            'QUEUE_REVISION_CONFLICT',
            `Queue revision mismatch: expected "${input.expectedRevision}", current is "${synced.queue.revision}".`,
          );
        }

        const completeOrder = buildCompleteUpstreamReorderIds(
          rawItems,
          input.messageIds,
          this.nativeQueue.getAllItemMetaMap(),
        );
        const revBeforeMutation =
          this.nativeQueue.getRevisionSeq(conversationId);
        try {
          await host.cliService.reorderQueue({
            id: runtimeSession.sessionId,
            itemIds: completeOrder,
          });
        } catch (error) {
          await this.refreshNativeQueueProjection(
            conversationId,
            host,
            runtimeSession.sessionId,
          ).catch(() => undefined);
          throw mapUpstreamQueueError(error, 'reorder');
        }
        return this.refreshNativeQueueProjection(
          conversationId,
          host,
          runtimeSession.sessionId,
          { forceBumpOnlyIfRevisionStillSeq: revBeforeMutation },
        );
      }

      const currentQueue = this.getQueueRecordSnapshot(conversationId);
      const currentRevision = `qrev-${currentQueue.revisionSeq}`;
      if (input.expectedRevision !== currentRevision) {
        throw new HttpError(
          409,
          'QUEUE_REVISION_CONFLICT',
          `Queue revision mismatch: expected "${input.expectedRevision}", current is "${currentRevision}".`,
        );
      }
      const byId = new Map(currentQueue.messages.map((m) => [m.id, m]));
      if (
        input.messageIds.length !== currentQueue.messages.length ||
        input.messageIds.some((id) => !byId.has(id))
      ) {
        throw new HttpError(
          409,
          'QUEUE_STALE_MEMBERSHIP',
          'messageIds must be a complete permutation of currently pending queued message IDs.',
        );
      }

      const nextState: PersistedCoreState = {
        ...this.state,
        queues: {
          ...this.state.queues,
          [conversationId]: {
            revisionSeq: currentQueue.revisionSeq + 1,
            messages: input.messageIds.map((id) => {
              const msg = byId.get(id);
              if (!msg) {
                throw new HttpError(
                  409,
                  'QUEUE_STALE_MEMBERSHIP',
                  'messageIds must be a complete permutation of currently pending queued message IDs.',
                );
              }
              return msg;
            }),
          },
        },
      };
      writeJsonAtomic(this.statePath, nextState);
      this.state = nextState;
      return this.emitQueueChanged(conversationId);
    });
  }

  async deleteQueuedMessage(
    rawConversationId: string,
    messageId: string,
    input: DeleteQueuedMessageInput,
  ): Promise<ConversationQueue> {
    const { conversationId, source, turnKey } =
      this.resolvePublicConversation(rawConversationId);

    return this.withConversationLock(turnKey, async () => {
      if (this.usesNativeRuntimeQueue()) {
        const host = this.runtimeHost ?? (await this.ensureLiveRuntime());
        const runtimeSession =
          this.getActiveRuntimeSessionForConversation(source);
        if (!host || !runtimeSession) {
          throw new HttpError(
            503,
            'RUNTIME_UNAVAILABLE',
            '本地运行时不可用，无法删除排队消息。',
          );
        }

        const currentProjection = await this.refreshNativeQueueProjection(
          conversationId,
          host,
          runtimeSession.sessionId,
        );
        if (input.expectedRevision !== currentProjection.revision) {
          throw new HttpError(
            409,
            'QUEUE_REVISION_CONFLICT',
            `Queue revision mismatch: expected "${input.expectedRevision}", current is "${currentProjection.revision}".`,
          );
        }
        if (!currentProjection.messages.some((m) => m.id === messageId)) {
          throw new HttpError(
            404,
            'NOT_FOUND',
            `Queued message "${messageId}" was not found.`,
          );
        }

        const revBeforeMutation =
          this.nativeQueue.getRevisionSeq(conversationId);
        try {
          await host.cliService.deleteQueueItem({
            id: runtimeSession.sessionId,
            itemId: messageId,
          });
        } catch (error) {
          await this.refreshNativeQueueProjection(
            conversationId,
            host,
            runtimeSession.sessionId,
          ).catch(() => undefined);
          throw mapUpstreamQueueError(error, 'delete');
        }
        this.nativeQueue.deleteItemMeta(messageId);
        this.nativeQueue.clearPendingEdit(messageId);
        this.nativeQueue.clearPendingInvalidCancellation(messageId);
        this.nativeQueue.clearSeenUnattributedUserItemId(
          conversationId,
          messageId,
        );
        try {
          this.nativeQueue.removeItemFromPendingTurnOverClears(messageId);
        } catch {
          // Best-effort removal from any stale rollback journal (`57214c01dd6f`).
        }
        return this.refreshNativeQueueProjection(
          conversationId,
          host,
          runtimeSession.sessionId,
          { forceBumpOnlyIfRevisionStillSeq: revBeforeMutation },
        );
      }

      const currentQueue = this.getQueueRecordSnapshot(conversationId);
      const currentRevision = `qrev-${currentQueue.revisionSeq}`;
      if (input.expectedRevision !== currentRevision) {
        throw new HttpError(
          409,
          'QUEUE_REVISION_CONFLICT',
          `Queue revision mismatch: expected "${input.expectedRevision}", current is "${currentRevision}".`,
        );
      }
      const idx = currentQueue.messages.findIndex((m) => m.id === messageId);
      if (idx < 0) {
        throw new HttpError(
          404,
          'NOT_FOUND',
          `Queued message "${messageId}" was not found.`,
        );
      }

      const nextMessages = currentQueue.messages.filter(
        (m) => m.id !== messageId,
      );
      const nextState: PersistedCoreState = {
        ...this.state,
        queues: {
          ...this.state.queues,
          [conversationId]: {
            revisionSeq: currentQueue.revisionSeq + 1,
            messages: nextMessages,
          },
        },
      };
      writeJsonAtomic(this.statePath, nextState);
      this.state = nextState;
      return this.emitQueueChanged(conversationId);
    });
  }

  private async executeConversationTurn(input: {
    readonly source: Conversation;
    readonly turnKey: string;
    readonly currentUserMessageId: string;
    readonly text: string;
    readonly legacyAttachments: readonly Attachment[];
    readonly resolvedAttachments: readonly ResolvedAttachment[];
    readonly folders: readonly FolderRef[];
    readonly expectedSegmentId: string;
    readonly controller: AbortController;
    readonly signal: AbortSignal;
    readonly streamTracker: {
      readonly assistantId: string;
      emittedDelta: boolean;
    };
    readonly runtimeExtras?: SendConversationRuntimeExtras;
    readonly preOpenedLiveStream?: {
      readonly host: TinyBunnyRuntimeHost;
      readonly targetSessionId: string;
      readonly requestedTurnId: string;
      readonly stream:
        | AsyncIterable<SessionStreamFrameView>
        | Iterable<SessionStreamFrameView>;
      readonly miniAppBinding?: MiniAppHiddenRuntimeSession;
      readonly inFlightOpId: string;
    };
  }): Promise<boolean> {
    const {
      source,
      turnKey,
      currentUserMessageId,
      text,
      legacyAttachments,
      resolvedAttachments,
      folders,
      expectedSegmentId,
      controller,
      signal,
      streamTracker,
      runtimeExtras,
      preOpenedLiveStream,
    } = input;

    const isStillCurrent = (): boolean =>
      !signal.aborted && this.currentSegmentId(source) === expectedSegmentId;

    if (!isStillCurrent()) {
      if (preOpenedLiveStream) {
        this.activeOwnedLiveTurnIds.delete(preOpenedLiveStream.requestedTurnId);
        if (source.kind === 'bunny') {
          this.activeBunnyUserTurnIds.delete(
            preOpenedLiveStream.requestedTurnId,
          );
        }
        const abortReason = this.abortReasons.get(controller);
        if (
          !this.closed &&
          (abortReason === 'stop-confirmed' || abortReason === 'turn-over')
        ) {
          try {
            this.nativeQueue.clearInFlight(preOpenedLiveStream.inFlightOpId);
          } catch {
            // Best-effort cleanup.
          }
        }
      }
      return false;
    }
    this.setConversationStatus(source, WORKING_STATUS);

    const segmentId = expectedSegmentId;
    const resolvedIds = new Set(resolvedAttachments.map((r) => r.ref.id));
    const unresolvedLegacy = legacyAttachments.filter(
      (a) => !resolvedIds.has(a.id),
    );
    const upstreamAttachments: AttachmentInput[] = resolvedAttachments.map(
      (r) => r.upstream,
    );

    // Live runtime path for BOTH Bunny main conversation AND MiniApp dedicated hidden sessions.
    if (!preOpenedLiveStream && this.runtimeMode !== 'offline') {
      await this.cliAccount.ensureRestoredAuthState();
    }
    const shouldUseLiveRuntime =
      Boolean(preOpenedLiveStream) ||
      !this.allowOfflineConversationExecutor ||
      (this.runtimeMode !== 'offline' && this.hasAnyRunnableLiveModelSource());

    if (shouldUseLiveRuntime) {
      let host: TinyBunnyRuntimeHost | undefined = preOpenedLiveStream?.host;
      let targetSessionId: string | undefined =
        preOpenedLiveStream?.targetSessionId;
      let miniAppBinding: MiniAppHiddenRuntimeSession | undefined =
        preOpenedLiveStream?.miniAppBinding;
      let requestedTurnId: string;
      let streamSource:
        | AsyncIterable<SessionStreamFrameView>
        | Iterable<SessionStreamFrameView>;
      const inFlightOpId = preOpenedLiveStream?.inFlightOpId;

      if (preOpenedLiveStream) {
        requestedTurnId = preOpenedLiveStream.requestedTurnId;
        streamSource = preOpenedLiveStream.stream;
      } else {
        if (!this.hasAnyRunnableLiveModelSource()) {
          throw new Error(
            '当前未配置可用的模型或凭据，请先在设置中配置模型后再重试。',
          );
        }
        host = await this.ensureLiveRuntime();
        if (!host) {
          throw new Error('本地运行时不可用，请核对运行状态后再重试。');
        }
        if (!isStillCurrent()) return false;

        if (source.kind === 'bunny') {
          targetSessionId = this.bunnyMainSessionId;
        } else {
          miniAppBinding = await this.ensureMiniAppHiddenRuntimeSession(
            source.appId,
            segmentId,
            currentUserMessageId,
          );
          targetSessionId = miniAppBinding?.runtimeSessionId;
        }

        if (!isStillCurrent()) return false;
        if (!targetSessionId) {
          throw new Error('目标会话未就绪，请稍后核对后再重试。');
        }

        const rawBasePrompt = formatWishPrompt(
          text,
          folders,
          (id) => this.resolveAuthorizedFolderPath(id),
          unresolvedLegacy,
        );
        const basePromptContent = runtimeExtras?.promptPrefix
          ? rawBasePrompt
            ? `${runtimeExtras.promptPrefix}\n\n${rawBasePrompt}`
            : runtimeExtras.promptPrefix
          : rawBasePrompt;
        const replayPrefix =
          source.kind === 'miniapp' && miniAppBinding?.needsContextReplay
            ? buildSegmentContextReplayPrefix(
                this.ensureMiniAppDetail(source.appId).messages,
                currentUserMessageId,
              )
            : undefined;
        const promptContent = replayPrefix
          ? `${replayPrefix}\n\n${basePromptContent}`
          : basePromptContent;
        requestedTurnId = `${source.kind === 'bunny' ? 'wish' : 'miniapp'}-${randomUUID().slice(0, 8)}`;

        this.activeOwnedLiveTurnIds.add(requestedTurnId);
        if (source.kind === 'bunny') {
          this.activeBunnyUserTurnIds.add(requestedTurnId);
        }

        const opened = await host.cliService.sendMessage({
          id: targetSessionId,
          content: promptContent,
          ...(upstreamAttachments.length > 0
            ? { attachments: upstreamAttachments }
            : {}),
          ...(runtimeExtras?.clientIntent
            ? { clientIntent: runtimeExtras.clientIntent }
            : {}),
          ...(runtimeExtras?.reviewRequest
            ? { reviewRequest: runtimeExtras.reviewRequest }
            : {}),
          turnId: requestedTurnId,
        });
        if (!opened.ok) {
          this.activeOwnedLiveTurnIds.delete(requestedTurnId);
          if (source.kind === 'bunny') {
            this.activeBunnyUserTurnIds.delete(requestedTurnId);
          }
          throw new Error(`${opened.body.key}: ${opened.body.message}`);
        }
        if (source.kind === 'miniapp' && miniAppBinding?.needsContextReplay) {
          this.clearMiniAppContextReplayFlag(
            source.appId,
            miniAppBinding.runtimeSessionId,
          );
        }
        streamSource = opened.source;
      }

      if (!host || !targetSessionId) {
        throw new Error('目标会话未就绪，请稍后核对后再重试。');
      }

      const trackedBunnyTurnIds = new Set<string>(
        source.kind === 'bunny' ? [requestedTurnId] : [],
      );
      const seenRuntimeMessageIds: string[] = [];
      let resolvedRuntimeTurnId = requestedTurnId;
      const liveArchiveCtx = this.activeTurnArchiveContext.get(turnKey);
      if (
        liveArchiveCtx &&
        liveArchiveCtx.userMessage.id === currentUserMessageId
      ) {
        liveArchiveCtx.turnId = resolvedRuntimeTurnId;
      }
      let terminalOutcome:
        | 'final'
        | 'waiting'
        | 'background'
        | 'aborted'
        | 'stream-interrupted'
        | 'empty'
        | 'error' = 'aborted';
      const pendingDirectCardIdsBeforeTurn =
        this.getDirectPendingCardIdsForConversation(source);

      try {
        const outcome = await this.consumeLiveSessionStream({
          host,
          source,
          segmentId,
          targetSessionId,
          requestedTurnId,
          stream: streamSource,
          signal,
          streamTracker,
          trackedBunnyTurnIds,
          seenRuntimeMessageIds,
          pendingDirectCardIdsBeforeTurn,
          currentUserMessageId,
          folders,
          ...(liveArchiveCtx ? { liveArchiveCtx } : {}),
        });
        resolvedRuntimeTurnId = outcome.resolvedRuntimeTurnId;
        terminalOutcome = outcome.terminalOutcome;
        if (inFlightOpId) {
          const abortReason = this.abortReasons.get(controller);
          const shouldClearInFlight =
            !this.closed &&
            (outcome.terminalOutcome === 'final' ||
              outcome.terminalOutcome === 'waiting' ||
              outcome.terminalOutcome === 'background' ||
              outcome.terminalOutcome === 'empty' ||
              outcome.terminalOutcome === 'stream-interrupted' ||
              abortReason === 'stop-confirmed' ||
              abortReason === 'turn-over');
          if (shouldClearInFlight) {
            try {
              this.nativeQueue.clearInFlight(inFlightOpId);
            } catch {
              // Best-effort cleanup after confirmed outcome.
            }
          }
        }
        return outcome.completedNaturally;
      } catch (error) {
        terminalOutcome = 'error';
        if (inFlightOpId) {
          const abortReason = this.abortReasons.get(controller);
          if (
            !this.closed &&
            (!signal.aborted ||
              abortReason === 'stop-confirmed' ||
              abortReason === 'turn-over')
          ) {
            try {
              this.nativeQueue.clearInFlight(inFlightOpId);
            } catch {
              // Best-effort cleanup.
            }
          }
        }
        throw error;
      } finally {
        this.activeOwnedLiveTurnIds.delete(requestedTurnId);
        this.activeOwnedLiveTurnIds.delete(resolvedRuntimeTurnId);
        const activeTracked =
          this.activeRuntimeTurnBySession.get(targetSessionId);
        if (
          activeTracked?.turnId === requestedTurnId ||
          activeTracked?.turnId === resolvedRuntimeTurnId
        ) {
          this.activeRuntimeTurnBySession.delete(targetSessionId);
        }
        if (source.kind === 'bunny' && trackedBunnyTurnIds.size > 0) {
          const committedTerminal =
            terminalOutcome === 'final' ||
            terminalOutcome === 'waiting' ||
            terminalOutcome === 'background';
          if (committedTerminal) {
            const finishedIds = [...trackedBunnyTurnIds, resolvedRuntimeTurnId];
            try {
              this.recordBunnyProjectedRuntimeIds({
                messageIds: seenRuntimeMessageIds,
                turnIds: finishedIds,
                persist: true,
              });
            } catch {
              // Best-effort projection dedupe persistence.
            }
          }
          for (const id of trackedBunnyTurnIds) {
            this.activeBunnyUserTurnIds.delete(id);
          }
          if (!this.closed && this.runtimeHost === host) {
            void this.syncBunnyBackgroundRepliesFromLiveRuntime(host).catch(
              () => undefined,
            );
          }
        }
        if (
          !this.closed &&
          this.runtimeHost === host &&
          this.usesNativeRuntimeQueue()
        ) {
          void this.refreshNativeQueueProjection(
            toPublicConversationId(source),
            host,
            targetSessionId,
          ).catch(() => undefined);
        }
      }
    }

    // Explicit test-only offline simulator (completely stripped from production `dist/core/core-daemon.js`).
    if (
      !(
        typeof __TINY_BUNNY_CORE_VERIFY_BUILD__ === 'undefined' ||
        __TINY_BUNNY_CORE_VERIFY_BUILD__
      ) ||
      !this.allowOfflineConversationExecutor
    ) {
      throw new Error('离线模拟执行器仅限测试模式使用。');
    }
    const assistantId = streamTracker.assistantId;
    const attachmentSummary =
      resolvedAttachments.length > 0
        ? `（含 ${resolvedAttachments.map((a) => `${a.ref.name}[${a.ref.kind}]`).join('、')}）`
        : '';
    const replyChunks =
      source.kind === 'bunny'
        ? [
            `已记下你的愿望：「${text}」${attachmentSummary}。`,
            '当前处于离线托管模式，可在设置中配置模型 API Key 以启用完整 Bunny 执行。',
          ]
        : [
            `已在 ${source.appId} 施工上下文收到：「${text}」${attachmentSummary}。`,
            '当前为离线模式，配置模型 API Key 后将直连细节 Agent 施工。',
          ];

    const emittedParts: string[] = [];
    for (const chunk of replyChunks) {
      await delayWithAbort(this.offlineTurnDelayMs, signal);
      if (!isStillCurrent()) return false;
      emittedParts.push(chunk);
      streamTracker.emittedDelta = true;
      this.events.emit({
        type: 'message.delta',
        source,
        segmentId,
        messageId: assistantId,
        text: chunk,
      });
    }

    // Incorporate any non-destructive steer messages received mid-turn.
    const steers = this.activeTurnSteers.get(turnKey);
    if (steers && steers.length > 0 && isStillCurrent()) {
      const steerNote = `（已采纳插话：${steers.join('；')}）`;
      emittedParts.push(steerNote);
      streamTracker.emittedDelta = true;
      this.events.emit({
        type: 'message.delta',
        source,
        segmentId,
        messageId: assistantId,
        text: steerNote,
      });
    }

    if (!isStillCurrent()) return false;
    const finalText = emittedParts.join('');
    this.appendConversationMessage(source, {
      id: assistantId,
      at: new Date().toISOString(),
      kind: 'assistant',
      phase: 'final',
      text: finalText,
      artifacts: [],
    });
    const offlineTurnCtx = this.activeTurnArchiveContext.get(turnKey);
    if (offlineTurnCtx) {
      offlineTurnCtx.archivedSnapshotTaken = true;
      offlineTurnCtx.terminationArchived = true;
    }
    const offlineMsgIds = new Set<string>(
      offlineTurnCtx?.userMessageIds ?? [currentUserMessageId],
    );
    offlineMsgIds.add(assistantId);
    const offlineSegMessages =
      source.kind === 'bunny'
        ? this.state.bunny.messages
        : (this.state.details[source.appId]?.messages ?? []);
    const offlineMeta = this.buildHistoryMetadata(source, {
      folders,
      projectIdPinned: true,
      ...(offlineTurnCtx?.projectId
        ? { projectId: offlineTurnCtx.projectId }
        : {}),
      ...(offlineTurnCtx?.sessionId
        ? { sessionId: offlineTurnCtx.sessionId }
        : {}),
    });
    const offlineEntries = extractPureHistoryEntries(
      source,
      segmentId,
      offlineSegMessages.filter((m) => offlineMsgIds.has(m.id)),
      offlineMeta,
    );
    this.stagePendingHistoryEntries(offlineEntries);
    this.scheduleHistoryArchiveTask(() =>
      this.archiveHistoryEntriesResilient(offlineEntries),
    );

    const hasPendingCards = this.hasPendingCardsForConversation(source);
    if (hasPendingCards) {
      this.pausedQueueConversations.add(toPublicConversationId(source));
    }
    this.setConversationStatus(
      source,
      hasPendingCards ? WAITING_STATUS : IDLE_STATUS,
    );
    return !hasPendingCards;
  }

  private async clearUpstreamSessionQueue(
    conversationId: ConversationId,
    sessionId: string,
    segmentId: string,
  ): Promise<
    | {
        readonly journal: PendingTurnOverQueueClear;
        readonly clearedItemIds: readonly string[];
      }
    | undefined
  > {
    if (this.runtimeLifecycleBridgeOverride?.clearSessionQueue) {
      await this.runtimeLifecycleBridgeOverride.clearSessionQueue(sessionId);
      return undefined;
    }
    if (!this.runtimeHost) return undefined;
    const host = this.runtimeHost;

    // Upstream `bunny_user_reset` leaves the session queue unpaused & intact (context-reset spec 3.3).
    // Clear ONLY interactive user (`source === 'api'`) queued items on turn-over so non-user
    // items (`background-task`, `communication`, `task`, `cron`, `miniapp`, `thread-goal`, etc.)
    // are NEVER accidentally deleted when flipping a conversation segment.
    // Merge:
    //  (1) currently listed `source === 'api'` items,
    //  (2) host `NativeQueueItemMeta` for this session,
    //  (3) previously projected user items AND sticky `seenUnattributedUserItemIds` (`2152c0cf4627`),
    // AND ALWAYS snapshot every target item (fetching via `getQueueItem` if absent from the initial
    // list snapshot!) BEFORE calling `deleteQueueItem` so NO user item can EVER be deleted without a
    // complete durable rollback record (`0fb57c36176c`)!
    const previouslyProjectedIds = this.nativeQueue
      .getProjectedQueue(conversationId)
      .messages.map((m) => m.id);
    const seenUnattributedIds =
      this.nativeQueue.getSeenUnattributedUserItemIds(conversationId);
    const journalId = `turnOverClear-${randomUUID()}`;
    const journalAt = new Date().toISOString();
    const journaledById = new Map<string, JournaledClearedQueueItem>();
    const confirmedClearedIds = new Set<string>();
    const userIndexByItemId = new Map<string, number>();
    let originalOrderIds: string[] | undefined;
    let nextFallbackIndex = 0;

    const buildCurrentJournal = (): PendingTurnOverQueueClear => ({
      id: journalId,
      conversationId,
      sessionId,
      segmentId,
      ...(originalOrderIds ? { originalOrderIds } : {}),
      deletedItems: [...journaledById.values()],
      at: journalAt,
    });

    const rollbackDeletedSoFar = async (): Promise<void> => {
      if (journaledById.size > 0) {
        await this.restoreJournaledQueueItems(
          host,
          buildCurrentJournal(),
        ).catch(() => undefined);
      }
    };

    let unresolvedNotEditableIds: string[] = [];
    for (let pass = 0; pass < 4; pass += 1) {
      const listed = await host.cliService.listQueueMessages({ id: sessionId });
      const rawItems = Array.isArray(listed.items) ? listed.items : [];
      const rawById = new Map(
        rawItems.map((item) => [item.itemId, item] as const),
      );
      const listedUserItemIds = collectUserApiQueueItemIdsForTurnOver(
        rawItems,
        this.nativeQueue.getAllItemMetaMap(),
      );
      if (pass === 0) {
        originalOrderIds = rawItems.map((i) => i.itemId);
        for (const id of listedUserItemIds) {
          if (!userIndexByItemId.has(id)) {
            userIndexByItemId.set(id, nextFallbackIndex++);
          }
        }
        for (const id of [...previouslyProjectedIds, ...seenUnattributedIds]) {
          if (!userIndexByItemId.has(id)) {
            userIndexByItemId.set(id, nextFallbackIndex++);
          }
        }
      }
      const knownMetaIds = this.nativeQueue
        .listItemMetaForSession(sessionId)
        .map((m) => m.itemId);
      const targetIds = [
        ...new Set([
          ...listedUserItemIds,
          ...knownMetaIds,
          ...previouslyProjectedIds,
          ...seenUnattributedIds,
        ]),
      ].filter((id) => !confirmedClearedIds.has(id));
      if (targetIds.length === 0) break;

      unresolvedNotEditableIds = [];
      for (const itemId of targetIds) {
        let rawItem = rawById.get(itemId);
        // CRITICAL (`0fb57c36176c`): If `itemId` was omitted from `listQueueMessages` (e.g., an
        // unattributed item transiently `claimed`), NEVER blindly call `deleteQueueItem` without
        // first fetching its authoritative snapshot via `getQueueItem`!
        if (rawItem === undefined) {
          try {
            const fetched = await host.cliService.getQueueItem({
              id: sessionId,
              itemId,
            });
            if (fetched?.item) {
              if (fetched.item.status !== 'queued') {
                unresolvedNotEditableIds.push(itemId);
                continue;
              }
              rawItem = fetched.item;
              if (originalOrderIds && !originalOrderIds.includes(itemId)) {
                originalOrderIds.push(itemId);
              }
            } else {
              confirmedClearedIds.add(itemId);
              this.nativeQueue.clearSeenUnattributedUserItemId(
                conversationId,
                itemId,
              );
              continue;
            }
          } catch (getErr) {
            const code = extractUpstreamQueueErrorCode(getErr).toLowerCase();
            if (code === 'not_found' || code === 'queue_item_not_found') {
              confirmedClearedIds.add(itemId);
              this.nativeQueue.clearSeenUnattributedUserItemId(
                conversationId,
                itemId,
              );
              continue;
            }
            await rollbackDeletedSoFar();
            throw getErr;
          }
        }

        // Reconcile any unresolved `pendingEdit` against live `rawItem` BEFORE snapshotting
        // attachments for rollback (`c15541024d06`)! Refuse to delete if edit state is ambiguous.
        const pendingEdit = this.nativeQueue.getPendingEdit(itemId);
        if (pendingEdit) {
          const editOutcome = this.reconcilePendingEditAgainstUpstreamItem(
            pendingEdit,
            rawItem,
          );
          if (editOutcome === 'ambiguous') {
            await rollbackDeletedSoFar();
            throw new Error(
              `QUEUE_CLEANUP_INCOMPLETE: unresolved pending edit on queued item "${itemId}"`,
            );
          }
        }

        const existingMeta = this.nativeQueue.getItemMeta(itemId);
        const journaledItem: JournaledClearedQueueItem = {
          originalItemId: itemId,
          state: 'deleting',
          originalIndex: userIndexByItemId.get(itemId) ?? nextFallbackIndex++,
          content:
            rawItem.content ??
            existingMeta?.promptContent ??
            existingMeta?.text ??
            '',
          ...(existingMeta?.clientIntent
            ? { clientIntent: existingMeta.clientIntent }
            : {}),
          ...(existingMeta?.reviewRequest
            ? { reviewRequest: existingMeta.reviewRequest }
            : rawItem.reviewRequest
              ? { reviewRequest: rawItem.reviewRequest }
              : {}),
          attachments: this.reconstructAttachmentInputsForRollback(
            rawItem,
            existingMeta,
          ),
          ...(existingMeta ? { meta: existingMeta } : {}),
        };

        // Pre-journal BEFORE `deleteQueueItem` so a crash or partial failure on any subsequent
        // item ALWAYS has a complete durable rollback record (`0fb57c36176c`).
        journaledById.set(itemId, journaledItem);
        this.nativeQueue.setPendingTurnOverClear(buildCurrentJournal());

        try {
          await host.cliService.deleteQueueItem({
            id: sessionId,
            itemId,
          });
          journaledById.set(itemId, { ...journaledItem, state: 'deleted' });
          try {
            this.nativeQueue.setPendingTurnOverClear(buildCurrentJournal());
          } catch {
            // Entry already durably journaled prior to deletion.
          }
          confirmedClearedIds.add(itemId);
          this.nativeQueue.clearSeenUnattributedUserItemId(
            conversationId,
            itemId,
          );
        } catch (error) {
          const code = extractUpstreamQueueErrorCode(error).toLowerCase();
          if (code === 'not_found' || code === 'queue_item_not_found') {
            // Item was already gone prior to our deletion — never fabricate a duplicate on rollback.
            if (journaledById.delete(itemId)) {
              try {
                this.nativeQueue.setPendingTurnOverClear(buildCurrentJournal());
              } catch {
                // Best-effort journal prune.
              }
            }
            confirmedClearedIds.add(itemId);
            this.nativeQueue.clearSeenUnattributedUserItemId(
              conversationId,
              itemId,
            );
            continue;
          }
          if (code === 'not_editable' || code === 'queue_item_not_editable') {
            if (journaledById.delete(itemId)) {
              try {
                this.nativeQueue.setPendingTurnOverClear(buildCurrentJournal());
              } catch {
                // Best-effort journal prune.
              }
            }
            unresolvedNotEditableIds.push(itemId);
            continue;
          }
          // Unexpected error (e.g. SQLITE_BUSY after earlier items succeeded):
          // Prune this un-deleted item if it was NOT confirmed deleted and immediately roll back
          // every earlier item deleted so far (`0fb57c36176c`, `57214c01dd6f`)!
          const stillAlive = await host.cliService
            .getQueueItem({ id: sessionId, itemId })
            .then((r) => Boolean(r?.item))
            .catch(() => false);
          if (stillAlive) {
            journaledById.delete(itemId);
            try {
              this.nativeQueue.setPendingTurnOverClear(buildCurrentJournal());
            } catch {
              // Best-effort prune.
            }
          }
          await rollbackDeletedSoFar();
          throw error;
        }
      }

      if (unresolvedNotEditableIds.length === 0) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }

    let remainingUserIds: string[] = [];
    try {
      const verifyListed = await host.cliService.listQueueMessages({
        id: sessionId,
      });
      remainingUserIds = collectUserApiQueueItemIdsForTurnOver(
        Array.isArray(verifyListed.items) ? verifyListed.items : [],
        this.nativeQueue.getAllItemMetaMap(),
      );
    } catch (verifyError) {
      await rollbackDeletedSoFar();
      throw verifyError;
    }

    if (remainingUserIds.length > 0 || unresolvedNotEditableIds.length > 0) {
      await rollbackDeletedSoFar();
      const remaining = [
        ...new Set([...remainingUserIds, ...unresolvedNotEditableIds]),
      ];
      throw new Error(
        `QUEUE_CLEANUP_INCOMPLETE: unable to confirm cancellation of user queued item(s) [${remaining.join(', ')}]`,
      );
    }

    this.nativeQueue.clearSeenUnattributedForConversation(conversationId);
    const finalJournal = buildCurrentJournal();
    if (
      finalJournal.deletedItems.length === 0 &&
      confirmedClearedIds.size === 0
    ) {
      try {
        this.nativeQueue.clearPendingTurnOverClear(journalId);
      } catch {
        // Nothing was deleted.
      }
      return undefined;
    }
    return {
      journal: finalJournal,
      clearedItemIds: [...confirmedClearedIds],
    };
  }

  private async rollbackAppDetailsSync(
    host: TinyBunnyRuntimeHost,
    appId: string,
  ): Promise<void> {
    this.lastAppDetailsSyncFingerprint = undefined;
    try {
      await this.syncAppDetailsWithSettings(host);
    } catch (rollbackError) {
      const message =
        rollbackError instanceof Error
          ? rollbackError.message
          : String(rollbackError);
      console.warn(
        `[tiny-bunny-core] Failed to roll back runtime app details for "${appId}": ${message}`,
      );
    }
  }

  private async runRuntimeCompactionOrReset(input: {
    readonly sessionId: string;
    readonly agentName: string;
    readonly reason?: string;
    readonly customInstructions?: string;
  }): Promise<RequestCompactionResult> {
    const req: RequestCompactionInput = {
      id: input.sessionId,
      name: input.agentName,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.customInstructions
        ? { customInstructions: input.customInstructions }
        : {}),
    };
    if (this.runtimeLifecycleBridgeOverride?.requestCompaction) {
      return this.runtimeLifecycleBridgeOverride.requestCompaction(req);
    }
    if (!this.runtimeHost) {
      throw new Error('RUNTIME_UNAVAILABLE');
    }
    return this.runtimeHost.cliService.requestCompaction(req);
  }

  async compactConversation(
    rawConversationId: string,
    input: CompactionInput = {},
  ): Promise<CompactionResult> {
    const { source, turnKey } =
      this.resolvePublicConversation(rawConversationId);
    return this.withConversationLock(turnKey, async () => {
      if (this.isConversationBusy(turnKey)) {
        return { status: 'failed', code: 'busy' };
      }

      const hasBridge = Boolean(
        this.runtimeLifecycleBridgeOverride?.requestCompaction,
      );
      const runtimeSession =
        this.getActiveRuntimeSessionForConversation(source);

      if (hasBridge || this.runtimeHost) {
        const targetSessionId =
          runtimeSession?.sessionId ??
          (source.kind === 'bunny'
            ? (this.bunnyMainSessionId ?? (hasBridge ? 'bunny' : undefined))
            : hasBridge
              ? `miniapp-${source.appId}-runtime`
              : undefined);
        const targetAgentName =
          runtimeSession?.agentName ??
          (source.kind === 'bunny'
            ? this.bunnyAgentName || 'bunny'
            : normalizeAppDetailAgentName(source.appId));

        if (!targetSessionId) {
          return { status: 'not-needed' };
        }

        try {
          const res = await this.runRuntimeCompactionOrReset({
            sessionId: targetSessionId,
            agentName: targetAgentName,
            ...(input.customInstructions
              ? { customInstructions: input.customInstructions }
              : {}),
          });
          if (!res.success) {
            if (res.code === 'NOTHING_TO_COMPACT') {
              return { status: 'not-needed' };
            }
            if (res.code === 'local_session_busy' || res.code === 'BUSY') {
              return { status: 'failed', code: 'busy' };
            }
            return { status: 'failed', code: 'compaction-failed' };
          }
          return {
            status: 'compacted',
            ...(res.tokensBefore !== undefined
              ? { beforeTokens: res.tokensBefore }
              : {}),
            ...(res.tokensAfter !== undefined
              ? { afterTokens: res.tokensAfter }
              : {}),
          };
        } catch (error) {
          const code = extractErrorCode(error);
          if (code === 'NOTHING_TO_COMPACT') {
            return { status: 'not-needed' };
          }
          if (code === 'local_session_busy' || code === 'BUSY') {
            return { status: 'failed', code: 'busy' };
          }
          if (
            error instanceof Error &&
            error.message === 'RUNTIME_UNAVAILABLE'
          ) {
            return { status: 'failed', code: 'runtime-unavailable' };
          }
          return { status: 'failed', code: 'compaction-failed' };
        }
      }

      // Never fabricate synthetic compaction savings when no live runtime host is attached.
      const messages =
        source.kind === 'bunny'
          ? this.state.bunny.messages
          : this.ensureMiniAppDetail(source.appId).messages;
      if (messages.length === 0) {
        return { status: 'not-needed' };
      }
      return { status: 'failed', code: 'runtime-unavailable' };
    });
  }

  private pruneExpiredTurnOverConfirmations(nowMs: number): void {
    for (const [id, entry] of this.pendingTurnOverConfirmations.entries()) {
      if (entry.used || nowMs > entry.expiresAtMs) {
        this.pendingTurnOverConfirmations.delete(id);
      }
    }
  }

  prepareTurnOver(rawConversationId: string): TurnOverConfirmation {
    const { conversationId, source } =
      this.resolvePublicConversation(rawConversationId);
    const nowMs = Date.now();
    this.pruneExpiredTurnOverConfirmations(nowMs);

    const segmentId = this.currentSegmentId(source);
    const confirmationId = `to-${randomBytes(16).toString('hex')}`;
    const expiresAtMs = nowMs + this.turnOverConfirmationTtlMs;

    this.pendingTurnOverConfirmations.set(confirmationId, {
      confirmationId,
      conversationId,
      segmentId,
      expiresAtMs,
      used: false,
    });

    return {
      conversationId,
      segmentId,
      confirmationId,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  async confirmTurnOver(
    rawConversationId: string,
    input: ConfirmTurnOverInput,
  ): Promise<TurnOverResult> {
    const { conversationId, source, turnKey } =
      this.resolvePublicConversation(rawConversationId);

    return this.withConversationLock(turnKey, async () => {
      const preservedSegmentId = this.currentSegmentId(source);
      const nowMs = Date.now();
      const receipt = this.pendingTurnOverConfirmations.get(
        input.confirmationId,
      );

      if (
        !receipt ||
        receipt.used ||
        receipt.conversationId !== conversationId
      ) {
        return {
          status: 'failed',
          code: 'confirmation-expired',
          preservedSegmentId,
        };
      }
      if (nowMs > receipt.expiresAtMs) {
        this.pendingTurnOverConfirmations.delete(input.confirmationId);
        return {
          status: 'failed',
          code: 'confirmation-expired',
          preservedSegmentId,
        };
      }
      if (receipt.segmentId !== preservedSegmentId) {
        this.pendingTurnOverConfirmations.delete(input.confirmationId);
        return {
          status: 'failed',
          code: 'stale-segment',
          preservedSegmentId,
        };
      }
      if (this.isConversationBusy(turnKey)) {
        return {
          status: 'failed',
          code: 'busy',
          preservedSegmentId,
        };
      }

      // Single-use confirmation receipt consumed here.
      receipt.used = true;
      this.pendingTurnOverConfirmations.delete(input.confirmationId);

      if (source.kind === 'bunny') {
        const hasBridge = Boolean(
          this.runtimeLifecycleBridgeOverride?.requestCompaction,
        );
        if (this.runtimeMode === 'live' && !this.runtimeHost && !hasBridge) {
          return {
            status: 'failed',
            code: 'runtime-unavailable',
            preservedSegmentId,
          };
        }

        this.bunnyTurnOverInProgress = true;
        const releaseTurnOverGate = this.registerTurnOverGate(turnKey);
        try {
          // Serialize with any in-flight background reply sync so no reply projects mid-archive.
          await this.bunnyReplySyncChain.catch(() => undefined);
          await this.flushAndBaselineBunnyRuntimeMessagesBeforeTurnOver(
            this.runtimeHost,
          );

          let queueClearHandle:
            | {
                readonly journal: PendingTurnOverQueueClear;
                readonly clearedItemIds: readonly string[];
              }
            | undefined;
          const rollbackClearedQueue = async (): Promise<void> => {
            if (queueClearHandle && this.runtimeHost) {
              await this.restoreJournaledQueueItems(
                this.runtimeHost,
                queueClearHandle.journal,
              ).catch(() => undefined);
              queueClearHandle = undefined;
            }
          };

          if (this.runtimeHost || hasBridge) {
            const targetSessionId =
              this.bunnyMainSessionId ?? (hasBridge ? 'bunny' : undefined);
            const targetAgentName = this.bunnyAgentName || 'bunny';
            if (!targetSessionId) {
              return {
                status: 'failed',
                code: 'runtime-unavailable',
                preservedSegmentId,
              };
            }

            if (this.usesNativeRuntimeQueue() && this.runtimeHost) {
              // In live native-queue mode, clear user queue BEFORE `bunny_user_reset` because
              // upstream `bunny_user_reset` unpauses the session queue (which would otherwise
              // immediately dispatch paused old-segment items). Durable journaling + rollback
              // guarantees full FIFO restoration if cleanup OR reset/archive/persist fails (`0fb57c36176c`).
              try {
                queueClearHandle = await this.clearUpstreamSessionQueue(
                  BUNNY_CONVERSATION_ID,
                  targetSessionId,
                  preservedSegmentId,
                );
              } catch (queueClearError) {
                const message =
                  queueClearError instanceof Error
                    ? queueClearError.message
                    : String(queueClearError);
                console.warn(
                  `[tiny-bunny-core] Failed to clear upstream Bunny queue before segment switch: ${message}`,
                );
                return {
                  status: 'failed',
                  code: 'reset-failed',
                  preservedSegmentId,
                };
              }
            }

            try {
              const resetRes = await this.runRuntimeCompactionOrReset({
                sessionId: targetSessionId,
                agentName: targetAgentName,
                reason: BUNNY_CONTEXT_RESET_REASON,
              });
              if (!resetRes.success && resetRes.code !== 'NOTHING_TO_COMPACT') {
                await rollbackClearedQueue();
                return {
                  status: 'failed',
                  code: 'reset-failed',
                  preservedSegmentId,
                };
              }
            } catch (error) {
              const code = extractErrorCode(error);
              if (code !== 'NOTHING_TO_COMPACT') {
                await rollbackClearedQueue();
                return {
                  status: 'failed',
                  code: 'reset-failed',
                  preservedSegmentId,
                };
              }
            }

            if (!(this.usesNativeRuntimeQueue() && this.runtimeHost)) {
              // Offline lifecycle bridge override (no live native queue): only invoke bridge
              // `clearSessionQueue` AFTER `bunny_user_reset` succeeds.
              try {
                await this.clearUpstreamSessionQueue(
                  BUNNY_CONVERSATION_ID,
                  targetSessionId,
                  preservedSegmentId,
                );
              } catch (queueClearError) {
                const message =
                  queueClearError instanceof Error
                    ? queueClearError.message
                    : String(queueClearError);
                console.warn(
                  `[tiny-bunny-core] Failed to clear upstream Bunny queue before segment switch: ${message}`,
                );
                return {
                  status: 'failed',
                  code: 'reset-failed',
                  preservedSegmentId,
                };
              }
            }
          }

          // Flush any visible background report that arrived before archive and baseline runtime IDs
          // BEFORE snapshotting `this.state.bunny.messages` into Pure History and switching segments.
          let nextSegmentId = '';
          let hadQueued = false;
          try {
            await this.flushAndBaselineBunnyRuntimeMessagesBeforeTurnOver(
              this.runtimeHost,
            );
            const messagesToArchive = [...this.state.bunny.messages];
            await this.archiveSegmentStrictlyForTurnOver(
              { kind: 'bunny' },
              preservedSegmentId,
              messagesToArchive,
            );

            const nextSeq = this.state.bunnySegmentSeq + 1;
            nextSegmentId = `bunny-seg-${nextSeq}`;
            hadQueued =
              (this.state.queues[BUNNY_CONVERSATION_ID]?.messages.length ?? 0) >
              0;
            const nextQueues = { ...this.state.queues };
            const prevQueue = nextQueues[BUNNY_CONVERSATION_ID];
            if (hadQueued && prevQueue) {
              nextQueues[BUNNY_CONVERSATION_ID] = {
                revisionSeq: prevQueue.revisionSeq + 1,
                messages: [],
              };
            }
            const closedMsgIds = new Set(messagesToArchive.map((m) => m.id));
            const nextUnadmitted = [
              ...this.unadmittedStartupSteerMessageIds,
            ].filter((id) => !closedMsgIds.has(id));
            const nextKnownRoots =
              this.bunnyMainSessionId &&
              !this.state.knownBunnyRootSessionIds.includes(
                this.bunnyMainSessionId,
              )
                ? [
                    ...this.state.knownBunnyRootSessionIds,
                    this.bunnyMainSessionId,
                  ].slice(-MAX_KNOWN_BUNNY_ROOT_IDS)
                : this.state.knownBunnyRootSessionIds;
            const activeWakeDuringConfirmTurnOver = Boolean(
              this.bunnyMainSessionId &&
                this.activeRuntimeTurnBySession.has(this.bunnyMainSessionId),
            );
            const nextConfirmBunnyStatus: AgentStatus =
              activeWakeDuringConfirmTurnOver
                ? this.hasPendingCardsForConversation({ kind: 'bunny' })
                  ? { ...WAITING_STATUS }
                  : { ...WORKING_STATUS }
                : { ...IDLE_STATUS };
            const nextState: PersistedCoreState = {
              ...this.state,
              bunnySegmentSeq: nextSeq,
              bunnySegmentProjectId: undefined,
              pendingHistoryEntries: [
                ...this.pendingHistoryRetryEntries.values(),
              ],
              unadmittedStartupSteerMessageIds: nextUnadmitted,
              queues: nextQueues,
              knownBunnyRootSessionIds: nextKnownRoots,
              bunny: {
                conversationId: BUNNY_CONVERSATION_ID,
                source: { kind: 'bunny' },
                segmentId: nextSegmentId,
                status: nextConfirmBunnyStatus,
                messages: [],
              },
            };
            writeJsonAtomic(this.statePath, nextState);
            this.state = nextState;
            this.deferredExternalWakeRestoreByTurnKey.delete(
              BUNNY_CONVERSATION_ID,
            );
            if (this.bunnyMainSessionId) {
              const wake = this.externalWakeTurnStatusBySession.get(
                this.bunnyMainSessionId,
              );
              if (wake && wake.segmentId === preservedSegmentId) {
                if (activeWakeDuringConfirmTurnOver) {
                  this.externalWakeTurnStatusBySession.set(
                    this.bunnyMainSessionId,
                    {
                      turnId: wake.turnId,
                      segmentId: nextSegmentId,
                      priorStatus: { ...IDLE_STATUS },
                    },
                  );
                } else {
                  this.externalWakeTurnStatusBySession.delete(
                    this.bunnyMainSessionId,
                  );
                }
              }
            }
            for (const id of closedMsgIds) {
              this.unadmittedStartupSteerMessageIds.delete(id);
            }
          } catch (commitError) {
            await rollbackClearedQueue();
            throw commitError;
          }

          // Post-commit best-effort cleanup: commit journal & delete retired item metadata strictly
          // AFTER `state.json` is durably persisted.
          if (queueClearHandle) {
            try {
              this.nativeQueue.clearPendingTurnOverClear(
                queueClearHandle.journal.id,
                queueClearHandle.clearedItemIds,
              );
            } catch (clearErr) {
              console.warn(
                `[tiny-bunny-core] Post-commit Bunny turn-over journal cleanup failed: ${clearErr instanceof Error ? clearErr.message : String(clearErr)}`,
              );
            }
          }
          if (
            this.usesNativeRuntimeQueue() &&
            this.runtimeHost &&
            this.bunnyMainSessionId
          ) {
            await this.refreshNativeQueueProjection(
              BUNNY_CONVERSATION_ID,
              this.runtimeHost,
              this.bunnyMainSessionId,
            ).catch(() => undefined);
          } else if (hadQueued) {
            this.emitQueueChanged(BUNNY_CONVERSATION_ID);
          }

          this.events.emit({
            type: 'segment.changed',
            source: { kind: 'bunny' },
            previousSegmentId: preservedSegmentId,
            segmentId: nextSegmentId,
            reason: 'manual',
          });
          this.events.emit({
            type: 'status.changed',
            source: { kind: 'bunny' },
            status: { ...this.state.bunny.status },
          });

          return {
            status: 'turned-over',
            previousSegmentId: preservedSegmentId,
            segmentId: nextSegmentId,
          };
        } finally {
          this.bunnyTurnOverInProgress = false;
          releaseTurnOverGate();
          this.replayDeferredBunnyReplySyncsAfterTurnOver();
        }
      }

      // MiniApp detail confirmed turn-over
      const releaseMiniAppTurnOverGate = this.registerTurnOverGate(turnKey);
      try {
        const appId = source.appId;
        const detail = this.ensureMiniAppDetail(appId);
        const nextSeq = (this.state.miniAppSegmentSeq[appId] ?? 1) + 1;
        const nextSegmentId = `miniapp-${appId}-seg-${nextSeq}`;
        const nextPlugins: PluginSelection[] = detail.plugins.map((plugin) => ({
          ...plugin,
          active: plugin.own ? true : plugin.selected,
        }));

        const createHiddenSession =
          this.runtimeLifecycleBridgeOverride?.createHiddenSession;
        const hasSessionBridge = Boolean(createHiddenSession);
        if (
          this.runtimeMode === 'live' &&
          !this.runtimeHost &&
          !hasSessionBridge
        ) {
          return {
            status: 'failed',
            code: 'runtime-unavailable',
            preservedSegmentId,
          };
        }

        let candidateHiddenSession: MiniAppHiddenRuntimeSession | undefined;
        let candidatePinnedProjectId: string | null | undefined;
        let syncedStagedPlugins = false;
        if (this.runtimeHost) {
          try {
            // Sync staged plugins using candidate override WITHOUT mutating shared `this.state.details`.
            await this.syncAppDetailsWithSettings(this.runtimeHost, {
              candidateAppId: appId,
              candidatePlugins: nextPlugins,
            });
            syncedStagedPlugins = true;
          } catch {
            await this.rollbackAppDetailsSync(this.runtimeHost, appId);
            return {
              status: 'failed',
              code: 'reset-failed',
              preservedSegmentId,
            };
          }
          try {
            const created = await this.createCandidateMiniAppHiddenSession(
              this.runtimeHost,
              appId,
              nextSegmentId,
            );
            candidateHiddenSession = created.binding;
            candidatePinnedProjectId = created.pinnedProjectId;
          } catch {
            if (syncedStagedPlugins) {
              await this.rollbackAppDetailsSync(this.runtimeHost, appId);
            }
            return {
              status: 'failed',
              code: 'reset-failed',
              preservedSegmentId,
            };
          }
        } else if (createHiddenSession) {
          try {
            const agentName = normalizeAppDetailAgentName(appId);
            const { workspaceDir, isDefaultWorkspace } =
              this.resolveEffectiveChatWorkspace();
            const created = await createHiddenSession({
              appId,
              agentName,
              workspaceDir,
            });
            if (!created.sessionId?.trim()) {
              return {
                status: 'failed',
                code: 'reset-failed',
                preservedSegmentId,
              };
            }
            candidateHiddenSession = {
              runtimeSessionId: created.sessionId.trim(),
              segmentId: nextSegmentId,
              agentName,
            };
            candidatePinnedProjectId = isDefaultWorkspace
              ? null
              : this.resolveWorkspaceDirToProjectId(workspaceDir);
          } catch {
            return {
              status: 'failed',
              code: 'reset-failed',
              preservedSegmentId,
            };
          }
        }

        // Phase 1: durably stage candidate next-segment binding in `private-runtime-sessions.json`
        // while keeping the previous segment's active binding intact. If this fails, `state.json`,
        // memory state, pending queue, and events remain completely untouched.
        if (candidateHiddenSession) {
          try {
            this.stageCandidateMiniAppHiddenSession(
              appId,
              candidateHiddenSession,
            );
          } catch {
            if (syncedStagedPlugins && this.runtimeHost) {
              await this.rollbackAppDetailsSync(this.runtimeHost, appId);
            }
            return {
              status: 'failed',
              code: 'reset-failed',
              preservedSegmentId,
            };
          }
        }

        // Phase 2: clear old MiniApp session user queue (before committing state.json), archive segment & persist `state.json`.
        const previousRuntimeSessionId =
          this.miniAppRuntimeSessions.get(appId)?.runtimeSessionId;
        let miniAppQueueClearHandle:
          | {
              readonly journal: PendingTurnOverQueueClear;
              readonly clearedItemIds: readonly string[];
            }
          | undefined;
        if (
          this.usesNativeRuntimeQueue() &&
          this.runtimeHost &&
          previousRuntimeSessionId &&
          previousRuntimeSessionId !== candidateHiddenSession?.runtimeSessionId
        ) {
          try {
            miniAppQueueClearHandle = await this.clearUpstreamSessionQueue(
              conversationId,
              previousRuntimeSessionId,
              preservedSegmentId,
            );
          } catch (queueClearError) {
            const message =
              queueClearError instanceof Error
                ? queueClearError.message
                : String(queueClearError);
            console.warn(
              `[tiny-bunny-core] Failed to clear previous MiniApp queue (${previousRuntimeSessionId}) before turn-over: ${message}`,
            );
            if (candidateHiddenSession) {
              this.unstageCandidateMiniAppHiddenSessionBestEffort(
                appId,
                nextSegmentId,
              );
            }
            if (syncedStagedPlugins && this.runtimeHost) {
              await this.rollbackAppDetailsSync(this.runtimeHost, appId);
            }
            return {
              status: 'failed',
              code: 'reset-failed',
              preservedSegmentId,
            };
          }
        }

        let hadQueued = false;
        try {
          await this.archiveSegmentStrictlyForTurnOver(
            { kind: 'miniapp', appId },
            preservedSegmentId,
            detail.messages,
          );

          hadQueued =
            (getOwn(this.state.queues, conversationId)?.messages.length ?? 0) >
            0;
          const nextQueues = { ...this.state.queues };
          const prevMiniAppQueue = nextQueues[conversationId];
          if (hadQueued && prevMiniAppQueue) {
            nextQueues[conversationId] = {
              revisionSeq: prevMiniAppQueue.revisionSeq + 1,
              messages: [],
            };
          }
          const closedMsgIds = new Set(detail.messages.map((m) => m.id));
          const nextUnadmitted = [
            ...this.unadmittedStartupSteerMessageIds,
          ].filter((id) => !closedMsgIds.has(id));
          const nextMiniAppProjectIds = {
            ...this.state.miniAppSegmentProjectIds,
          };
          if (
            candidateHiddenSession &&
            candidatePinnedProjectId !== undefined
          ) {
            // Pin the pre-created hidden session's exact workspace projectId immediately so folder-grant
            // changes before the first turn never diverge from the bound runtime session!
            nextMiniAppProjectIds[appId] = candidatePinnedProjectId;
          } else {
            delete nextMiniAppProjectIds[appId];
          }
          const nextState: PersistedCoreState = {
            ...this.state,
            queues: nextQueues,
            pendingHistoryEntries: [
              ...this.pendingHistoryRetryEntries.values(),
            ],
            unadmittedStartupSteerMessageIds: nextUnadmitted,
            miniAppSegmentProjectIds: nextMiniAppProjectIds,
            miniAppSegmentSeq: {
              ...this.state.miniAppSegmentSeq,
              [appId]: nextSeq,
            },
            details: {
              ...this.state.details,
              [appId]: {
                ...detail,
                conversationId: toMiniAppConversationId(appId),
                segmentId: nextSegmentId,
                status: { ...IDLE_STATUS },
                plugins: nextPlugins,
                messages: [],
              },
            },
          };

          writeJsonAtomic(this.statePath, nextState);
          // Phase 3: strictly AFTER `state.json` succeeds, switch in-memory state and promote binding.
          this.state = nextState;
          for (const id of closedMsgIds) {
            this.unadmittedStartupSteerMessageIds.delete(id);
          }
          this.promoteMiniAppHiddenSessionAfterStateCommit(
            appId,
            candidateHiddenSession,
            nextSegmentId,
          );
        } catch (commitError) {
          if (miniAppQueueClearHandle && this.runtimeHost) {
            await this.restoreJournaledQueueItems(
              this.runtimeHost,
              miniAppQueueClearHandle.journal,
            ).catch(() => undefined);
          }
          if (candidateHiddenSession) {
            this.unstageCandidateMiniAppHiddenSessionBestEffort(
              appId,
              nextSegmentId,
            );
          }
          if (syncedStagedPlugins && this.runtimeHost) {
            await this.rollbackAppDetailsSync(this.runtimeHost, appId);
          }
          throw commitError;
        }

        // Post-commit best-effort cleanup: NEVER roll back committed state or skip `segment.changed`
        // if secondary `private-queue-meta.json` cleanup fails transiently.
        if (miniAppQueueClearHandle) {
          try {
            this.nativeQueue.clearPendingTurnOverClear(
              miniAppQueueClearHandle.journal.id,
              miniAppQueueClearHandle.clearedItemIds,
            );
          } catch (clearErr) {
            console.warn(
              `[tiny-bunny-core] Post-commit MiniApp turn-over journal cleanup failed: ${clearErr instanceof Error ? clearErr.message : String(clearErr)}`,
            );
          }
        }
        if (
          this.usesNativeRuntimeQueue() &&
          previousRuntimeSessionId &&
          previousRuntimeSessionId !== candidateHiddenSession?.runtimeSessionId
        ) {
          try {
            this.nativeQueue.pruneAllItemMetaForSession(
              previousRuntimeSessionId,
            );
          } catch (pruneError) {
            console.warn(
              `[tiny-bunny-core] Post-commit queue metadata cleanup failed for retired session ${previousRuntimeSessionId}: ${pruneError instanceof Error ? pruneError.message : String(pruneError)}`,
            );
          }
        }

        if (
          this.usesNativeRuntimeQueue() &&
          this.runtimeHost &&
          candidateHiddenSession
        ) {
          await this.refreshNativeQueueProjection(
            conversationId,
            this.runtimeHost,
            candidateHiddenSession.runtimeSessionId,
          ).catch(() => undefined);
        } else if (hadQueued) {
          this.emitQueueChanged(conversationId);
        }
        this.events.emit({
          type: 'segment.changed',
          source: { kind: 'miniapp', appId },
          previousSegmentId: preservedSegmentId,
          segmentId: nextSegmentId,
          reason: 'manual',
        });
        this.events.emit({
          type: 'status.changed',
          source: { kind: 'miniapp', appId },
          status: { ...IDLE_STATUS },
        });

        return {
          status: 'turned-over',
          previousSegmentId: preservedSegmentId,
          segmentId: nextSegmentId,
        };
      } finally {
        releaseMiniAppTurnOverGate();
      }
    });
  }

  async turnOverBunny(
    reason: TurnOverReason = 'manual',
  ): Promise<readonly HistoryEntry[]> {
    return this.withConversationLock('bunny', async () => {
      // Abort and drain any in-flight turn before archiving so Q&A never tears across segments,
      // recording a deterministic interruption conclusion when an active turn was cut short.
      const interruptedTurn = this.activeTurnArchiveContext.get('bunny');
      const liveUpstreamActiveTurn =
        this.runtimeHost && this.bunnyMainSessionId
          ? await this.runtimeHost.cliService
              .getActiveTurn(this.bunnyMainSessionId)
              .catch(() => undefined)
          : undefined;
      const hasActiveTurn = Boolean(
        interruptedTurn ||
          this.activeTurnControllers.has('bunny') ||
          (this.activeObserverControllersByKey.get('bunny')?.size ?? 0) > 0 ||
          (this.bunnyMainSessionId &&
            this.activeRuntimeTurnBySession.has(this.bunnyMainSessionId)) ||
          liveUpstreamActiveTurn?.turnId,
      );
      const { abortedExternalWake } = await this.abortAndAwaitActiveTurn(
        'bunny',
        this.bunnyMainSessionId,
        {
          reason: 'session_leave',
          ...(hasActiveTurn ? { propagateRuntimeAbortError: true } : {}),
        },
      );
      let segmentCommitted = false;
      try {
        if (interruptedTurn) {
          await this.archiveInterruptedTurnSnapshot(interruptedTurn, {
            reason: 'interrupted',
            summary: '因翻篇开始新对话，本轮处理已中断。',
          });
        }

        this.bunnyTurnOverInProgress = true;
        const releaseTurnOverGate = this.registerTurnOverGate('bunny');
        try {
          // Serialize with any in-flight background reply sync so no reply projects mid-archive.
          await this.bunnyReplySyncChain.catch(() => undefined);
          await this.flushAndBaselineBunnyRuntimeMessagesBeforeTurnOver(
            this.runtimeHost,
          );

          const previousSegmentId = this.state.bunny.segmentId;
          let queueClearHandle:
            | {
                readonly journal: PendingTurnOverQueueClear;
                readonly clearedItemIds: readonly string[];
              }
            | undefined;
          const rollbackClearedQueue = async (): Promise<void> => {
            if (queueClearHandle && this.runtimeHost) {
              await this.restoreJournaledQueueItems(
                this.runtimeHost,
                queueClearHandle.journal,
              ).catch(() => undefined);
              queueClearHandle = undefined;
            }
          };

          // Confirm queue cleanup + runtime context reset BEFORE switching segments when live runtime is active.
          const hasBridge = Boolean(
            this.runtimeLifecycleBridgeOverride?.requestCompaction,
          );
          if (
            (this.runtimeHost &&
              this.bunnyMainSessionId &&
              this.bunnyAgentName) ||
            hasBridge
          ) {
            const targetSessionId = this.bunnyMainSessionId ?? 'bunny';
            const targetAgentName = this.bunnyAgentName || 'bunny';

            if (this.usesNativeRuntimeQueue() && this.runtimeHost) {
              try {
                queueClearHandle = await this.clearUpstreamSessionQueue(
                  BUNNY_CONVERSATION_ID,
                  targetSessionId,
                  previousSegmentId,
                );
              } catch (queueClearError) {
                const message =
                  queueClearError instanceof Error
                    ? queueClearError.message
                    : String(queueClearError);
                throw new HttpError(
                  502,
                  'RESET_FAILED',
                  `Failed to clear upstream Bunny queue before turn-over: ${message}`,
                );
              }
            }

            try {
              const resetRes = await this.runRuntimeCompactionOrReset({
                sessionId: targetSessionId,
                agentName: targetAgentName,
                reason: BUNNY_CONTEXT_RESET_REASON,
              });
              if (!resetRes.success && resetRes.code !== 'NOTHING_TO_COMPACT') {
                await rollbackClearedQueue();
                throw new HttpError(
                  502,
                  'RESET_FAILED',
                  resetRes.error ||
                    'Runtime did not confirm Bunny context reset.',
                );
              }
            } catch (error) {
              if (error instanceof HttpError) {
                await rollbackClearedQueue();
                throw error;
              }
              if (extractErrorCode(error) !== 'NOTHING_TO_COMPACT') {
                await rollbackClearedQueue();
                const message =
                  error instanceof Error ? error.message : String(error);
                throw new HttpError(
                  502,
                  'RESET_FAILED',
                  `Runtime failed to confirm Bunny context reset: ${message}`,
                );
              }
            }

            if (!(this.usesNativeRuntimeQueue() && this.runtimeHost)) {
              try {
                await this.clearUpstreamSessionQueue(
                  BUNNY_CONVERSATION_ID,
                  targetSessionId,
                  previousSegmentId,
                );
              } catch (queueClearError) {
                const message =
                  queueClearError instanceof Error
                    ? queueClearError.message
                    : String(queueClearError);
                throw new HttpError(
                  502,
                  'RESET_FAILED',
                  `Failed to clear upstream Bunny queue before turn-over: ${message}`,
                );
              }
            }
          }

          let archived: readonly HistoryEntry[];
          let nextSegmentId = '';
          let hadQueued = false;
          try {
            await this.flushAndBaselineBunnyRuntimeMessagesBeforeTurnOver(
              this.runtimeHost,
            );
            const messagesToArchive = [...this.state.bunny.messages];
            archived = await this.archiveSegmentStrictlyForTurnOver(
              { kind: 'bunny' },
              previousSegmentId,
              messagesToArchive,
            );

            const nextSeq = this.state.bunnySegmentSeq + 1;
            nextSegmentId = `bunny-seg-${nextSeq}`;
            hadQueued =
              (this.state.queues[BUNNY_CONVERSATION_ID]?.messages.length ?? 0) >
              0;
            const nextQueues = { ...this.state.queues };
            const prevBunnyQueue = nextQueues[BUNNY_CONVERSATION_ID];
            if (hadQueued && prevBunnyQueue) {
              nextQueues[BUNNY_CONVERSATION_ID] = {
                revisionSeq: prevBunnyQueue.revisionSeq + 1,
                messages: [],
              };
            }
            const closedMsgIds = new Set(messagesToArchive.map((m) => m.id));
            const nextUnadmitted = [
              ...this.unadmittedStartupSteerMessageIds,
            ].filter((id) => !closedMsgIds.has(id));
            const nextKnownRoots =
              this.bunnyMainSessionId &&
              !this.state.knownBunnyRootSessionIds.includes(
                this.bunnyMainSessionId,
              )
                ? [
                    ...this.state.knownBunnyRootSessionIds,
                    this.bunnyMainSessionId,
                  ].slice(-MAX_KNOWN_BUNNY_ROOT_IDS)
                : this.state.knownBunnyRootSessionIds;
            const activeWakeDuringTurnOver = Boolean(
              this.bunnyMainSessionId &&
                this.activeRuntimeTurnBySession.has(this.bunnyMainSessionId),
            );
            const nextBunnyStatus: AgentStatus = activeWakeDuringTurnOver
              ? this.hasPendingCardsForConversation({ kind: 'bunny' })
                ? { ...WAITING_STATUS }
                : { ...WORKING_STATUS }
              : { ...IDLE_STATUS };
            const nextState: PersistedCoreState = {
              ...this.state,
              bunnySegmentSeq: nextSeq,
              bunnySegmentProjectId: undefined,
              pendingHistoryEntries: [
                ...this.pendingHistoryRetryEntries.values(),
              ],
              unadmittedStartupSteerMessageIds: nextUnadmitted,
              queues: nextQueues,
              knownBunnyRootSessionIds: nextKnownRoots,
              bunny: {
                conversationId: BUNNY_CONVERSATION_ID,
                source: { kind: 'bunny' },
                segmentId: nextSegmentId,
                status: nextBunnyStatus,
                messages: [],
              },
            };

            // Persist durably BEFORE switching in-memory state and emitting segment.changed.
            writeJsonAtomic(this.statePath, nextState);
            this.state = nextState;
            segmentCommitted = true;
            this.deferredExternalWakeRestoreByTurnKey.delete(
              BUNNY_CONVERSATION_ID,
            );
            if (this.bunnyMainSessionId) {
              const wake = this.externalWakeTurnStatusBySession.get(
                this.bunnyMainSessionId,
              );
              if (wake && wake.segmentId === previousSegmentId) {
                if (activeWakeDuringTurnOver) {
                  this.externalWakeTurnStatusBySession.set(
                    this.bunnyMainSessionId,
                    {
                      turnId: wake.turnId,
                      segmentId: nextSegmentId,
                      priorStatus: { ...IDLE_STATUS },
                    },
                  );
                } else {
                  this.externalWakeTurnStatusBySession.delete(
                    this.bunnyMainSessionId,
                  );
                }
              }
            }
            for (const id of closedMsgIds) {
              this.unadmittedStartupSteerMessageIds.delete(id);
            }
          } catch (commitError) {
            await rollbackClearedQueue();
            throw commitError;
          }

          if (queueClearHandle) {
            try {
              this.nativeQueue.clearPendingTurnOverClear(
                queueClearHandle.journal.id,
                queueClearHandle.clearedItemIds,
              );
            } catch (clearErr) {
              console.warn(
                `[tiny-bunny-core] Post-commit Bunny turn-over journal cleanup failed: ${clearErr instanceof Error ? clearErr.message : String(clearErr)}`,
              );
            }
          }
          if (
            this.usesNativeRuntimeQueue() &&
            this.runtimeHost &&
            this.bunnyMainSessionId
          ) {
            await this.refreshNativeQueueProjection(
              BUNNY_CONVERSATION_ID,
              this.runtimeHost,
              this.bunnyMainSessionId,
            ).catch(() => undefined);
          } else if (hadQueued) {
            this.emitQueueChanged(BUNNY_CONVERSATION_ID);
          }

          this.events.emit({
            type: 'segment.changed',
            source: { kind: 'bunny' },
            previousSegmentId,
            segmentId: nextSegmentId,
            reason,
          });
          this.events.emit({
            type: 'status.changed',
            source: { kind: 'bunny' },
            status: { ...this.state.bunny.status },
          });

          return archived;
        } finally {
          this.bunnyTurnOverInProgress = false;
          releaseTurnOverGate();
          this.replayDeferredBunnyReplySyncsAfterTurnOver();
        }
      } finally {
        if (!segmentCommitted && abortedExternalWake) {
          this.restoreStatusAfterExternalWakeExit(
            abortedExternalWake.resolved,
            abortedExternalWake.wake,
          );
        }
      }
    });
  }

  async turnOverMiniApp(
    appId: string,
    input: DetailTurnOver = {},
    reason: TurnOverReason = 'manual',
  ): Promise<readonly HistoryEntry[]> {
    return this.withConversationLock(`miniapp:${appId}`, async () => {
      const existingRuntimeSessionId =
        this.miniAppRuntimeSessions.get(appId)?.runtimeSessionId;
      const interruptedTurn = this.activeTurnArchiveContext.get(
        `miniapp:${appId}`,
      );
      const liveUpstreamActiveTurn =
        this.runtimeHost && existingRuntimeSessionId
          ? await this.runtimeHost.cliService
              .getActiveTurn(existingRuntimeSessionId)
              .catch(() => undefined)
          : undefined;
      const hasActiveTurn = Boolean(
        interruptedTurn ||
          this.activeTurnControllers.has(`miniapp:${appId}`) ||
          (this.activeObserverControllersByKey.get(`miniapp:${appId}`)?.size ??
            0) > 0 ||
          (existingRuntimeSessionId &&
            this.activeRuntimeTurnBySession.has(existingRuntimeSessionId)) ||
          liveUpstreamActiveTurn?.turnId,
      );
      const { abortedExternalWake } = await this.abortAndAwaitActiveTurn(
        `miniapp:${appId}`,
        existingRuntimeSessionId,
        {
          reason: 'session_leave',
          ...(hasActiveTurn ? { propagateRuntimeAbortError: true } : {}),
        },
      );
      let segmentCommitted = false;
      try {
        if (interruptedTurn) {
          await this.archiveInterruptedTurnSnapshot(interruptedTurn, {
            reason: 'interrupted',
            summary: '因翻篇开始新对话，本轮处理已中断。',
          });
        }

        const releaseTurnOverGate = this.registerTurnOverGate(
          `miniapp:${appId}`,
        );
        try {
          const detail = this.ensureMiniAppDetail(appId);
          const previousSegmentId = detail.segmentId;
          const nextSeq = (this.state.miniAppSegmentSeq[appId] ?? 1) + 1;
          const nextSegmentId = `miniapp-${appId}-seg-${nextSeq}`;

          let nextPlugins: PluginSelection[] = detail.plugins.map((p) => ({
            ...p,
          }));
          if (input.pluginIds !== undefined) {
            const requested = new Set(input.pluginIds);
            nextPlugins = nextPlugins.map((plugin) => ({
              ...plugin,
              selected: plugin.own ? true : requested.has(plugin.id),
            }));
            for (const requestedId of requested) {
              if (!nextPlugins.some((plugin) => plugin.id === requestedId)) {
                nextPlugins.push({
                  id: requestedId,
                  name: requestedId,
                  own: false,
                  active: false,
                  selected: true,
                });
              }
            }
          }
          // Staged selections take effect on the new segment.
          nextPlugins = nextPlugins.map((plugin) => ({
            ...plugin,
            active: plugin.own ? true : plugin.selected,
          }));

          const conversationId = toMiniAppConversationId(appId);
          let candidateHiddenSession: MiniAppHiddenRuntimeSession | undefined;
          let candidatePinnedProjectId: string | null | undefined;
          let syncedStagedPlugins = false;
          if (this.runtimeHost) {
            try {
              await this.syncAppDetailsWithSettings(this.runtimeHost, {
                candidateAppId: appId,
                candidatePlugins: nextPlugins,
              });
              syncedStagedPlugins = true;
            } catch (syncError) {
              await this.rollbackAppDetailsSync(this.runtimeHost, appId);
              const message =
                syncError instanceof Error
                  ? syncError.message
                  : String(syncError);
              throw new HttpError(
                502,
                'PLUGIN_SYNC_FAILED',
                `Failed to sync staged plugins for "${appId}": ${message}`,
              );
            }
            if (this.miniAppRuntimeSessions.has(appId)) {
              try {
                const created = await this.createCandidateMiniAppHiddenSession(
                  this.runtimeHost,
                  appId,
                  nextSegmentId,
                );
                candidateHiddenSession = created.binding;
                candidatePinnedProjectId = created.pinnedProjectId;
              } catch (sessionError) {
                if (syncedStagedPlugins) {
                  await this.rollbackAppDetailsSync(this.runtimeHost, appId);
                }
                throw sessionError;
              }
            }
          }

          // Phase 1: durably stage candidate next-segment binding BEFORE mutating `state.json`.
          if (candidateHiddenSession) {
            try {
              this.stageCandidateMiniAppHiddenSession(
                appId,
                candidateHiddenSession,
              );
            } catch (stageError) {
              if (syncedStagedPlugins && this.runtimeHost) {
                await this.rollbackAppDetailsSync(this.runtimeHost, appId);
              }
              const message =
                stageError instanceof Error
                  ? stageError.message
                  : String(stageError);
              throw new HttpError(
                500,
                'RUNTIME_SESSION_PERSIST_FAILED',
                `Failed to persist next MiniApp runtime session binding for "${appId}": ${message}`,
              );
            }
          }

          // Phase 2: clear old MiniApp session user queue BEFORE committing `state.json`, archive & persist.
          const previousRuntimeSessionId =
            this.miniAppRuntimeSessions.get(appId)?.runtimeSessionId;
          let miniAppQueueClearHandle:
            | {
                readonly journal: PendingTurnOverQueueClear;
                readonly clearedItemIds: readonly string[];
              }
            | undefined;
          if (
            this.usesNativeRuntimeQueue() &&
            this.runtimeHost &&
            previousRuntimeSessionId &&
            previousRuntimeSessionId !==
              candidateHiddenSession?.runtimeSessionId
          ) {
            try {
              miniAppQueueClearHandle = await this.clearUpstreamSessionQueue(
                conversationId,
                previousRuntimeSessionId,
                previousSegmentId,
              );
            } catch (queueClearError) {
              if (candidateHiddenSession) {
                this.unstageCandidateMiniAppHiddenSessionBestEffort(
                  appId,
                  nextSegmentId,
                );
              }
              if (syncedStagedPlugins && this.runtimeHost) {
                await this.rollbackAppDetailsSync(this.runtimeHost, appId);
              }
              const message =
                queueClearError instanceof Error
                  ? queueClearError.message
                  : String(queueClearError);
              throw new HttpError(
                502,
                'RESET_FAILED',
                `Failed to clear previous MiniApp queue before turn-over: ${message}`,
              );
            }
          }

          let archived: readonly HistoryEntry[];
          let hadQueued = false;
          try {
            archived = await this.archiveSegmentStrictlyForTurnOver(
              { kind: 'miniapp', appId },
              previousSegmentId,
              detail.messages,
            );

            hadQueued =
              (getOwn(this.state.queues, conversationId)?.messages.length ??
                0) > 0;
            const nextQueues = { ...this.state.queues };
            const prevMiniAppQueue = nextQueues[conversationId];
            if (hadQueued && prevMiniAppQueue) {
              nextQueues[conversationId] = {
                revisionSeq: prevMiniAppQueue.revisionSeq + 1,
                messages: [],
              };
            }
            const closedMsgIds = new Set(detail.messages.map((m) => m.id));
            const nextUnadmitted = [
              ...this.unadmittedStartupSteerMessageIds,
            ].filter((id) => !closedMsgIds.has(id));
            const nextMiniAppProjectIds = {
              ...this.state.miniAppSegmentProjectIds,
            };
            if (
              candidateHiddenSession &&
              candidatePinnedProjectId !== undefined
            ) {
              nextMiniAppProjectIds[appId] = candidatePinnedProjectId;
            } else {
              delete nextMiniAppProjectIds[appId];
            }
            const nextState: PersistedCoreState = {
              ...this.state,
              queues: nextQueues,
              pendingHistoryEntries: [
                ...this.pendingHistoryRetryEntries.values(),
              ],
              unadmittedStartupSteerMessageIds: nextUnadmitted,
              miniAppSegmentProjectIds: nextMiniAppProjectIds,
              miniAppSegmentSeq: {
                ...this.state.miniAppSegmentSeq,
                [appId]: nextSeq,
              },
              details: {
                ...this.state.details,
                [appId]: {
                  ...detail,
                  conversationId,
                  segmentId: nextSegmentId,
                  status: { ...IDLE_STATUS },
                  plugins: nextPlugins,
                  messages: [],
                },
              },
            };

            writeJsonAtomic(this.statePath, nextState);
            // Phase 3: promote binding after durable `state.json` commit, then emit events.
            this.state = nextState;
            segmentCommitted = true;
            this.deferredExternalWakeRestoreByTurnKey.delete(
              `miniapp:${appId}`,
            );
            for (const id of closedMsgIds) {
              this.unadmittedStartupSteerMessageIds.delete(id);
            }
            this.promoteMiniAppHiddenSessionAfterStateCommit(
              appId,
              candidateHiddenSession,
              nextSegmentId,
            );
          } catch (commitError) {
            if (miniAppQueueClearHandle && this.runtimeHost) {
              await this.restoreJournaledQueueItems(
                this.runtimeHost,
                miniAppQueueClearHandle.journal,
              ).catch(() => undefined);
            }
            if (candidateHiddenSession) {
              this.unstageCandidateMiniAppHiddenSessionBestEffort(
                appId,
                nextSegmentId,
              );
            }
            if (syncedStagedPlugins && this.runtimeHost) {
              await this.rollbackAppDetailsSync(this.runtimeHost, appId);
            }
            throw commitError;
          }

          // Post-commit best-effort cleanup: NEVER roll back committed state or skip `segment.changed`.
          if (miniAppQueueClearHandle) {
            try {
              this.nativeQueue.clearPendingTurnOverClear(
                miniAppQueueClearHandle.journal.id,
                miniAppQueueClearHandle.clearedItemIds,
              );
            } catch (clearErr) {
              console.warn(
                `[tiny-bunny-core] Post-commit MiniApp turn-over journal cleanup failed: ${clearErr instanceof Error ? clearErr.message : String(clearErr)}`,
              );
            }
          }
          if (
            this.usesNativeRuntimeQueue() &&
            previousRuntimeSessionId &&
            previousRuntimeSessionId !==
              candidateHiddenSession?.runtimeSessionId
          ) {
            try {
              this.nativeQueue.pruneAllItemMetaForSession(
                previousRuntimeSessionId,
              );
            } catch (pruneError) {
              console.warn(
                `[tiny-bunny-core] Post-commit queue metadata cleanup failed for retired session ${previousRuntimeSessionId}: ${pruneError instanceof Error ? pruneError.message : String(pruneError)}`,
              );
            }
          }

          if (
            this.usesNativeRuntimeQueue() &&
            this.runtimeHost &&
            candidateHiddenSession
          ) {
            await this.refreshNativeQueueProjection(
              conversationId,
              this.runtimeHost,
              candidateHiddenSession.runtimeSessionId,
            ).catch(() => undefined);
          } else if (hadQueued) {
            this.emitQueueChanged(conversationId);
          }
          this.events.emit({
            type: 'segment.changed',
            source: { kind: 'miniapp', appId },
            previousSegmentId,
            segmentId: nextSegmentId,
            reason,
          });
          this.activeMiniAppArtifacts.delete(appId);
          this.events.emit({
            type: 'status.changed',
            source: { kind: 'miniapp', appId },
            status: { ...IDLE_STATUS },
          });

          return archived;
        } finally {
          releaseTurnOverGate();
        }
      } finally {
        if (!segmentCommitted && abortedExternalWake) {
          this.restoreStatusAfterExternalWakeExit(
            abortedExternalWake.resolved,
            abortedExternalWake.wake,
          );
        }
      }
    });
  }

  async updateMiniAppPlugins(
    appId: string,
    pluginIds: readonly string[],
  ): Promise<void> {
    await this.withConversationLock(`miniapp:${appId}`, async () => {
      const detail = this.ensureMiniAppDetail(appId);
      const selectedSet = new Set(pluginIds);
      const updated: PluginSelection[] = detail.plugins.map((plugin) => ({
        ...plugin,
        selected: plugin.own ? true : selectedSet.has(plugin.id),
      }));
      for (const id of selectedSet) {
        if (!updated.some((plugin) => plugin.id === id)) {
          updated.push({
            id,
            name: id,
            own: false,
            active: false,
            selected: true,
          });
        }
      }
      const nextState: PersistedCoreState = {
        ...this.state,
        details: {
          ...this.state.details,
          [appId]: {
            ...detail,
            plugins: updated,
          },
        },
      };
      writeJsonAtomic(this.statePath, nextState);
      this.state = nextState;
    });
  }

  async openMiniApp(
    appId: string,
    options: {
      readonly signal?: AbortSignal;
      readonly fromPresenter?: boolean;
      readonly artifactId?: string;
    } = {},
  ): Promise<MiniAppOpenResponse> {
    const trimmedId = appId.trim();
    if (!trimmedId) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'MiniApp appId must not be empty.',
      );
    }
    const requestedArtifactId = options.artifactId?.trim();
    if (requestedArtifactId) {
      const openedArtifact = this.openArtifact(requestedArtifactId, 'miniapp');
      if (
        openedArtifact.mode !== 'miniapp' ||
        openedArtifact.appId !== trimmedId
      ) {
        throw new HttpError(
          422,
          'ARTIFACT_APP_MISMATCH',
          `成果 "${requestedArtifactId}" 不支持在小程序 "${trimmedId}" 中打开。`,
        );
      }
    }
    const now = new Date().toISOString();

    if (this.runtimeMode === 'offline') {
      const existing = this.state.board.miniapps.find(
        (item) => item.id === trimmedId,
      );
      const app = this.upsertMiniAppRecord({
        id: trimmedId,
        name: existing?.name ?? trimmedId,
        purpose: existing?.purpose ?? '',
        category: existing?.category ?? 'miniapp',
        state: 'running',
        lastUsedAt: now,
      });
      this.ensureMiniAppDetail(trimmedId);
      const viewToken = randomBytes(32).toString('hex');
      this.events.emit({ type: 'miniapp.changed', app });
      return { viewToken };
    }

    const host = await this.ensureLiveRuntime();
    const miniAppsApi = host?.host.application?.miniApps;
    if (!host || !miniAppsApi) {
      throw new HttpError(
        503,
        'RUNTIME_UNAVAILABLE',
        `MiniApp runtime is unavailable to open "${trimmedId}".`,
      );
    }

    // Refresh local plugins if the requested MiniApp was staged after initial runtime boot.
    const availableBefore = await miniAppsApi.list();
    if (!availableBefore.miniApps.some((item) => item.pluginId === trimmedId)) {
      await host.host.application?.plugins?.refresh().catch(() => undefined);
    }

    let launched: Awaited<ReturnType<typeof miniAppsApi.open>>;
    try {
      launched = await miniAppsApi.open({
        pluginId: trimmedId,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      const code =
        error instanceof Error && 'code' in error
          ? String((error as Error & { code?: unknown }).code)
          : '';
      const message = error instanceof Error ? error.message : String(error);
      if (code === 'NOT_FOUND' || code === 'PLUGIN_NOT_FOUND') {
        throw new HttpError(
          404,
          'NOT_FOUND',
          `MiniApp "${trimmedId}" is not installed.`,
        );
      }
      if (code === 'BUSY') {
        throw new HttpError(
          409,
          'BUSY',
          `MiniApp "${trimmedId}" is currently busy: ${message}`,
        );
      }
      throw new HttpError(
        502,
        'MINIAPP_OPEN_FAILED',
        `Failed to start MiniApp "${trimmedId}": ${message}`,
      );
    }

    const runId = launched.launch.runId;
    const cred =
      getMiniAppLoopbackCredential(trimmedId, runId) ??
      getActiveMiniAppLoopbackCredential(trimmedId);
    if (!cred || cred.processGeneration !== runId) {
      throw new HttpError(
        503,
        'LOOPBACK_AUTH_UNAVAILABLE',
        `Loopback credential is unavailable for MiniApp "${trimmedId}" generation "${runId}".`,
      );
    }

    const localMeta = readLocalMiniAppManifestMetadata(this.dataDir).get(
      trimmedId,
    );
    const existing = this.state.board.miniapps.find(
      (item) => item.id === trimmedId,
    );
    const displayName =
      launched.miniApp.displayName ||
      localMeta?.displayName ||
      existing?.name ||
      trimmedId;

    const surfaceWindow =
      launched.launch.surfaceWindow ?? localMeta?.surfaceWindow;
    const agentAccess = launched.launch.agentAccess ?? localMeta?.agentAccess;
    const agentConcurrency =
      launched.launch.agentConcurrency ?? localMeta?.agentConcurrency;
    if (surfaceWindow) {
      this.miniAppSurfaceWindows.set(trimmedId, { ...surfaceWindow });
    } else {
      this.miniAppSurfaceWindows.delete(trimmedId);
    }
    if (agentAccess && agentAccess.length > 0) {
      this.miniAppAgentAccess.set(trimmedId, [...agentAccess]);
    } else {
      this.miniAppAgentAccess.delete(trimmedId);
    }
    if (agentConcurrency !== undefined) {
      this.miniAppAgentConcurrency.set(trimmedId, agentConcurrency);
    } else {
      this.miniAppAgentConcurrency.delete(trimmedId);
    }
    this.miniAppAgentGateway.syncGrant(trimmedId, {
      ...(agentAccess && agentAccess.length > 0 ? { agentAccess } : {}),
      ...(agentConcurrency !== undefined ? { agentConcurrency } : {}),
    });

    const coords: MiniAppLaunchCoordinates = {
      appId: trimmedId,
      displayName,
      origin: cred.origin,
      port: cred.port,
      surfacePath: launched.launch.surfacePath,
      generation: runId,
      loopbackHeader: {
        name: cred.headerName,
        value: cred.token,
      },
      ...(surfaceWindow ? { surfaceWindow: { ...surfaceWindow } } : {}),
      ...(agentAccess && agentAccess.length > 0
        ? { agentAccess: [...agentAccess] }
        : {}),
      ...(agentConcurrency !== undefined ? { agentConcurrency } : {}),
    };

    const previousGeneration = this.activeMiniAppGenerations.get(trimmedId);
    this.activeMiniAppGenerations.set(trimmedId, runId);
    if (previousGeneration && previousGeneration !== runId) {
      this.miniAppAgentGateway.cancelProcessRuns(trimmedId, previousGeneration);
      if (!options.fromPresenter) {
        this.miniAppPresenter.notifyGenerationChanged({
          appId: trimmedId,
          generation: runId,
        });
      }
    }

    const viewToken = this.miniAppGateway.issueViewToken(coords);
    const app = this.upsertMiniAppRecord({
      id: trimmedId,
      name: displayName,
      purpose:
        launched.miniApp.description ||
        localMeta?.description ||
        existing?.purpose ||
        '',
      category: localMeta?.category || existing?.category || 'miniapp',
      state: 'running',
      lastUsedAt: now,
    });
    this.ensureMiniAppDetail(trimmedId);
    this.events.emit({ type: 'miniapp.changed', app });
    await this.syncAppDetailsWithSettings(host).catch(() => undefined);

    return { viewToken };
  }

  /**
   * Main-process-only one-time redemption of `viewToken` into exact launch coordinates
   * and per-generation loopback credentials. Never reachable from Shell UI Renderer.
   */
  redeemMiniAppLaunch(
    appId: string,
    viewToken: string,
  ): MiniAppLaunchCoordinates {
    if (this.runtimeMode === 'offline') {
      throw new HttpError(
        503,
        'RUNTIME_UNAVAILABLE',
        'MiniApp launch redemption is unavailable in offline mode.',
      );
    }
    return this.miniAppGateway.redeemViewToken(appId, viewToken);
  }

  async stopMiniApp(appId: string): Promise<void> {
    const trimmedId = appId.trim();
    const convId = toMiniAppConversationId(trimmedId);
    // Stop any active MiniApp detail turn via the serialized conversation stop path first
    // so detail status cleanly transitions back to idle/stopped while preserving pending queue.
    if (
      this.activeTurnControllers.has(convId) ||
      getOwn(this.state.details, trimmedId)?.status.state === 'working'
    ) {
      await this.stopCurrent(convId);
    }

    this.miniAppGateway.revokeApp(trimmedId);
    this.miniAppAgentGateway.cancelProcessRuns(trimmedId);
    this.activeMiniAppGenerations.delete(trimmedId);
    this.miniAppSurfaceWindows.delete(trimmedId);
    this.miniAppAgentAccess.delete(trimmedId);
    this.miniAppAgentConcurrency.delete(trimmedId);
    this.activeMiniAppArtifacts.delete(trimmedId);

    let stoppedInRuntime = false;
    if (this.runtimeHost?.host.application?.miniApps) {
      try {
        await this.runtimeHost.host.application.miniApps.stop({
          pluginId: trimmedId,
        });
        stoppedInRuntime = true;
      } catch (error) {
        const code =
          error instanceof Error && 'code' in error
            ? String((error as Error & { code?: unknown }).code)
            : '';
        if (code !== 'NOT_FOUND' && code !== 'MINIAPP_NOT_ACCEPTED') {
          const message =
            error instanceof Error ? error.message : String(error);
          throw new HttpError(
            502,
            'MINIAPP_STOP_FAILED',
            `Failed to stop MiniApp "${trimmedId}": ${message}`,
          );
        }
      }
    }

    const existing = this.state.board.miniapps.find(
      (item) => item.id === trimmedId,
    );
    if (!existing && !stoppedInRuntime) {
      throw new HttpError(
        404,
        'NOT_FOUND',
        `MiniApp "${trimmedId}" was not found.`,
      );
    }
    if (existing) {
      const stopped = this.upsertMiniAppRecord({
        ...existing,
        state: 'stopped',
      });
      this.events.emit({ type: 'miniapp.changed', app: stopped });
    }
    this.miniAppPresenter.notifyClose(trimmedId);
  }

  handleMiniAppBridgeCall(appId: string, call: MiniAppCall): unknown {
    const trimmedId = appId.trim();
    return this.miniAppGateway.handleBridgeCall(trimmedId, call, {
      hasTargetConversation: (id) => {
        if (getOwn(this.state.details, id)) return true;
        if (this.state.board.miniapps.some((app) => app.id === id)) {
          this.ensureMiniAppDetail(id);
          return true;
        }
        return false;
      },
      getSurfaceWindowSpec: (id) =>
        this.miniAppSurfaceWindows.get(id) ??
        readLocalMiniAppManifestMetadata(this.dataDir).get(id)?.surfaceWindow,
      onDraftAppended: ({ appId: targetAppId, text }) => {
        const fullDraft = this.miniAppGateway.getDraft(targetAppId);
        if (fullDraft) {
          this.state.miniAppDrafts[targetAppId] = fullDraft;
        } else {
          delete this.state.miniAppDrafts[targetAppId];
        }
        this.persistState();
        this.events.emit({
          type: 'composer.draft.appended',
          conversationId: targetAppId,
          text,
        });
      },
    });
  }

  private resolveMiniAppAgentManifestMeta(appId: string):
    | {
        readonly agentAccess?: readonly MiniAppAgentAccessScope[];
        readonly agentConcurrency?: number;
      }
    | undefined {
    const cachedAccess = this.miniAppAgentAccess.get(appId);
    const cachedConcurrency = this.miniAppAgentConcurrency.get(appId);
    if (cachedAccess !== undefined || cachedConcurrency !== undefined) {
      return {
        ...(cachedAccess ? { agentAccess: cachedAccess } : {}),
        ...(cachedConcurrency !== undefined
          ? { agentConcurrency: cachedConcurrency }
          : {}),
      };
    }
    const localMeta = readLocalMiniAppManifestMetadata(this.dataDir).get(appId);
    if (!localMeta) return undefined;
    if (localMeta.agentAccess && localMeta.agentAccess.length > 0) {
      this.miniAppAgentAccess.set(appId, [...localMeta.agentAccess]);
    }
    if (localMeta.agentConcurrency !== undefined) {
      this.miniAppAgentConcurrency.set(appId, localMeta.agentConcurrency);
    }
    return {
      ...(localMeta.agentAccess ? { agentAccess: localMeta.agentAccess } : {}),
      ...(localMeta.agentConcurrency !== undefined
        ? { agentConcurrency: localMeta.agentConcurrency }
        : {}),
    };
  }

  private buildMiniAppAgentModels(input: {
    readonly appId: string;
    readonly isPage: boolean;
    readonly inChat?: boolean;
    readonly hostSessionId?: string;
  }): MiniAppAgentModels {
    const settings = this.getSettings();
    const models: MiniAppAgentModelOption[] = [];
    for (const provider of settings.models.providers) {
      for (const modelId of provider.models) {
        models.push({
          providerId: provider.id,
          modelId,
          displayName: `${provider.name} / ${modelId}`,
          variants: ['', 'low', 'medium', 'high'],
          thinking: { efforts: ['low', 'medium', 'high'], default: 'medium' },
        });
      }
    }

    const roles = settings.models.roles;
    const defaultRoleRef = this.resolveEffectiveRunnableModelRef(
      roles.detail.inheritWorker ? roles.worker : roles.detail.model,
    );
    const ensureInCatalog = (ref: {
      providerId: string;
      modelId: string;
    }): MiniAppAgentModelSelection => {
      if (
        !models.some(
          (m) => m.providerId === ref.providerId && m.modelId === ref.modelId,
        )
      ) {
        models.push({
          providerId: ref.providerId,
          modelId: ref.modelId,
          displayName: `${ref.providerId} / ${ref.modelId}`,
          variants: ['', 'low', 'medium', 'high'],
          thinking: { efforts: ['low', 'medium', 'high'], default: 'medium' },
        });
      }
      return { providerId: ref.providerId, modelId: ref.modelId };
    };

    const defaultSelection = ensureInCatalog(defaultRoleRef);
    const hostRoleRef = this.resolveEffectiveRunnableModelRef(
      input.hostSessionId &&
        (input.hostSessionId === 'bunny' ||
          input.hostSessionId === this.bunnyMainSessionId)
        ? roles.bunny
        : defaultRoleRef,
    );
    const hostSelection =
      input.isPage && input.inChat ? ensureInCatalog(hostRoleRef) : undefined;

    return {
      models,
      default: defaultSelection,
      ...(hostSelection ? { host: hostSelection } : {}),
    };
  }

  private buildMiniAppAgentOptions(input: {
    readonly appId: string;
    readonly isPage: boolean;
    readonly inChat?: boolean;
    readonly hostSessionId?: string;
  }): readonly MiniAppAgentAgentOption[] {
    const ownDetailAgent = normalizeAppDetailAgentName(input.appId);
    const appRecord = this.state.board.miniapps.find(
      (a) => a.id === input.appId,
    );
    const localMeta = readLocalMiniAppManifestMetadata(this.dataDir).get(
      input.appId,
    );
    const ownTitle = appRecord?.name || localMeta?.displayName || input.appId;

    const result: MiniAppAgentAgentOption[] = [
      {
        name: ownDetailAgent,
        displayName: `${ownTitle} Detail`,
        primary: true,
      },
      {
        name: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
        displayName: 'Worker Lite',
        primary: false,
      },
      {
        name: TINY_BUNNY_ROLE_AGENT_NAMES.workerFull,
        displayName: 'Worker Full',
        primary: false,
      },
      {
        name: TINY_BUNNY_ROLE_AGENT_NAMES.planner,
        displayName: 'Planner',
        primary: false,
      },
    ];

    const bunnyName = (this.bunnyAgentName || 'bunny').trim();
    if (
      bunnyName &&
      bunnyName.toLowerCase() !== 'main' &&
      !result.some((a) => a.name === bunnyName)
    ) {
      result.push({
        name: bunnyName,
        displayName: 'Bunny',
        primary: false,
      });
    }

    for (const app of this.state.board.miniapps) {
      const detailName = normalizeAppDetailAgentName(app.id);
      if (!result.some((a) => a.name === detailName)) {
        result.push({
          name: detailName,
          displayName: `${app.name} Detail`,
          primary: false,
        });
      }
    }

    return result;
  }

  private resolveHostChatWorkspaceDir(input: {
    readonly appId: string;
    readonly hostSessionId?: string;
    readonly inChat?: boolean;
  }): string | undefined {
    if (!input.inChat) return undefined;
    if (this.defaultWorkspaceDir?.trim()) {
      return this.defaultWorkspaceDir.trim();
    }
    const granted = this.settings.getSettings().files.folders;
    for (const grant of granted) {
      const resolved = this.settings.getFolderPath(grant.folder.id);
      if (resolved?.trim()) return resolved.trim();
    }
    return undefined;
  }

  private lastAssistantTextOf(
    messages: readonly ChatMessage[],
  ): string | undefined {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg.kind === 'assistant') {
        return msg.text;
      }
    }
    return undefined;
  }

  private resolveEffectiveChatWorkspace(): {
    readonly workspaceDir: string;
    readonly isDefaultWorkspace: boolean;
  } {
    if (this.pinnedDefaultWorkspaceDir?.trim()) {
      return {
        workspaceDir: this.pinnedDefaultWorkspaceDir.trim(),
        isDefaultWorkspace: false,
      };
    }
    if (this.defaultWorkspaceDir?.trim()) {
      return {
        workspaceDir: this.defaultWorkspaceDir.trim(),
        isDefaultWorkspace: false,
      };
    }
    const granted = this.settings.getSettings().files.folders;
    for (const grant of granted) {
      const resolved = this.settings.getFolderPath(grant.folder.id);
      if (resolved?.trim()) {
        return { workspaceDir: resolved.trim(), isDefaultWorkspace: false };
      }
    }
    if (this.pinnedManagedWorkspaceDir) {
      return {
        workspaceDir: this.pinnedManagedWorkspaceDir,
        isDefaultWorkspace: true,
      };
    }
    const fallback = path.join(this.dataDir, 'workspace');
    mkdirSync(fallback, { recursive: true });
    return { workspaceDir: fallback, isDefaultWorkspace: true };
  }

  private listVisibleUserSessions(): readonly MiniAppAgentSessionInfo[] {
    const roles = this.settings.getSettings().models.roles;
    const { workspaceDir, isDefaultWorkspace } =
      this.resolveEffectiveChatWorkspace();
    const sessions: MiniAppAgentSessionInfo[] = [];

    const bunnySessionId = this.bunnyMainSessionId || 'bunny';
    const bunnyLastAssistant = this.lastAssistantTextOf(
      this.state.bunny.messages,
    );
    sessions.push({
      sessionId: bunnySessionId,
      title: 'Bunny',
      agent: this.bunnyAgentName || 'bunny',
      status: this.state.bunny.status.state,
      workspaceDir,
      isDefaultWorkspace,
      createdAtMs: this.state.bunnyCreatedAtMs,
      updatedAtMs: this.state.bunnyUpdatedAtMs,
      model: {
        providerId: roles.bunny.providerId,
        modelId: roles.bunny.modelId,
      },
      ...(bunnyLastAssistant !== undefined
        ? { lastAssistantText: bunnyLastAssistant }
        : {}),
    });

    const detailModelRef = roles.detail.inheritWorker
      ? roles.worker
      : roles.detail.model;
    for (const [appId, detail] of Object.entries(this.state.details)) {
      if (this.miniAppAgentGateway.isHiddenSession(detail.sessionId)) continue;
      const app = this.state.board.miniapps.find((a) => a.id === appId);
      const ts = this.state.miniAppSessionTimestamps[appId] ?? {
        createdAtMs: this.state.bunnyCreatedAtMs,
        updatedAtMs: this.state.bunnyUpdatedAtMs,
      };
      const lastAssistant = this.lastAssistantTextOf(detail.messages);
      sessions.push({
        sessionId: detail.sessionId,
        title: app?.name || appId,
        agent: normalizeAppDetailAgentName(appId),
        status: detail.status.state,
        workspaceDir,
        isDefaultWorkspace,
        createdAtMs: ts.createdAtMs,
        updatedAtMs: ts.updatedAtMs,
        model: {
          providerId: detailModelRef.providerId,
          modelId: detailModelRef.modelId,
        },
        ...(lastAssistant !== undefined
          ? { lastAssistantText: lastAssistant }
          : {}),
      });
    }

    return sessions;
  }

  private findVisibleUserSessionById(
    sessionId: string,
  ): MiniAppAgentSessionInfo | undefined {
    const trimmed = sessionId.trim();
    if (!trimmed || this.miniAppAgentGateway.isHiddenSession(trimmed))
      return undefined;
    return this.listVisibleUserSessions().find((s) => s.sessionId === trimmed);
  }

  private resolveCurrentHostSessionInfo(input: {
    readonly appId: string;
    readonly hostSessionId?: string;
    readonly inChat?: boolean;
  }): MiniAppAgentSessionInfo | undefined {
    if (input.inChat !== true) return undefined;
    const all = this.listVisibleUserSessions();
    const trimmedHostSessionId = input.hostSessionId?.trim();
    if (trimmedHostSessionId) {
      const exact = all.find((s) => s.sessionId === trimmedHostSessionId);
      if (exact) return exact;
    }
    const detail = getOwn(this.state.details, input.appId);
    if (detail) {
      const detailMatch = all.find((s) => s.sessionId === detail.sessionId);
      if (detailMatch) return detailMatch;
    }
    return all[0];
  }

  private buildLiveMiniAppAgentExecutor():
    | MiniAppAgentTurnExecutor
    | undefined {
    if (
      !this.runtimeHost ||
      this.runtimeMode === 'offline' ||
      !this.hasAnyRunnableLiveModelSource() ||
      process.env.TINY_BUNNY_OFFLINE_TEST_EXECUTOR === '1' ||
      process.env.TINY_BUNNY_FORCE_OFFLINE_AGENT_EXECUTOR === '1'
    ) {
      return undefined;
    }
    const host = this.runtimeHost;
    return {
      executeTurn: async (input) => {
        if (input.kind === 'answer') {
          throw new MiniAppAgentOutcomeUnknownError(
            'Live runtime continuation turn observation is unavailable for external questionnaire answers.',
          );
        }

        let activeRuntimeSessionId = input.session.runtimeSessionId;
        if (!activeRuntimeSessionId) {
          const created = await host.cliService.createSession({
            name: input.session.agent,
            workspaceDir: input.session.workspaceDir,
            visibility: 'hidden',
          });
          activeRuntimeSessionId = created.sessionId;
        }
        if (!activeRuntimeSessionId) {
          throw new MiniAppAgentOutcomeUnknownError(
            'Runtime did not return a sessionId for MiniApp agent turn.',
          );
        }
        const runtimeSessionId: string = activeRuntimeSessionId;

        const effectiveModel = this.resolveEffectiveRunnableModelRef(
          input.model,
        );
        if (!this.isModelRefDirectlyRunnable(effectiveModel)) {
          return {
            status: 'error',
            error: {
              code: 'NO_RUNNABLE_MODEL',
              message:
                'No runnable model is configured for MiniApp agent execution.',
            },
            runtimeSessionId,
          };
        }
        await host.cliService
          .selectModel({
            providerId: effectiveModel.providerId,
            modelId: effectiveModel.modelId,
            sessionId: runtimeSessionId,
          })
          .catch(() => undefined);

        const opened = await host.cliService.sendMessage({
          id: runtimeSessionId,
          content: input.text ?? '',
          turnId: input.turnId,
        });
        if (!opened.ok) {
          return {
            status: 'error',
            error: {
              code: opened.body.key || 'RUNTIME_ERROR',
              message: opened.body.message || 'Runtime rejected turn',
            },
            runtimeSessionId,
          };
        }

        const ABORT_SENTINEL = Symbol('miniapp-agent-abort');
        let resolveAbort!: () => void;
        let abortPromiseTriggered = false;
        let abortConfirmPromise: Promise<boolean> | undefined;
        const abortPromise = new Promise<typeof ABORT_SENTINEL>((resolve) => {
          resolveAbort = () => resolve(ABORT_SENTINEL);
        });

        const triggerAbort = (): Promise<boolean> => {
          if (!abortConfirmPromise) {
            abortConfirmPromise = Promise.race([
              host.cliService
                .abortSession({ id: runtimeSessionId, reason: 'user_stop' })
                .then(() => true)
                .catch(() => false),
              new Promise<boolean>((resolve) => {
                const timer = setTimeout(() => resolve(false), 3_000);
                timer.unref?.();
              }),
            ]);
          }
          if (!abortPromiseTriggered) {
            abortPromiseTriggered = true;
            resolveAbort();
          }
          return abortConfirmPromise;
        };

        const onAbort = () => {
          void triggerAbort();
        };
        if (input.signal.aborted) {
          onAbort();
        } else {
          input.signal.addEventListener('abort', onAbort, { once: true });
        }

        const source = opened.source;
        const iterator:
          | AsyncIterator<SessionStreamFrameView>
          | Iterator<SessionStreamFrameView> =
          Symbol.asyncIterator in source
            ? source[Symbol.asyncIterator]()
            : source[Symbol.iterator]();
        let streamed = '';
        let finalText = '';
        try {
          for (;;) {
            if (input.signal.aborted) {
              const confirmed = await triggerAbort();
              if (!confirmed) {
                throw new MiniAppAgentOutcomeUnknownError(
                  'Live runtime did not confirm abort of in-flight MiniApp agent turn.',
                );
              }
              return { status: 'aborted', runtimeSessionId };
            }

            const step = await Promise.race([
              Promise.resolve(iterator.next()),
              abortPromise,
            ]);
            if (step === ABORT_SENTINEL || input.signal.aborted) {
              const confirmed = await triggerAbort();
              if (!confirmed) {
                throw new MiniAppAgentOutcomeUnknownError(
                  'Live runtime did not confirm abort of in-flight MiniApp agent turn.',
                );
              }
              return { status: 'aborted', runtimeSessionId };
            }

            if (step.done) break;
            const update = extractStreamFrameUpdate(step.value);
            if (update.error) {
              return {
                status: 'error',
                error: { code: 'RUNTIME_STREAM_ERROR', message: update.error },
                runtimeSessionId,
              };
            }
            if (update.textDelta) {
              streamed += update.textDelta;
              input.emitEvent({
                type: 'text.delta',
                sessionId: input.session.sessionId,
                turnId: input.turnId,
                text: update.textDelta,
              });
            }
            if (update.finalAssistantText) {
              finalText = update.finalAssistantText;
              input.emitEvent({
                type: 'message.committed',
                sessionId: input.session.sessionId,
                turnId: input.turnId,
                text: update.finalAssistantText,
              });
            }
            if (update.done) break;
          }
          if (input.signal.aborted) {
            const confirmed = await triggerAbort();
            if (!confirmed) {
              throw new MiniAppAgentOutcomeUnknownError(
                'Live runtime did not confirm abort of in-flight MiniApp agent turn.',
              );
            }
            return { status: 'aborted', runtimeSessionId };
          }
          const resolvedText = (finalText || streamed).trim();
          if (!finalText && resolvedText) {
            input.emitEvent({
              type: 'message.committed',
              sessionId: input.session.sessionId,
              turnId: input.turnId,
              text: resolvedText,
            });
          }
          return {
            status: 'finished',
            ...(resolvedText ? { text: resolvedText } : {}),
            runtimeSessionId,
          };
        } finally {
          input.signal.removeEventListener('abort', onAbort);
          if (typeof iterator.return === 'function') {
            void Promise.resolve(iterator.return()).catch(() => undefined);
          }
        }
      },
    };
  }

  handleMiniAppAgentModels(
    appId: string,
    query: {
      readonly generation?: string;
      readonly hostSessionId?: string;
      readonly inChat?: boolean;
    },
  ): MiniAppAgentModels {
    return this.miniAppAgentGateway.models({
      appId,
      caller: 'page',
      ...query,
    });
  }

  handleMiniAppAgentAgents(
    appId: string,
    query: {
      readonly generation?: string;
      readonly hostSessionId?: string;
      readonly inChat?: boolean;
    },
  ): MiniAppAgentAgents {
    return this.miniAppAgentGateway.agents({
      appId,
      caller: 'page',
      ...query,
    });
  }

  handleMiniAppAgentCreate(
    appId: string,
    body: MiniAppAgentCreateGatewayRequest,
  ): MiniAppAgentCreateResult {
    return this.miniAppAgentGateway.create({
      appId,
      caller: 'page',
      ...(body.agent !== undefined ? { agent: body.agent } : {}),
      ...(body.generation !== undefined ? { generation: body.generation } : {}),
      ...(body.hostSessionId !== undefined
        ? { hostSessionId: body.hostSessionId }
        : {}),
      ...(body.inChat !== undefined ? { inChat: body.inChat } : {}),
    });
  }

  handleMiniAppAgentOpen(
    appId: string,
    body: MiniAppAgentOpenGatewayRequest,
  ): void {
    this.miniAppAgentGateway.open({
      appId,
      caller: 'page',
      sessionId: body.sessionId,
      ...(body.generation !== undefined ? { generation: body.generation } : {}),
      ...(body.hostSessionId !== undefined
        ? { hostSessionId: body.hostSessionId }
        : {}),
      ...(body.inChat !== undefined ? { inChat: body.inChat } : {}),
    });
  }

  handleMiniAppAgentReply(
    appId: string,
    body: MiniAppAgentReplyGatewayRequest,
  ): void {
    this.miniAppAgentGateway.reply({
      appId,
      caller: 'page',
      sessionId: body.sessionId,
      requestId: body.requestId,
      decision: body.decision,
      ...(body.generation !== undefined ? { generation: body.generation } : {}),
    });
  }

  handleMiniAppAgentCancel(
    appId: string,
    body: MiniAppAgentCancelGatewayRequest,
  ): void {
    this.miniAppAgentGateway.cancel({
      appId,
      caller: 'page',
      ...(body.requestId !== undefined ? { requestId: body.requestId } : {}),
      ...(body.cancelAll !== undefined ? { cancelAll: body.cancelAll } : {}),
      ...(body.generation !== undefined ? { generation: body.generation } : {}),
    });
  }

  handleMiniAppAgentRun(
    appId: string,
    body: MiniAppAgentRunGatewayRequest,
    options: {
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: MiniAppAgentRunEvent) => void;
    } = {},
  ): Promise<MiniAppAgentRunResult> {
    return this.miniAppAgentGateway.run({
      appId,
      caller: 'page',
      text: body.text,
      ...(body.sessionId !== undefined ? { sessionId: body.sessionId } : {}),
      ...(body.model !== undefined ? { model: body.model } : {}),
      ...(body.agent !== undefined ? { agent: body.agent } : {}),
      ...(body.requestId !== undefined ? { requestId: body.requestId } : {}),
      hasEventListener: body.hasEventListener ?? Boolean(options.onEvent),
      ...(body.generation !== undefined ? { generation: body.generation } : {}),
      ...(body.hostSessionId !== undefined
        ? { hostSessionId: body.hostSessionId }
        : {}),
      ...(body.inChat !== undefined ? { inChat: body.inChat } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    });
  }

  handleMiniAppAgentAnswer(
    appId: string,
    body: MiniAppAgentAnswerGatewayRequest,
    options: {
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: MiniAppAgentRunEvent) => void;
    } = {},
  ): Promise<MiniAppAgentRunResult> {
    return this.miniAppAgentGateway.answer({
      appId,
      caller: 'page',
      sessionId: body.sessionId,
      requestId: body.questionId,
      answers: body.answers,
      ...(body.model !== undefined ? { model: body.model } : {}),
      ...(body.requestId !== undefined
        ? { cancelRequestId: body.requestId }
        : {}),
      hasEventListener: body.hasEventListener ?? Boolean(options.onEvent),
      ...(body.generation !== undefined ? { generation: body.generation } : {}),
      ...(body.hostSessionId !== undefined
        ? { hostSessionId: body.hostSessionId }
        : {}),
      ...(body.inChat !== undefined ? { inChat: body.inChat } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    });
  }

  handleMiniAppAgentSession(
    appId: string,
    query: {
      readonly sessionId?: string;
      readonly generation?: string;
      readonly hostSessionId?: string;
      readonly inChat?: boolean;
    },
  ): MiniAppAgentSessionInfo {
    return this.miniAppAgentGateway.session({
      appId,
      caller: 'page',
      ...query,
    });
  }

  handleMiniAppAgentSessions(
    appId: string,
    query: {
      readonly generation?: string;
      readonly hostSessionId?: string;
      readonly inChat?: boolean;
    },
  ): MiniAppAgentSessionsResult {
    return this.miniAppAgentGateway.sessions({
      appId,
      caller: 'page',
      ...query,
    });
  }

  /**
   * Stops ONLY the active turn in the target conversation.
   * Serialized under `withConversationLock` so stop never races with a newly submitted turn.
   * Leaves other conversations, background tasks, and pending queues untouched.
   */
  async stopCurrent(rawConversationId: string): Promise<void> {
    const { source, turnKey } =
      this.resolvePublicConversation(rawConversationId);
    await this.withConversationLock(turnKey, async () => {
      const runtimeSession =
        this.getActiveRuntimeSessionForConversation(source);
      const interruptedTurn = this.activeTurnArchiveContext.get(turnKey);
      const activePromise = this.activeTurnPromisesByKey.get(turnKey);
      const observerPromises = [
        ...(this.activeObserverPromisesByKey.get(turnKey) ?? []),
      ];
      let targetController: AbortController | undefined;
      let stopError: unknown;
      let stopConfirmed = true;
      try {
        const res = await this.abortAndAwaitActiveTurn(
          turnKey,
          runtimeSession?.sessionId,
          {
            propagateRuntimeAbortError: true,
            reason: 'user_stop',
          },
        );
        targetController = res.targetController;
      } catch (err) {
        stopConfirmed = false;
        stopError = err;
        const toAwait = [activePromise, ...observerPromises].filter(
          (p): p is Promise<void> => Boolean(p),
        );
        if (toAwait.length > 0) {
          await Promise.allSettled(toAwait);
        }
      }
      let stagedStopEntries: HistoryEntry[] = [];
      let needsPersist = false;
      if (interruptedTurn) {
        const archiveOptions = stopConfirmed
          ? {
              reason: 'aborted' as const,
              summary: '已按你的要求停止本轮处理。',
              persist: false,
            }
          : {
              reason: 'interrupted' as const,
              summary: '已请求停止，但运行时未确认停止，执行结果未知。',
              persist: false,
            };
        stagedStopEntries = this.prepareAndStageInterruptedTurnEntries(
          interruptedTurn,
          archiveOptions,
        );
        if (stagedStopEntries.length > 0) {
          needsPersist = true;
        }
      }
      if (stopConfirmed) {
        const currentController = this.activeTurnControllers.get(turnKey);
        if (
          (!currentController || currentController === targetController) &&
          !this.isConversationBusy(turnKey)
        ) {
          this.deferredExternalWakeRestoreByTurnKey.delete(turnKey);
          this.setConversationStatus(source, STOPPED_STATUS, {
            persist: false,
          });
          needsPersist = true;
        }
      }
      if (needsPersist) {
        // Atomically persist STOPPED_STATUS + staged termination pendingHistoryEntries in ONE write!
        this.persistState();
      }
      if (stagedStopEntries.length > 0) {
        this.scheduleHistoryArchiveTask(() =>
          this.archiveHistoryEntriesResilient(stagedStopEntries),
        );
      }
      if (!stopConfirmed) {
        throw stopError;
      }
    });
  }

  private async stopTaskInRuntime(task: Task): Promise<void> {
    if (!this.runtimeHost || !task.sessionId) return;
    const canCancelAssignment =
      typeof this.runtimeHost.cliService.cancelBunnyAssignment === 'function';

    let isQueuedAssignment = task.state === 'queued';
    if (
      !isQueuedAssignment &&
      canCancelAssignment &&
      typeof this.runtimeHost.cliService.listBunnyAssignmentStatuses ===
        'function'
    ) {
      const liveStatuses = await this.runtimeHost.cliService
        .listBunnyAssignmentStatuses(
          this.bunnyAgentName || 'bunny',
          BOARD_TASK_FETCH_LIMIT,
        )
        .catch(() => []);
      const matched = liveStatuses.find(
        (entry) => entry.sessionId === task.sessionId,
      );
      if (matched?.pendingStart || matched?.state === 'queued') {
        isQueuedAssignment = true;
      }
    }

    if (isQueuedAssignment && canCancelAssignment) {
      await this.runtimeHost.cliService.cancelBunnyAssignment({
        sessionId: task.sessionId,
        reason: 'Stopped by user',
      });
      return;
    }

    const abortRes = await this.runtimeHost.cliService.abortSession({
      id: task.sessionId,
      reason: 'user_stop',
    });
    if (abortRes && abortRes.success === false) {
      throw new Error(`Runtime did not confirm stopping task "${task.id}".`);
    }
  }

  /**
   * Returns the internal Unified Worker task state including transient `'cancelling'`
   * while `stopTask()` is awaiting runtime termination confirmation.
   */
  getTaskWorkerState(taskId: string): WorkerTaskState | undefined {
    const task = this.state.board.tasks.find((t) => t.id === taskId);
    if (!task) return undefined;
    if (this.cancellingTaskOverlays.has(taskId)) {
      return 'cancelling';
    }
    return task.state;
  }

  /**
   * Stops ONLY the specified background task.
   * Tracks transient `'cancelling'` overlay separately from persisted `this.state.board.tasks`
   * (projecting `'running'` + `'正在停止…'` onto the 6-state `Task` contract for Wave 1 Renderer safety),
   * preserves original `queued` state for `cancelBunnyAssignment`, restores true task projection on
   * stop failure even when resync fails, and immediately refreshes the native occupancy mirror on stop.
   */
  async stopTask(taskId: string): Promise<void> {
    const initialTask = this.state.board.tasks.find((t) => t.id === taskId);
    if (!initialTask) {
      if (this.childToTaskId.has(taskId)) {
        throw new HttpError(
          403,
          'SESSION_READ_ONLY',
          '后台子会话不支持单独停止，请停止其所属主任务。',
        );
      }
      throw new HttpError(404, 'NOT_FOUND', `Task "${taskId}" was not found.`);
    }
    if (initialTask.stateUnknown) {
      throw new HttpError(
        409,
        'TASK_STATE_UNKNOWN',
        `Task "${taskId}" native state is unknown and cannot be stopped safely.`,
      );
    }
    if (this.cancellingTaskOverlays.has(taskId)) {
      throw new HttpError(
        409,
        'TASK_ALREADY_CANCELLING',
        `Task "${taskId}" is already being stopped.`,
      );
    }
    if (
      initialTask.state === 'running' ||
      initialTask.state === 'queued' ||
      initialTask.state === 'waiting' ||
      initialTask.state === 'cancelling'
    ) {
      const stopToken = Symbol('stop-task');
      const overlayEntry: {
        readonly token: symbol;
        readonly at: string;
        promise?: Promise<void>;
      } = {
        token: stopToken,
        at: new Date().toISOString(),
      };
      this.cancellingTaskOverlays.set(taskId, overlayEntry);
      this.events.emit({
        type: 'task.changed',
        task: this.projectTaskForClient(initialTask),
      });

      const clearOverlayIfOwned = () => {
        if (this.cancellingTaskOverlays.get(taskId)?.token === stopToken) {
          this.cancellingTaskOverlays.delete(taskId);
        }
      };

      const stopPromise = (async () => {
        try {
          if (this.runtimeHost && initialTask.sessionId) {
            try {
              await this.stopTaskInRuntime(initialTask);
            } catch (error) {
              await this.syncTasksFromLiveRuntime(this.runtimeHost).catch(
                () => undefined,
              );
              clearOverlayIfOwned();
              // Always re-emit the projected real underlying task record so clients are never
              // stuck on '正在停止…' when resync fails, without clobbering any newer retry overlay.
              const restored = this.state.board.tasks.find(
                (t) => t.id === taskId,
              );
              if (restored) {
                this.events.emit({
                  type: 'task.changed',
                  task: this.projectTaskForClient(restored),
                });
              }
              const message =
                error instanceof Error ? error.message : String(error);
              throw new HttpError(
                502,
                'TASK_STOP_FAILED',
                `Failed to stop task "${taskId}" in runtime: ${message}`,
              );
            }
          }
        } finally {
          clearOverlayIfOwned();
        }

        // Re-locate by task ID after await in case concurrent task sync shifted array indices.
        const currentIdx = this.state.board.tasks.findIndex(
          (t) => t.id === taskId,
        );
        if (currentIdx < 0) {
          this.syncNativeBunnyOccupancyMirror();
          return;
        }
        const currentTask = this.state.board.tasks[currentIdx];
        if (
          currentTask.state !== 'running' &&
          currentTask.state !== 'queued' &&
          currentTask.state !== 'waiting' &&
          currentTask.state !== 'cancelling'
        ) {
          this.syncNativeBunnyOccupancyMirror();
          return;
        }
        const stopped: Task = {
          ...currentTask,
          state: 'stopped',
          label: '已按你的要求停下',
          canStop: false,
          updatedAt: new Date().toISOString(),
        };
        this.state.board.tasks[currentIdx] = stopped;
        this.persistState();
        this.events.emit({ type: 'task.changed', task: stopped });
        this.syncNativeBunnyOccupancyMirror();

        if (this.state.bunny.status.state === 'background') {
          const hasOtherOpenTasks = this.state.board.tasks.some(
            (t) => t.state === 'running' || t.state === 'queued',
          );
          if (!hasOtherOpenTasks) {
            this.refreshStatusAfterCardChange({ kind: 'bunny' });
          }
        }
      })();
      overlayEntry.promise = stopPromise;
      await stopPromise;
    }
  }

  /**
   * Stops all running conversation turns and background tasks captured at invocation time.
   * Never deletes pending conversation queue entries and never clears controllers started later.
   */
  async stopAll(): Promise<void> {
    const capturedTurns = [...this.activeTurnControllers.entries()].map(
      ([key, controller]) => ({
        key,
        controller,
        promise: this.activeTurnPromisesByKey.get(key),
        archiveCtx: this.activeTurnArchiveContext.get(key),
      }),
    );
    const capturedObservers = [
      ...this.activeObserverControllersByKey.entries(),
    ].map(([key, controllers]) => ({
      key,
      controllers: [...controllers],
      promises: [...(this.activeObserverPromisesByKey.get(key) ?? [])],
    }));
    const controllersByKey = new Map<string, Set<AbortController>>();
    const stopOutcomeByKey = new Map<string, Promise<boolean>>();
    const resolveStopOutcomeByKey = new Map<
      string,
      (confirmed: boolean) => void
    >();
    for (const entry of capturedTurns) {
      let set = controllersByKey.get(entry.key);
      if (!set) {
        set = new Set();
        controllersByKey.set(entry.key, set);
      }
      set.add(entry.controller);
      this.abortReasons.set(entry.controller, 'stop-pending');
      entry.controller.abort();
      if (entry.archiveCtx) {
        const ctx = entry.archiveCtx;
        const outcomePromise = new Promise<boolean>((resolve) => {
          resolveStopOutcomeByKey.set(entry.key, resolve);
        });
        stopOutcomeByKey.set(entry.key, outcomePromise);
        // Register per-turn archive task IMMEDIATELY on cancellation so a concurrent turn-over
        // awaits this turn's captured snapshot instead of losing the termination record.
        this.scheduleHistoryArchiveTask(async () => {
          const [confirmed] = await Promise.all([
            outcomePromise,
            entry.promise?.catch(() => undefined),
          ]);
          await this.archiveInterruptedTurnSnapshot(ctx, {
            reason: confirmed ? 'aborted' : 'interrupted',
            summary: confirmed
              ? '已按你的要求停止本轮处理。'
              : '已请求停止，但运行时未确认停止，执行结果未知。',
          });
        });
      }
    }
    for (const entry of capturedObservers) {
      let set = controllersByKey.get(entry.key);
      if (!set) {
        set = new Set();
        controllersByKey.set(entry.key, set);
      }
      for (const ctrl of entry.controllers) {
        set.add(ctrl);
        this.abortReasons.set(ctrl, 'stop-pending');
        ctrl.abort();
      }
    }

    const abortFailures: string[] = [];
    const confirmedSessions: Array<{
      readonly turnKey: string;
      readonly sessionId: string;
      readonly turnId?: string;
    }> = [];
    const unconfirmedKeys = new Set<string>();
    if (this.runtimeHost) {
      if (this.bunnyMainSessionId) {
        const preAbortBunnyTurnId = this.activeRuntimeTurnBySession.get(
          this.bunnyMainSessionId,
        )?.turnId;
        try {
          const res = await this.runtimeHost.cliService.abortSession({
            id: this.bunnyMainSessionId,
            reason: 'user_stop',
          });
          if (res && res.success === false) {
            abortFailures.push('bunny');
            unconfirmedKeys.add(BUNNY_CONVERSATION_ID);
          } else {
            const confirmedTurnId =
              preAbortBunnyTurnId ??
              this.activeRuntimeTurnBySession.get(this.bunnyMainSessionId)
                ?.turnId;
            confirmedSessions.push({
              turnKey: BUNNY_CONVERSATION_ID,
              sessionId: this.bunnyMainSessionId,
              ...(confirmedTurnId ? { turnId: confirmedTurnId } : {}),
            });
          }
        } catch (error) {
          abortFailures.push(
            `bunny (${error instanceof Error ? error.message : String(error)})`,
          );
          unconfirmedKeys.add(BUNNY_CONVERSATION_ID);
        }
      }
      for (const [appId, binding] of [
        ...this.miniAppRuntimeSessions.entries(),
      ]) {
        const preAbortMiniAppTurnId = this.activeRuntimeTurnBySession.get(
          binding.runtimeSessionId,
        )?.turnId;
        try {
          const res = await this.runtimeHost.cliService.abortSession({
            id: binding.runtimeSessionId,
            reason: 'user_stop',
          });
          if (res && res.success === false) {
            abortFailures.push(`miniapp:${appId}`);
            unconfirmedKeys.add(`miniapp:${appId}`);
          } else {
            const confirmedTurnId =
              preAbortMiniAppTurnId ??
              this.activeRuntimeTurnBySession.get(binding.runtimeSessionId)
                ?.turnId;
            confirmedSessions.push({
              turnKey: `miniapp:${appId}`,
              sessionId: binding.runtimeSessionId,
              ...(confirmedTurnId ? { turnId: confirmedTurnId } : {}),
            });
          }
        } catch (error) {
          abortFailures.push(
            `miniapp:${appId} (${error instanceof Error ? error.message : String(error)})`,
          );
          unconfirmedKeys.add(`miniapp:${appId}`);
        }
      }
    } else {
      for (const ctrls of controllersByKey.values()) {
        for (const ctrl of ctrls) {
          this.abortReasons.set(ctrl, 'stop-confirmed');
        }
      }
    }

    for (const confirmed of confirmedSessions) {
      const ctrls = controllersByKey.get(confirmed.turnKey);
      if (ctrls) {
        for (const ctrl of ctrls) {
          this.abortReasons.set(ctrl, 'stop-confirmed');
        }
      }
    }

    for (const [key, resolveOutcome] of resolveStopOutcomeByKey.entries()) {
      resolveOutcome(!unconfirmedKeys.has(key));
    }

    const allPromises = [
      ...capturedTurns
        .map((entry) => entry.promise)
        .filter((p): p is Promise<void> => Boolean(p)),
      ...capturedObservers.flatMap((entry) => entry.promises),
    ];
    await Promise.allSettled(allPromises);

    for (const confirmed of confirmedSessions) {
      if (confirmed.turnId) {
        const currentActive = this.activeRuntimeTurnBySession.get(
          confirmed.sessionId,
        );
        if (currentActive?.turnId === confirmed.turnId) {
          this.activeRuntimeTurnBySession.delete(confirmed.sessionId);
        }
        const currentWake = this.externalWakeTurnStatusBySession.get(
          confirmed.sessionId,
        );
        if (currentWake?.turnId === confirmed.turnId) {
          this.externalWakeTurnStatusBySession.delete(confirmed.sessionId);
        }
      }
      if (this.usesNativeRuntimeQueue()) {
        for (const op of this.nativeQueue.listAllInFlight()) {
          if (
            op.sessionId === confirmed.sessionId &&
            op.phase === 'running' &&
            (!confirmed.turnId || !op.turnId || op.turnId === confirmed.turnId)
          ) {
            try {
              this.nativeQueue.clearInFlight(op.id);
            } catch {
              // Best-effort cleanup after confirmed stop.
            }
          }
        }
      }
    }

    const stagedStoppedEntries: HistoryEntry[] = [];
    for (const entry of capturedTurns) {
      if (this.activeTurnControllers.get(entry.key) === entry.controller) {
        this.activeTurnControllers.delete(entry.key);
        this.activeTurnExecutionKind.delete(entry.key);
      }
      if (entry.archiveCtx) {
        const confirmed = !unconfirmedKeys.has(entry.key);
        const staged = this.prepareAndStageInterruptedTurnEntries(
          entry.archiveCtx,
          {
            reason: confirmed ? 'aborted' : 'interrupted',
            summary: confirmed
              ? '已按你的要求停止本轮处理。'
              : '已请求停止，但运行时未确认停止，执行结果未知。',
            persist: false,
          },
        );
        if (staged.length > 0) {
          stagedStoppedEntries.push(...staged);
        }
      }
    }
    if (stagedStoppedEntries.length > 0) {
      // Durably persist staged termination records BEFORE any subsequent status/task writes,
      // and schedule resilient disk append immediately. Isolate persist errors so stopAll still
      // stops active background tasks cleanly.
      try {
        this.persistState();
      } catch (error) {
        abortFailures.push(
          `history-persist (${error instanceof Error ? error.message : String(error)})`,
        );
      }
      this.scheduleHistoryArchiveTask(() =>
        this.archiveHistoryEntriesResilient(stagedStoppedEntries),
      );
    }

    const activeTaskIds = this.state.board.tasks
      .filter(
        (t) =>
          !t.stateUnknown &&
          (t.state === 'running' ||
            t.state === 'queued' ||
            t.state === 'waiting' ||
            t.state === 'cancelling'),
      )
      .map((t) => t.id);

    const now = new Date().toISOString();
    for (const taskId of activeTaskIds) {
      const inFlightStop = this.cancellingTaskOverlays.get(taskId)?.promise;
      if (inFlightStop) {
        try {
          await inFlightStop;
        } catch (error) {
          abortFailures.push(
            `task:${taskId} (${error instanceof Error ? error.message : String(error)})`,
          );
        }
        continue;
      }
      const taskBefore = this.state.board.tasks.find((t) => t.id === taskId);
      if (
        !taskBefore ||
        (taskBefore.state !== 'running' &&
          taskBefore.state !== 'queued' &&
          taskBefore.state !== 'waiting' &&
          taskBefore.state !== 'cancelling')
      ) {
        continue;
      }
      if (this.runtimeHost && taskBefore.sessionId) {
        try {
          await this.stopTaskInRuntime(taskBefore);
        } catch (error) {
          abortFailures.push(
            `task:${taskId} (${error instanceof Error ? error.message : String(error)})`,
          );
          continue;
        }
      }
      const currentIdx = this.state.board.tasks.findIndex(
        (t) => t.id === taskId,
      );
      if (currentIdx < 0) continue;
      const currentTask = this.state.board.tasks[currentIdx];
      if (
        currentTask.state !== 'running' &&
        currentTask.state !== 'queued' &&
        currentTask.state !== 'waiting' &&
        currentTask.state !== 'cancelling'
      ) {
        continue;
      }
      const stopped: Task = {
        ...currentTask,
        state: 'stopped',
        label: '已按你的要求停下',
        canStop: false,
        updatedAt: now,
      };
      this.state.board.tasks[currentIdx] = stopped;
      this.persistState();
      this.events.emit({ type: 'task.changed', task: stopped });
      this.syncNativeBunnyOccupancyMirror();
    }
    this.syncNativeBunnyOccupancyMirror();

    if (abortFailures.length > 0) {
      throw new HttpError(
        502,
        'STOP_ALL_PARTIAL_FAILURE',
        `Some targets could not be confirmed stopped: ${abortFailures.join(', ')}.`,
      );
    }

    if (!this.isConversationBusy(BUNNY_CONVERSATION_ID)) {
      this.setConversationStatus({ kind: 'bunny' }, STOPPED_STATUS);
    }
    for (const appId of Object.keys(this.state.details)) {
      if (this.isConversationBusy(`miniapp:${appId}`)) continue;
      const detail = this.state.details[appId];
      if (
        detail.status.state === 'working' ||
        detail.status.state === 'waiting'
      ) {
        this.setConversationStatus({ kind: 'miniapp', appId }, STOPPED_STATUS);
      }
    }
  }

  private getActiveReplyBridge(): RuntimeReplyBridge | undefined {
    return this.runtimeReplyBridgeOverride ?? this.runtimeHost?.cliService;
  }

  async replyPermission(
    cardId: string,
    response: PermissionResponse,
  ): Promise<void> {
    const idx = this.state.cards.findIndex(
      (c) => c.id === cardId && c.kind === 'permission',
    );
    if (idx < 0) {
      throw new HttpError(
        404,
        'NOT_FOUND',
        `Permission request "${cardId}" was not found.`,
      );
    }
    const card = this.state.cards[idx];
    if (card.kind !== 'permission') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Card "${cardId}" is not a permission card.`,
      );
    }
    if (card.state !== 'pending') {
      throw new HttpError(
        409,
        'CONFLICT',
        `Permission request "${cardId}" is already ${card.state}.`,
      );
    }

    const runtimeMeta = this.runtimeCardMeta.get(cardId);
    const bridge = this.getActiveReplyBridge();
    if (runtimeMeta) {
      if (!bridge) {
        throw new HttpError(
          503,
          'RUNTIME_UNAVAILABLE',
          `Runtime is unavailable to deliver permission reply for "${cardId}".`,
        );
      }
      const runtimeReply =
        response.reply === 'allow-once'
          ? RuntimePermissionReply.AllowOnce
          : RuntimePermissionReply.Deny;
      let result: ReplyPermissionResult;
      try {
        result = await bridge.replyPermission({
          name: runtimeMeta.agentName,
          requestId: cardId,
          reply: runtimeReply,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new HttpError(
          502,
          'RUNTIME_REPLY_FAILED',
          `Failed to deliver permission reply to runtime: ${message}`,
        );
      }
      if (result.success !== true) {
        throw new HttpError(
          502,
          'RUNTIME_REPLY_FAILED',
          `Runtime did not confirm permission reply for "${cardId}".`,
        );
      }
    }

    // Re-locate card index in case cards array changed while awaiting runtime confirmation.
    const currentIdx = this.state.cards.findIndex(
      (c) => c.id === cardId && c.kind === 'permission',
    );
    if (currentIdx < 0) return;
    const currentCard = this.state.cards[currentIdx];
    if (currentCard.kind !== 'permission') return;

    const resolved: InlineCard = {
      ...currentCard,
      state: 'answered',
      reply: response.reply,
    };
    this.state.cards[currentIdx] = resolved;
    this.runtimeCardMeta.delete(cardId);
    this.persistState();
    this.events.emit({ type: 'card.changed', card: resolved });
    this.refreshStatusAfterCardChange(currentCard.source);
  }

  async answerQuestions(
    cardId: string,
    response: QuestionResponse,
  ): Promise<void> {
    const idx = this.state.cards.findIndex(
      (c) => c.id === cardId && c.kind === 'question',
    );
    if (idx < 0) {
      throw new HttpError(
        404,
        'NOT_FOUND',
        `Question card "${cardId}" was not found.`,
      );
    }
    const card = this.state.cards[idx];
    if (card.kind !== 'question') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Card "${cardId}" is not a question card.`,
      );
    }
    if (card.state !== 'pending') {
      throw new HttpError(
        409,
        'CONFLICT',
        `Question card "${cardId}" is already ${card.state}.`,
      );
    }

    // Verify required questions are answered.
    const answeredById = new Map(
      response.answers.map((a) => [a.questionId, a]),
    );
    for (const q of card.questions) {
      if (!q.required) continue;
      const ans = answeredById.get(q.id);
      if (!ans) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          `Required question "${q.id}" must be answered.`,
        );
      }
      if (ans.kind === 'multiple' && ans.optionIds.length === 0) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          `Required multiple-choice question "${q.id}" must select at least one option.`,
        );
      }
      if (ans.kind === 'text' && !ans.text.trim()) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          `Required text question "${q.id}" must not be empty.`,
        );
      }
    }

    const runtimeMeta = this.runtimeCardMeta.get(cardId);
    const bridge = this.getActiveReplyBridge();
    if (runtimeMeta) {
      if (!bridge) {
        throw new HttpError(
          503,
          'RUNTIME_UNAVAILABLE',
          `Runtime is unavailable to deliver questionnaire reply for "${cardId}".`,
        );
      }
      const runtimeAnswers: QuestionnaireReplyAnswer[] = response.answers.map(
        (ans) => {
          if (ans.kind === 'single') {
            return {
              stepId: ans.questionId,
              selectedOptionIds: [ans.optionId],
              selectedOther: false,
            };
          }
          if (ans.kind === 'multiple') {
            return {
              stepId: ans.questionId,
              selectedOptionIds: [...ans.optionIds],
              selectedOther: false,
            };
          }
          return {
            stepId: ans.questionId,
            selectedOptionIds: [],
            selectedOther: true,
            otherText: ans.text,
          };
        },
      );

      let result: ReplyQuestionnaireResult;
      try {
        result = await bridge.replyQuestionnaire({
          name: runtimeMeta.agentName,
          requestId: cardId,
          schemaVersion: 2,
          answers: runtimeAnswers,
          submittedAt: Date.now(),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new HttpError(
          502,
          'RUNTIME_REPLY_FAILED',
          `Failed to deliver questionnaire reply to runtime: ${message}`,
        );
      }
      if (result.ok !== true) {
        throw new HttpError(
          502,
          'RUNTIME_REPLY_FAILED',
          `Runtime did not confirm questionnaire reply for "${cardId}".`,
        );
      }
    }

    const currentIdx = this.state.cards.findIndex(
      (c) => c.id === cardId && c.kind === 'question',
    );
    if (currentIdx < 0) return;
    const currentCard = this.state.cards[currentIdx];
    if (currentCard.kind !== 'question') return;

    const resolved: InlineCard = {
      ...currentCard,
      state: 'answered',
      answers: response.answers.map((a) =>
        a.kind === 'multiple'
          ? { ...a, optionIds: [...a.optionIds] }
          : { ...a },
      ),
    };
    this.state.cards[currentIdx] = resolved;
    this.runtimeCardMeta.delete(cardId);
    this.persistState();
    this.events.emit({ type: 'card.changed', card: resolved });
    this.refreshStatusAfterCardChange(currentCard.source);
  }

  markNoticeRead(noticeId: string): void {
    const before = this.state.notices.length;
    this.state.notices = this.state.notices.filter((n) => n.id !== noticeId);
    if (this.state.notices.length !== before) {
      this.persistState();
      this.events.emit({ type: 'notice.read', noticeId });
    }
  }

  /**
   * Core-internal helper to publish a card (used by runtime event bridge and offline tests).
   */
  publishCard(card: InlineCard): void {
    const idx = this.state.cards.findIndex((c) => c.id === card.id);
    if (idx >= 0) {
      this.state.cards[idx] = card;
    } else {
      this.state.cards.push(card);
    }
    this.persistState();
    this.events.emit({ type: 'card.changed', card });
    if (card.state === 'pending' && !card.swarmMeta) {
      const target: Conversation =
        card.source.kind === 'miniapp' ? card.source : { kind: 'bunny' };
      this.setConversationStatus(target, WAITING_STATUS);
    }
  }

  /**
   * Core-internal helper to publish a background notice.
   */
  publishNotice(notice: BackgroundNotice): void {
    const idx = this.state.notices.findIndex((n) => n.id === notice.id);
    if (idx >= 0) {
      this.state.notices[idx] = notice;
    } else {
      this.state.notices.unshift(notice);
    }
    this.persistState();
    this.events.emit({ type: 'notice.changed', notice });
  }

  /**
   * Core-internal helper to seed/update a task (used by runtime sync and offline verification tests).
   */
  publishTask(task: Task): void {
    this.upsertTask(task);
  }

  /**
   * Core-internal helper to add an artifact to the Library drawer.
   */
  addLibraryItem(item: LibraryItem): void {
    const idx = this.state.board.library.findIndex((l) => l.id === item.id);
    if (idx >= 0) {
      this.state.board.library[idx] = item;
    } else {
      this.state.board.library.unshift(item);
    }
    this.persistState();
    this.events.emit({ type: 'library.added', item });
  }

  /** Waits for any in-flight turns, native queue observers, background reply syncs, scheduled queue drains, and history archives to settle (useful for deterministic tests and graceful drain). */
  async waitForIdle(): Promise<void> {
    while (
      this.activeTurnPromises.size > 0 ||
      this.pendingDrainPromises.size > 0 ||
      this.activeNativeTurnObservers.size > 0 ||
      this.nativeQueueRefreshChains.size > 0 ||
      this.pendingHistoryArchives.size > 0
    ) {
      await Promise.allSettled([
        ...this.activeTurnPromises,
        ...this.pendingDrainPromises,
        ...this.activeNativeTurnObservers,
        ...this.nativeQueueRefreshChains.values(),
        ...this.pendingHistoryArchives,
      ]);
    }
    await this.bunnyReplySyncChain.catch(() => undefined);
    while (this.pendingHistoryArchives.size > 0) {
      await Promise.allSettled([...this.pendingHistoryArchives]);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    const interruptedOnClose = [...this.activeTurnArchiveContext.values()];
    for (const controller of this.activeTurnControllers.values()) {
      this.abortReasons.set(controller, 'close');
      controller.abort();
    }
    this.activeTurnControllers.clear();
    for (const controllers of this.activeObserverControllersByKey.values()) {
      for (const controller of controllers) {
        this.abortReasons.set(controller, 'close');
        controller.abort();
      }
    }
    this.activeObserverControllersByKey.clear();
    await Promise.allSettled([
      ...this.activeTurnPromises,
      ...this.pendingDrainPromises,
      ...this.activeNativeTurnObservers,
      ...this.nativeQueueRefreshChains.values(),
      this.bunnyReplySyncChain,
    ]);
    this.activeObserverPromisesByKey.clear();
    this.pendingQueueMetaCommits.clear();
    this.turnOverInProgressByKey.clear();
    for (const ctx of interruptedOnClose) {
      await this.archiveInterruptedTurnSnapshot(ctx, {
        reason: 'interrupted',
        summary: '应用关闭时本轮尚未完成，处理已中断。',
      }).catch(() => undefined);
    }

    // Wait for any in-flight runtime init to settle before tearing down the event pump
    // and gateways so a finishing init cannot restart the pump after shutdown.
    if (this.runtimeInitPromise) {
      await Promise.allSettled([this.runtimeInitPromise]);
    }

    this.runtimeEventAbort?.abort();
    if (this.runtimeEventPump) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.runtimeEventPump.catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1_500);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      this.runtimeEventPump = undefined;
    }

    await this.swarm.shutdown().catch(() => undefined);
    await this.workers.close().catch(() => undefined);
    await this.cliAccount.close().catch(() => undefined);
    this.events.closeAll();
    this.queueEvents.closeAll();
    this.miniAppPresenter.closeAll();
    this.miniAppAgentGateway.close();
    if (getMiniAppAgentHostBridge() === this.registeredAgentHostBridge) {
      setMiniAppAgentHostBridge(undefined);
    }
    this.miniAppGateway.clear();
    this.activeMiniAppGenerations.clear();
    this.miniAppSurfaceWindows.clear();
    this.miniAppAgentAccess.clear();
    this.miniAppAgentConcurrency.clear();
    for (const [
      sessionId,
      wake,
    ] of this.externalWakeTurnStatusBySession.entries()) {
      const resolved = this.resolveConversationByRuntimeSessionId(sessionId);
      if (!resolved) continue;
      if (this.currentSegmentId(resolved.source) !== wake.segmentId) continue;
      if (this.getConversationStatus(resolved.source).state !== 'working')
        continue;
      const restoredStatus: AgentStatus =
        wake.priorStatus.state === 'failed' ||
        wake.priorStatus.state === 'stopped'
          ? { ...wake.priorStatus }
          : this.hasPendingCardsForConversation(resolved.source)
            ? { ...WAITING_STATUS }
            : resolved.source.kind === 'bunny' &&
                this.state.board.tasks.some(
                  (t) =>
                    !t.stateUnknown &&
                    (t.state === 'running' ||
                      t.state === 'queued' ||
                      t.state === 'waiting'),
                )
              ? { ...BACKGROUND_STATUS }
              : { ...IDLE_STATUS };
      if (resolved.source.kind === 'bunny') {
        this.state.bunny = { ...this.state.bunny, status: restoredStatus };
      } else {
        const detail = this.state.details[resolved.source.appId];
        if (detail) {
          this.state.details[resolved.source.appId] = {
            ...detail,
            status: restoredStatus,
          };
        }
      }
    }
    this.externalWakeTurnStatusBySession.clear();
    this.deferredExternalWakeRestoreByTurnKey.clear();
    this.miniAppRuntimeSessions.clear();
    this.stagedMiniAppRuntimeSessions.clear();
    this.retiredMiniAppRuntimeSessions.clear();
    this.pendingMiniAppSessionCreates.clear();
    this.verifiedLiveSessionIds.clear();
    this.activeTurnExecutionKind.clear();
    this.activeOwnedLiveTurnIds.clear();
    this.observedRuntimeTurnIds.clear();
    this.activeRuntimeTurnBySession.clear();
    this.nativeQueue.clearMemoryCaches();
    this.pendingStartupSteers.clear();
    this.pausedQueueConversations.clear();
    this.pendingTurnOverConfirmations.clear();
    this.requestDedupe.clear();
    this.pendingBunnyTurnOverDeferredSyncs.length = 0;
    this.lastAppDetailsSyncFingerprint = undefined;
    await Promise.allSettled([...this.pendingHistoryArchives]);
    await this.archiveActiveSegmentsBestEffort().catch(() => undefined);
    await Promise.allSettled([this.history.flush(), this.events.flush()]);
    this.persistState();

    if (this.runtimeHost) {
      await this.runtimeHost.close().catch(() => undefined);
      this.runtimeHost = undefined;
    }
  }
}

function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
