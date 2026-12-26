import { randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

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
  AgentStatus,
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
  InlineCard,
  LibraryItem,
  MiniApp,
  PermissionCard,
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
  TurnOverResult,
  UpdateQueuedMessageInput,
  Wish,
} from '@tiny-bunny/shared-contract';
import {
  getActiveMiniAppLoopbackCredential,
  getMiniAppAgentHostBridge,
  getMiniAppLoopbackCredential,
  setMiniAppAgentHostBridge,
  type MiniAppAgentHostBridge,
} from '@mavis/local-runtime-v2';
import type { SessionStreamFrameView } from '@mavis/local-runtime-v2/cli-service';
import {
  PermissionReply as RuntimePermissionReply,
  type AttachmentInput,
  type QuestionnaireReplyAnswer,
  type ReplyPermissionInput,
  type ReplyPermissionResult,
  type ReplyQuestionnaireInput,
  type ReplyQuestionnaireResult,
  type RequestCompactionInput,
  type RequestCompactionResult,
} from '@mavis/protocol/local';
import type { ServerResponse } from 'node:http';

import {
  TINY_BUNNY_ROLE_AGENT_NAMES,
  ensureCapabilityRoleAgents,
  normalizeAppDetailAgentName,
  type AgentModelSpec,
  type FourTierModelConfig,
  type MiniAppDetailDescriptor,
} from '../agents/index.js';
import { PureHistoryStore } from '../history/pure-history-store.js';
import {
  assertSafeIsolatedDataDir,
  enforceZeroTelemetryEnvironment,
} from '../data-dir.js';
import {
  MiniAppAgentGateway,
  MiniAppAgentOutcomeUnknownError,
  MiniAppGateway,
  TinyBunnyMiniAppPresenter,
  type MiniAppAgentTurnExecutor,
} from '../miniapp/index.js';
import type {
  TinyBunnyCapabilityTiersState,
  TinyBunnyRuntimeConfig,
  TinyBunnyRuntimeHost,
} from '../runtime-host.js';
import { AttachmentRegistry, type ResolvedAttachment } from './attachment-registry.js';
import { ConversationQueueEventHub, CoreEventLog } from './event-log.js';
import { SettingsStore } from './settings-store.js';
import { HttpError } from './validation.js';

export type CoreRuntimeMode = 'auto' | 'offline' | 'live';

export interface RuntimeReplyBridge {
  replyPermission(input: ReplyPermissionInput): Promise<ReplyPermissionResult>;
  replyQuestionnaire(input: ReplyQuestionnaireInput): Promise<ReplyQuestionnaireResult>;
}

/** Optional test/override hook for runtime compaction, reset, queue clearing, and hidden session creation. */
export interface RuntimeLifecycleBridge {
  requestCompaction?(input: RequestCompactionInput): Promise<RequestCompactionResult>;
  clearSessionQueue?(sessionId: string): Promise<void>;
  createHiddenSession?(input: {
    readonly appId: string;
    readonly agentName: string;
    readonly workspaceDir: string;
  }): Promise<{ readonly sessionId: string }>;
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
}

interface RuntimeCardMeta {
  readonly kind: 'permission' | 'question';
  readonly agentName: string;
  readonly sessionId: string;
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

function readJsonObjectSafe(filePath: string): Record<string, unknown> | undefined {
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

function readLocalMiniAppManifestMetadata(dataDir: string): Map<string, LocalMiniAppManifestMeta> {
  const result = new Map<string, LocalMiniAppManifestMeta>();
  const pluginsRoot = path.join(dataDir, 'plugins');
  if (!existsSync(pluginsRoot)) return result;

  let entries;
  try {
    entries = readdirSync(pluginsRoot, { withFileTypes: true });
  } catch {
    return result;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pkgRoot = path.join(pluginsRoot, entry.name);
    const pluginJson = readJsonObjectSafe(path.join(pkgRoot, '.minimax-plugin', 'plugin.json'));
    const miniAppJson =
      readJsonObjectSafe(path.join(pkgRoot, 'miniapp', 'miniapp.json')) ??
      readJsonObjectSafe(path.join(pkgRoot, 'liveboard', 'liveboard.json'));
    if (!pluginJson || !miniAppJson) continue;

    const id =
      typeof pluginJson.name === 'string' && pluginJson.name.trim()
        ? pluginJson.name.trim()
        : entry.name;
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
      rawSurface?.window && typeof rawSurface.window === 'object' && !Array.isArray(rawSurface.window)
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

    result.set(id, {
      id,
      ...(displayName ? { displayName } : {}),
      ...(description ? { description } : {}),
      ...(category ? { category } : {}),
      ...(rawWindow ? { surfaceWindow: { ...rawWindow } } : {}),
      ...(rawAgentAccess && rawAgentAccess.length > 0 ? { agentAccess: rawAgentAccess } : {}),
      ...(rawAgentConcurrency !== undefined ? { agentConcurrency: rawAgentConcurrency } : {}),
    });
  }

  return result;
}

function mapSurfaceRuntimeState(rawStatus: string | undefined): MiniApp['state'] {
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

function formatRoleModelSpec(ref: { readonly providerId: string; readonly modelId: string }): AgentModelSpec | undefined {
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
  readonly fingerprint: string;
  readonly result: SendConversationResult;
}

interface MiniAppHiddenRuntimeSession {
  readonly runtimeSessionId: string;
  readonly segmentId: string;
  readonly agentName: string;
}

function toMiniAppConversationId(appId: string): ConversationId {
  return `miniapp:${appId}`;
}

function toPublicConversationId(source: Conversation): ConversationId {
  return source.kind === 'bunny' ? BUNNY_CONVERSATION_ID : toMiniAppConversationId(source.appId);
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
  miniAppSessionTimestamps: Record<string, { createdAtMs: number; updatedAtMs: number }>;
  queues: Record<string, PersistedConversationQueue>;
  cards: InlineCard[];
  notices: BackgroundNotice[];
  sessionMessages: Record<string, ChatMessage[]>;
}

const IDLE_STATUS: AgentStatus = { state: 'idle', label: '我在' };
const WORKING_STATUS: AgentStatus = { state: 'working', label: '正在思考' };
const BACKGROUND_STATUS: AgentStatus = { state: 'background', label: '后台处理中' };
const WAITING_STATUS: AgentStatus = { state: 'waiting', label: '等你决定' };
const STOPPED_STATUS: AgentStatus = { state: 'stopped', label: '已停下' };
const FAILED_STATUS: AgentStatus = { state: 'failed', label: '需要你帮忙' };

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
    cards: [],
    notices: [],
    sessionMessages: {},
  };
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tempPath, payload, 'utf8');
    let lastError: unknown;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        renameSync(tempPath, filePath);
        return;
      } catch (error) {
        lastError = error;
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (attempt < 5 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
          const until = Date.now() + 20 * attempt;
          while (Date.now() < until) {
            // brief Windows retry
          }
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  } catch (error) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // ignore cleanup error
    }
    throw error;
  }
}

function extractStreamFrameUpdate(frame: SessionStreamFrameView): {
  textDelta?: string;
  finalAssistantText?: string;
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

  if (event.type === 6 || event.type === 'agent_message_chunk') {
    const chunk = (event.agent_message_chunk ?? event.agentMessageChunk) as
      | Record<string, unknown>
      | undefined;
    if (chunk && typeof chunk === 'object') {
      const content = chunk.msg_content ?? chunk.msgContent ?? chunk.content;
      if (typeof content === 'string' && content.length > 0) {
        return { textDelta: content };
      }
    }
  }

  if (event.type === 2 || event.type === 'agent_message') {
    const msg = (event.agent_message ?? event.agentMessage) as Record<string, unknown> | undefined;
    if (msg && typeof msg === 'object' && msg.role === 'assistant') {
      const content = msg.msg_content ?? msg.msgContent ?? msg.content;
      if (msg.finish_reason === 'error' || msg.finishReason === 'error') {
        return { error: typeof content === 'string' ? content : 'Assistant turn failed' };
      }
      if (typeof content === 'string' && content.trim()) {
        return { finalAssistantText: content };
      }
    }
  }

  return {};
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
      `[Attachments: ${legacyUnresolvedAttachments.map((a) => `${a.name} (${a.kind})`).join(', ')}]`,
    );
  }
  if (folders.length > 0) {
    lines.push(
      `[Folders: ${folders
        .map((f) => {
          const resolved = resolveFolderPath(f.id);
          return resolved ? `${f.name} (${f.kind}: ${resolved})` : `${f.name} (${f.kind})`;
        })
        .join(', ')}]`,
    );
  }
  return lines.join('\n');
}

function mapAssignmentStateToTaskState(rawState: string): Task['state'] {
  switch (rawState) {
    case 'queued':
      return 'queued';
    case 'running':
      return 'running';
    case 'waiting_approval':
    case 'waiting_answer':
      return 'waiting';
    case 'completed':
      return 'completed';
    case 'stopped':
      return 'stopped';
    case 'failed':
    case 'review_failed':
    default:
      return 'failed';
  }
}

export class TinyBunnyCoreEngine {
  readonly dataDir: string;
  readonly statePath: string;
  readonly history: PureHistoryStore;
  readonly settings: SettingsStore;
  readonly attachments: AttachmentRegistry;
  readonly events: CoreEventLog;
  readonly queueEvents: ConversationQueueEventHub;
  readonly miniAppGateway: MiniAppGateway;
  readonly miniAppAgentGateway: MiniAppAgentGateway;
  readonly miniAppPresenter: TinyBunnyMiniAppPresenter;

  private readonly runtimeMode: CoreRuntimeMode;
  private readonly enableLiveMcp: boolean;
  private readonly defaultWorkspaceDir?: string;
  private readonly runtimeReplyBridgeOverride?: RuntimeReplyBridge;
  private readonly runtimeLifecycleBridgeOverride?: RuntimeLifecycleBridge;
  private readonly offlineTurnDelayMs: number;
  private readonly turnOverConfirmationTtlMs: number;

  private state: PersistedCoreState;
  /** Latest known live processGeneration per pluginId for rotation detection. */
  private readonly activeMiniAppGenerations = new Map<string, string>();
  /** Cached manifest `surface.window` limits per pluginId for bridge policy checks. */
  private readonly miniAppSurfaceWindows = new Map<string, MiniAppSurfaceWindowSpec>();
  /** Cached manifest `agentAccess` declarations per pluginId. */
  private readonly miniAppAgentAccess = new Map<string, readonly MiniAppAgentAccessScope[]>();
  /** Cached manifest `agentConcurrency` declarations per pluginId. */
  private readonly miniAppAgentConcurrency = new Map<string, number>();
  /** Dedicated hidden runtime sessions bound to each MiniApp detail conversation segment. */
  private readonly miniAppRuntimeSessions = new Map<string, MiniAppHiddenRuntimeSession>();
  private readonly registeredAgentHostBridge: MiniAppAgentHostBridge;
  /** Dedupes redundant `syncAppDetails` writes when MiniApp metadata/models/plugins are unchanged. */
  private lastAppDetailsSyncFingerprint?: string;
  private readonly runtimeCardMeta = new Map<string, RuntimeCardMeta>();
  private readonly conversationLocks = new Map<string, Promise<void>>();
  private readonly activeTurnControllers = new Map<string, AbortController>();
  private readonly activeTurnPromisesByKey = new Map<string, Promise<void>>();
  private readonly activeTurnPromises = new Set<Promise<void>>();
  private readonly pendingDrainPromises = new Set<Promise<void>>();
  private readonly activeTurnSteers = new Map<string, string[]>();
  private readonly requestDedupe = new Map<ConversationId, Map<string, RequestDedupeEntry>>();
  private readonly pendingTurnOverConfirmations = new Map<string, PendingTurnOverConfirmation>();

  private runtimeHost?: TinyBunnyRuntimeHost;
  private runtimeInitPromise?: Promise<TinyBunnyRuntimeHost | undefined>;
  private runtimeReloadChain: Promise<void> = Promise.resolve();
  private bunnyMainSessionId?: string;
  private bunnyAgentName?: string;
  private runtimeEventAbort?: AbortController;
  private runtimeEventPump?: Promise<void>;
  private closed = false;

  constructor(options: TinyBunnyCoreEngineOptions) {
    enforceZeroTelemetryEnvironment();
    this.dataDir = assertSafeIsolatedDataDir(options.dataDir);
    mkdirSync(this.dataDir, { recursive: true });

    this.runtimeMode = options.runtimeMode ?? 'auto';
    this.enableLiveMcp = options.enableLiveMcp !== false;
    this.defaultWorkspaceDir = options.defaultWorkspaceDir;
    this.runtimeReplyBridgeOverride = options.runtimeReplyBridge;
    this.runtimeLifecycleBridgeOverride = options.runtimeLifecycleBridge;
    this.offlineTurnDelayMs =
      typeof options.offlineTurnDelayMs === 'number' && options.offlineTurnDelayMs >= 0
        ? options.offlineTurnDelayMs
        : DEFAULT_OFFLINE_TURN_DELAY_MS;
    this.turnOverConfirmationTtlMs =
      typeof options.turnOverConfirmationTtlMs === 'number' && options.turnOverConfirmationTtlMs > 0
        ? options.turnOverConfirmationTtlMs
        : DEFAULT_TURN_OVER_CONFIRMATION_TTL_MS;

    this.statePath = path.join(this.dataDir, 'state.json');
    this.history = new PureHistoryStore({ dataDir: this.dataDir });
    this.settings = new SettingsStore(this.dataDir);
    this.attachments = new AttachmentRegistry(this.dataDir);
    this.events = new CoreEventLog(this.dataDir, {
      ...(options.maxRetainedEvents !== undefined
        ? { maxRetainedEvents: options.maxRetainedEvents }
        : {}),
    });
    this.queueEvents = new ConversationQueueEventHub();
    this.miniAppGateway = new MiniAppGateway({
      isGenerationCurrent: (coords) => {
        if (!this.runtimeHost) return true;
        const cred = getMiniAppLoopbackCredential(coords.appId, coords.generation);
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
        const existing = this.state.board.miniapps.find((item) => item.id === pluginId);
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
        getActiveGeneration: (appId) => this.activeMiniAppGenerations.get(appId),
        getModels: (input) => this.buildMiniAppAgentModels(input),
        getAgents: (input) => this.buildMiniAppAgentOptions(input),
        resolveHostWorkspaceDir: (input) => this.resolveHostChatWorkspaceDir(input),
        getCurrentHostSession: (input) => this.resolveCurrentHostSessionInfo(input),
        getUserSessionById: (sessionId) => this.findVisibleUserSessionById(sessionId),
        listUserSessions: () => this.listVisibleUserSessions(),
        onOpenSessionInSidePanel: () => {
          // Recorded idempotently on MiniAppAgentGateway without triggering a Presenter view reload.
        },
        getLiveExecutor: () => this.buildLiveMiniAppAgentExecutor(),
      },
    });
    this.registeredAgentHostBridge = this.miniAppAgentGateway.createHostBridge();
    setMiniAppAgentHostBridge(this.registeredAgentHostBridge);

    this.state = this.loadState();
    for (const [appId, draft] of Object.entries(this.state.miniAppDrafts)) {
      if (draft) {
        this.miniAppGateway.restoreDraft(appId, draft);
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
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<PersistedCoreState>;
      const initial = createInitialPersistedState();
      const loadedQueues: Record<string, PersistedConversationQueue> = {};
      if (parsed.queues && typeof parsed.queues === 'object' && !Array.isArray(parsed.queues)) {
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
      return {
        schemaVersion: 1,
        mode: parsed.mode ?? initial.mode,
        bunnySegmentSeq:
          typeof parsed.bunnySegmentSeq === 'number' && parsed.bunnySegmentSeq >= 1
            ? parsed.bunnySegmentSeq
            : 1,
        bunnyCreatedAtMs:
          typeof parsed.bunnyCreatedAtMs === 'number' && parsed.bunnyCreatedAtMs > 0
            ? parsed.bunnyCreatedAtMs
            : initial.bunnyCreatedAtMs,
        bunnyUpdatedAtMs:
          typeof parsed.bunnyUpdatedAtMs === 'number' && parsed.bunnyUpdatedAtMs > 0
            ? parsed.bunnyUpdatedAtMs
            : initial.bunnyUpdatedAtMs,
        bunny: parsed.bunny
          ? {
              conversationId: BUNNY_CONVERSATION_ID,
              source: { kind: 'bunny' },
              segmentId:
                typeof parsed.bunny.segmentId === 'string' && parsed.bunny.segmentId
                  ? parsed.bunny.segmentId
                  : 'bunny-seg-1',
              status: parsed.bunny.status ?? { ...IDLE_STATUS },
              messages: Array.isArray(parsed.bunny.messages) ? [...parsed.bunny.messages] : [],
            }
          : initial.bunny,
        board: {
          tasks: Array.isArray(parsed.board?.tasks) ? [...parsed.board.tasks] : [],
          library: Array.isArray(parsed.board?.library) ? [...parsed.board.library] : [],
          miniapps: Array.isArray(parsed.board?.miniapps) ? [...parsed.board.miniapps] : [],
        },
        details:
          parsed.details && typeof parsed.details === 'object' && !Array.isArray(parsed.details)
            ? Object.fromEntries(
                Object.entries(parsed.details).map(([appId, detail]) => [
                  appId,
                  {
                    ...detail,
                    conversationId: toMiniAppConversationId(appId),
                  },
                ]),
              )
            : {},
        miniAppSegmentSeq:
          parsed.miniAppSegmentSeq &&
          typeof parsed.miniAppSegmentSeq === 'object' &&
          !Array.isArray(parsed.miniAppSegmentSeq)
            ? { ...parsed.miniAppSegmentSeq }
            : {},
        miniAppDrafts:
          parsed.miniAppDrafts &&
          typeof parsed.miniAppDrafts === 'object' &&
          !Array.isArray(parsed.miniAppDrafts)
            ? Object.fromEntries(
                Object.entries(parsed.miniAppDrafts).filter(
                  ([, value]) => typeof value === 'string' && value.length > 0,
                ),
              )
            : {},
        miniAppSessionTimestamps:
          parsed.miniAppSessionTimestamps &&
          typeof parsed.miniAppSessionTimestamps === 'object' &&
          !Array.isArray(parsed.miniAppSessionTimestamps)
            ? { ...parsed.miniAppSessionTimestamps }
            : {},
        queues: loadedQueues,
        cards: Array.isArray(parsed.cards) ? [...parsed.cards] : [],
        notices: Array.isArray(parsed.notices) ? [...parsed.notices] : [],
        sessionMessages:
          parsed.sessionMessages &&
          typeof parsed.sessionMessages === 'object' &&
          !Array.isArray(parsed.sessionMessages)
            ? { ...parsed.sessionMessages }
            : {},
      };
    } catch {
      return createInitialPersistedState();
    }
  }

  private persistState(): void {
    writeJsonAtomic(this.statePath, this.state);
  }

  private hasInstalledLocalMiniApps(): boolean {
    return readLocalMiniAppManifestMetadata(this.dataDir).size > 0;
  }

  private shouldRunLiveRuntime(): boolean {
    if (this.closed || this.runtimeMode === 'offline') return false;
    const hasLiveProvider = this.settings.hasConfiguredLiveProvider();
    const forceRuntime =
      this.runtimeMode === 'live' || process.env.TINY_BUNNY_ENABLE_RUNTIME === '1';
    const hasMiniApps = this.hasInstalledLocalMiniApps();
    return hasLiveProvider || forceRuntime || hasMiniApps;
  }

  private applyRuntimeProviderConfig(config: TinyBunnyRuntimeConfig): TinyBunnyRuntimeConfig {
    const customProviders = this.settings.getCustomProvidersForRuntime();
    const roles = this.settings.getSettings().models.roles;
    const effectiveBunny = this.settings.resolveRunnableModelRef(roles.bunny);
    const runtimeProviderId = this.settings.toRuntimeProviderId(effectiveBunny.providerId);
    const defaultModel =
      runtimeProviderId && effectiveBunny.modelId
        ? `${runtimeProviderId}/${effectiveBunny.modelId}`
        : config.defaultModel;

    return {
      ...config,
      ...(defaultModel ? { defaultModel } : {}),
      custom_provider: {
        ...(config.custom_provider ?? {}),
        ...customProviders,
      },
    };
  }

  /**
   * Initializes live runtime host if requested (`live` mode, `auto` mode with any configured
   * live provider, or `auto` mode when local MiniApps are already staged under `<dataDir>/plugins`).
   * In offline mode, starts immediately with zero external dependencies.
   */
  async init(): Promise<void> {
    if (!this.shouldRunLiveRuntime()) return;
    await this.ensureLiveRuntime();
  }

  private buildFourTierModelConfig(): FourTierModelConfig {
    const roles = this.settings.getSettings().models.roles;
    const bunny = this.formatRuntimeRoleModelSpec(this.settings.resolveRunnableModelRef(roles.bunny));
    const planner = this.formatRuntimeRoleModelSpec(
      this.settings.resolveRunnableModelRef(roles.planner),
    );
    const worker = this.formatRuntimeRoleModelSpec(
      this.settings.resolveRunnableModelRef(roles.worker),
    );
    const detailOverride = !roles.detail.inheritWorker
      ? this.formatRuntimeRoleModelSpec(this.settings.resolveRunnableModelRef(roles.detail.model))
      : undefined;

    const appDetailOverrides: Record<string, AgentModelSpec> = {};
    if (detailOverride) {
      for (const appId of Object.keys(this.state.details)) {
        appDetailOverrides[appId] = detailOverride;
      }
      for (const app of this.state.board.miniapps) {
        appDetailOverrides[app.id] = detailOverride;
      }
      for (const appId of readLocalMiniAppManifestMetadata(this.dataDir).keys()) {
        appDetailOverrides[appId] = detailOverride;
      }
    }

    return {
      ...(bunny ? { bunny } : {}),
      ...(planner ? { planner } : {}),
      ...(worker ? { worker, workerFull: worker } : {}),
      ...(Object.keys(appDetailOverrides).length > 0 ? { appDetailOverrides } : {}),
    };
  }

  private async ensureLiveRuntime(): Promise<TinyBunnyRuntimeHost | undefined> {
    if (this.closed || this.runtimeMode === 'offline') return undefined;
    if (this.runtimeHost) return this.runtimeHost;
    if (this.runtimeInitPromise) return this.runtimeInitPromise;

    this.runtimeInitPromise = (async () => {
      try {
        const { createTinyBunnyRuntimeHost } = await import('../runtime-host.js');
        const host = await createTinyBunnyRuntimeHost({
          dataDir: this.dataDir,
          profile: 'desktop',
          enableLiveMcp: this.enableLiveMcp,
          enableCapabilityTiers: true,
          defaultTaskAgent: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
          enablePtc: true,
          models: this.buildFourTierModelConfig(),
          miniAppSurface: this.miniAppPresenter,
          configTransform: (config) => this.applyRuntimeProviderConfig(config),
          ...(this.defaultWorkspaceDir ? { defaultWorkspaceDir: this.defaultWorkspaceDir } : {}),
        });
        if (this.closed) {
          await host.close().catch(() => undefined);
          return undefined;
        }
        const apiKey = this.settings.getApiKey('minimax');
        if (apiKey) {
          await host.cliService.upsertMiniMaxApiKey({
            apiKey,
            saveAndUse: true,
          });
        }
        const root = await host.cliService.getBunnyRoot();
        if (this.closed) {
          await host.close().catch(() => undefined);
          return undefined;
        }
        this.runtimeHost = host;
        this.bunnyMainSessionId = root.mainSessionId;
        this.bunnyAgentName = root.agentName;

        // Sync persisted Bunny role model into the newly attached live runtime session.
        const persistedBunnyModel = this.settings.resolveRunnableModelRef(
          this.settings.getSettings().models.roles.bunny,
        );
        if (persistedBunnyModel.providerId && persistedBunnyModel.modelId) {
          await host.cliService
            .selectModel({
              providerId: this.settings.toRuntimeProviderId(persistedBunnyModel.providerId),
              modelId: persistedBunnyModel.modelId,
              sessionId: root.mainSessionId,
            })
            .catch(() => undefined);
        }

        this.startRuntimeEventPump(host);
        await this.syncFromLiveRuntime(host);
        return host;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[tiny-bunny-core] Live runtime unavailable, staying in offline mode: ${message}`);
        return undefined;
      } finally {
        this.runtimeInitPromise = undefined;
      }
    })();

    return this.runtimeInitPromise;
  }

  /**
   * Cleanly shuts down the active runtime host (without closing SSE / history / MiniApp gateways)
   * and restarts it so updated custom_provider endpoints, models, and credentials take effect
   * immediately without restarting the Core process.
   */
  private async reloadLiveRuntime(): Promise<TinyBunnyRuntimeHost | undefined> {
    if (this.closed || this.runtimeMode === 'offline') return undefined;

    let result: TinyBunnyRuntimeHost | undefined;
    const run = async (): Promise<void> => {
      if (this.runtimeInitPromise) {
        await this.runtimeInitPromise.catch(() => undefined);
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

      const previousHost = this.runtimeHost;
      this.runtimeHost = undefined;
      this.bunnyMainSessionId = undefined;
      this.bunnyAgentName = undefined;
      this.miniAppRuntimeSessions.clear();
      this.lastAppDetailsSyncFingerprint = undefined;

      if (previousHost) {
        await previousHost.close().catch(() => undefined);
      }

      if (!this.closed && this.shouldRunLiveRuntime()) {
        result = await this.ensureLiveRuntime();
      }
    };

    const next = this.runtimeReloadChain.then(run, run);
    this.runtimeReloadChain = next.catch(() => undefined);
    await next;
    return result;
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
    if (!sessionId || (this.bunnyMainSessionId && sessionId === this.bunnyMainSessionId)) {
      return { kind: 'bunny' };
    }
    for (const [appId, binding] of this.miniAppRuntimeSessions.entries()) {
      if (binding.runtimeSessionId === sessionId) {
        return { kind: 'miniapp', appId };
      }
    }
    return { kind: 'worker', taskId: sessionId };
  }

  private refreshBunnyStatusAfterCardChange(): void {
    const hasPendingCards = this.state.cards.some((c) => c.state === 'pending');
    if (hasPendingCards) {
      this.setConversationStatus({ kind: 'bunny' }, WAITING_STATUS);
      return;
    }
    const hasOpenTasks = this.state.board.tasks.some(
      (t) => t.state === 'running' || t.state === 'queued',
    );
    this.setConversationStatus(
      { kind: 'bunny' },
      hasOpenTasks ? BACKGROUND_STATUS : IDLE_STATUS,
    );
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
        await this.syncMiniAppsFromLiveRuntime(this.runtimeHost).catch(() => undefined);
      }
      return;
    }

    if (event.type === 'assignment.updated' || event.type === 'workline.updated') {
      if (this.runtimeHost) {
        await this.syncTasksFromLiveRuntime(this.runtimeHost).catch(() => undefined);
      }
      return;
    }

    if (event.type === 'session.queue.updated') {
      const payload =
        event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
          ? (event.payload as Record<string, unknown>)
          : undefined;
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : '';
      if (sessionId && this.runtimeHost) {
        const source = this.resolveRuntimeSource(sessionId);
        if (source.kind === 'bunny' || source.kind === 'miniapp') {
          await this.syncQueueFromLiveRuntime(toPublicConversationId(source), sessionId).catch(
            () => undefined,
          );
        }
      }
      return;
    }

    const payload =
      event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
        ? (event.payload as Record<string, unknown>)
        : undefined;
    if (!payload) return;

    if (event.type === 'permission.ask') {
      const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
      if (!requestId) return;
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
      const agentName =
        typeof payload.agentName === 'string' && payload.agentName.trim()
          ? payload.agentName.trim()
          : this.bunnyAgentName || 'bunny';
      const toolName = typeof payload.toolName === 'string' && payload.toolName ? payload.toolName : '执行操作';
      const ruleContents = Array.isArray(payload.ruleContents)
        ? payload.ruleContents.map((item) => String(item)).filter(Boolean)
        : [];
      const target =
        (typeof payload.toolDescription === 'string' && payload.toolDescription.trim()) ||
        ruleContents[0] ||
        toolName;
      const reason =
        typeof payload.reason === 'string' && payload.reason.trim() ? payload.reason.trim() : undefined;
      const createdAtMs = typeof payload.createdAt === 'number' ? payload.createdAt : Date.now();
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
      this.runtimeCardMeta.set(requestId, { kind: 'permission', agentName, sessionId });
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
      const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
      if (!requestId) return;
      const idx = this.state.cards.findIndex((c) => c.id === requestId && c.kind === 'permission');
      if (idx >= 0 && this.state.cards[idx].state === 'pending') {
        const card = this.state.cards[idx];
        if (card.kind === 'permission') {
          const decision = typeof payload.decision === 'string' ? payload.decision : 'deny';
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
      this.refreshBunnyStatusAfterCardChange();
      return;
    }

    if (event.type === 'questionnaire.ask') {
      const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
      const requestObj =
        payload.request && typeof payload.request === 'object' && !Array.isArray(payload.request)
          ? (payload.request as Record<string, unknown>)
          : undefined;
      if (!requestId || !requestObj) return;

      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
      const requesterObj =
        requestObj.requester && typeof requestObj.requester === 'object'
          ? (requestObj.requester as Record<string, unknown>)
          : undefined;
      const agentName =
        (typeof payload.agentName === 'string' && payload.agentName.trim()) ||
        (typeof requesterObj?.agentName === 'string' && requesterObj.agentName.trim()) ||
        this.bunnyAgentName ||
        'bunny';
      const rawSteps = Array.isArray(requestObj.steps) ? requestObj.steps : [];
      const questions: Question[] = [];
      for (const rawStep of rawSteps) {
        if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue;
        const step = rawStep as Record<string, unknown>;
        const stepId = typeof step.id === 'string' ? step.id.trim() : '';
        const prompt = typeof step.question === 'string' ? step.question.trim() : '';
        if (!stepId || !prompt) continue;
        const required = step.required !== false;
        const rawOptions = Array.isArray(step.options) ? step.options : [];
        const options = rawOptions
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
          .map((o) => ({
            id: typeof o.id === 'string' ? o.id : String(o.label ?? ''),
            label: typeof o.label === 'string' ? o.label : String(o.id ?? ''),
            ...(typeof o.description === 'string' && o.description.trim()
              ? { description: o.description.trim() }
              : {}),
          }))
          .filter((o) => o.id && o.label);

        if (options.length > 0) {
          const isMultiple = step.selectionMode === 'multiple' || step.selectionMode === 1;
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

      const createdAtMs = typeof requestObj.createdAt === 'number' ? requestObj.createdAt : Date.now();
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
      this.runtimeCardMeta.set(requestId, { kind: 'question', agentName, sessionId });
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
      const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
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

      if (statusStr === 'dismissed' || statusStr === 'expired' || statusStr === 'superseded') {
        const idx = this.state.cards.findIndex((c) => c.id === requestId && c.kind === 'question');
        if (idx >= 0 && this.state.cards[idx].state === 'pending') {
          const card = this.state.cards[idx];
          if (card.kind === 'question') {
            const expired: QuestionCard = { ...card, state: 'expired' };
            this.state.cards[idx] = expired;
            this.persistState();
            this.events.emit({ type: 'card.changed', card: expired });
          }
        }
        this.runtimeCardMeta.delete(requestId);
        this.refreshBunnyStatusAfterCardChange();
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
  }

  private async syncMiniAppsFromLiveRuntime(host: TinyBunnyRuntimeHost): Promise<void> {
    const miniAppsApi = host.host.application?.miniApps;
    if (!miniAppsApi) return;

    const localMeta = readLocalMiniAppManifestMetadata(this.dataDir);
    const listed = await miniAppsApi.list();
    const seenIds = new Set<string>();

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
        nextState === 'failed' && item.runtime?.errorCode ? item.runtime.errorCode : undefined;

      const updated = this.upsertMiniAppRecord({
        id,
        name: item.displayName || meta?.displayName || existing?.name || id,
        purpose: item.description || meta?.description || existing?.purpose || '',
        category: meta?.category || existing?.category || 'miniapp',
        state: nextState,
        ...(existing?.lastUsedAt ? { lastUsedAt: existing.lastUsedAt } : {}),
        ...(nextErrorMessage ? { errorMessage: nextErrorMessage } : {}),
      });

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
      if (!seenIds.has(cachedId)) this.miniAppAgentConcurrency.delete(cachedId);
    }
    for (const app of [...this.state.board.miniapps]) {
      if (seenIds.has(app.id)) continue;
      if (
        app.state === 'running' ||
        app.state === 'starting' ||
        this.activeMiniAppGenerations.has(app.id)
      ) {
        this.activeMiniAppGenerations.delete(app.id);
        this.miniAppGateway.revokeApp(app.id);
        this.miniAppAgentGateway.cancelProcessRuns(app.id);
        const stopped = this.upsertMiniAppRecord({ ...app, state: 'stopped' });
        this.events.emit({ type: 'miniapp.changed', app: stopped });
        this.miniAppPresenter.notifyClose(app.id);
      }
    }

    if (seenIds.size > 0) {
      await this.syncAppDetailsWithSettings(host).catch(() => undefined);
    }
  }

  private formatRuntimeRoleModelSpec(ref: {
    readonly providerId: string;
    readonly modelId: string;
  }): AgentModelSpec | undefined {
    const provider = this.settings.toRuntimeProviderId(ref.providerId.trim());
    const model = ref.modelId.trim();
    if (!provider || !model) return undefined;
    return formatRoleModelSpec({ providerId: provider, modelId: model });
  }

  private async syncAppDetailsWithSettings(host: TinyBunnyRuntimeHost): Promise<void> {
    const roles = this.settings.getSettings().models.roles;
    const workerModel = this.formatRuntimeRoleModelSpec(
      this.settings.resolveRunnableModelRef(roles.worker),
    );
    const detailOverrideModel = !roles.detail.inheritWorker
      ? this.formatRuntimeRoleModelSpec(
          this.settings.resolveRunnableModelRef(roles.detail.model),
        )
      : undefined;

    const extraMcpByPluginId: Record<string, readonly string[]> = {};
    const modelOverrides: Record<string, AgentModelSpec> = {};
    for (const [appId, detail] of Object.entries(this.state.details)) {
      const extras = detail.plugins
        .filter((plugin) => !plugin.own && plugin.active)
        .map((plugin) => plugin.id)
        .sort();
      if (extras.length > 0) {
        extraMcpByPluginId[appId] = extras;
      }
      if (detailOverrideModel) {
        modelOverrides[appId] = detailOverrideModel;
      }
    }

    const fingerprint = JSON.stringify({
      workerModel: workerModel ?? null,
      detailOverrideModel: detailOverrideModel ?? null,
      defaultWorkspaceDir: this.defaultWorkspaceDir ?? null,
      detailIds: Object.keys(this.state.details).sort(),
      modelOverrides: Object.entries(modelOverrides).sort(([a], [b]) => a.localeCompare(b)),
      miniapps: [...this.state.board.miniapps]
        .map((app) => ({
          id: app.id,
          name: app.name,
          purpose: app.purpose,
          category: app.category,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      extraMcpByPluginId: Object.entries(extraMcpByPluginId).sort(([a], [b]) => a.localeCompare(b)),
    });
    if (fingerprint === this.lastAppDetailsSyncFingerprint) {
      return;
    }

    await host.syncAppDetails({
      ...(workerModel ? { workerModel } : {}),
      ...(Object.keys(modelOverrides).length > 0 ? { modelOverrides } : {}),
      ...(Object.keys(extraMcpByPluginId).length > 0 ? { extraMcpByPluginId } : {}),
      ...(this.defaultWorkspaceDir ? { defaultWorkspaceDir: this.defaultWorkspaceDir } : {}),
    });
    this.lastAppDetailsSyncFingerprint = fingerprint;
  }

  private async syncTasksFromLiveRuntime(host: TinyBunnyRuntimeHost): Promise<void> {
    if (!this.bunnyMainSessionId) return;
    const dispatched = await host.cliService.listDispatchedTaskSessions([this.bunnyMainSessionId], 50);
    for (const item of dispatched) {
      const state = mapAssignmentStateToTaskState(
        item.assignmentCompletionState ?? item.status,
      );
      const task: Task = {
        id: item.sessionId,
        title: item.title?.trim() || item.sessionId,
        label:
          state === 'completed'
            ? '已完成'
            : state === 'running'
              ? '正在处理中'
              : state === 'waiting'
                ? '等你决定'
                : state === 'stopped'
                  ? '已停下'
                  : state === 'failed'
                    ? item.errorMessage || '执行失败'
                    : '排队中',
        state,
        updatedAt: new Date(item.updatedAtMs || Date.now()).toISOString(),
        sessionId: item.sessionId,
        artifacts: [],
      };
      this.upsertTask(task);
    }
  }

  private upsertTask(task: Task): void {
    const idx = this.state.board.tasks.findIndex((t) => t.id === task.id);
    if (idx >= 0) {
      this.state.board.tasks[idx] = task;
    } else {
      this.state.board.tasks.unshift(task);
    }
    this.persistState();
    this.events.emit({ type: 'task.changed', task });
  }

  private upsertMiniAppRecord(app: MiniApp): MiniApp {
    const idx = this.state.board.miniapps.findIndex((a) => a.id === app.id);
    if (idx >= 0) {
      this.state.board.miniapps[idx] = { ...this.state.board.miniapps[idx], ...app };
    } else {
      this.state.board.miniapps.push({ ...app });
    }
    this.settings.syncConnection({
      id: app.id,
      kind: 'miniapp',
      name: app.name,
      enabled: true,
      state: app.state === 'failed' ? 'needs-attention' : 'connected',
    });
    this.persistState();
    return this.state.board.miniapps.find((a) => a.id === app.id)!;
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

    const roles = this.settings.getSettings().models.roles;
    const workerModel = this.formatRuntimeRoleModelSpec(
      this.settings.resolveRunnableModelRef(roles.worker),
    );
    const detailOverrideModel = !roles.detail.inheritWorker
      ? this.formatRuntimeRoleModelSpec(
          this.settings.resolveRunnableModelRef(roles.detail.model),
        )
      : undefined;
    const appRecord = this.state.board.miniapps.find((a) => a.id === appId);
    const localMeta = readLocalMiniAppManifestMetadata(this.dataDir).get(appId);
    const detail = this.state.details[appId];
    const extraMcpServers = detail
      ? detail.plugins.filter((p) => !p.own && p.active).map((p) => p.id)
      : [];

    const descriptorsById = new Map<string, MiniAppDetailDescriptor>();
    const listed = await host.host.application?.miniApps?.list().catch(() => undefined);
    for (const item of listed?.miniApps ?? []) {
      if (!item.pluginId?.trim()) continue;
      descriptorsById.set(item.pluginId, {
        pluginId: item.pluginId,
        ...(item.displayName ? { displayName: item.displayName } : {}),
        ...(item.description ? { description: item.description } : {}),
      });
    }
    for (const [knownAppId, knownDetail] of Object.entries(this.state.details)) {
      if (!descriptorsById.has(knownAppId)) {
        const knownApp = this.state.board.miniapps.find((a) => a.id === knownAppId);
        descriptorsById.set(knownAppId, {
          pluginId: knownAppId,
          displayName: knownApp?.name || knownAppId,
          ...(knownApp?.purpose ? { description: knownApp.purpose } : {}),
          mcpServers: [],
          extraMcpServers: knownDetail.plugins
            .filter((p) => !p.own && p.active)
            .map((p) => p.id),
        });
      }
    }
    if (!descriptorsById.has(appId)) {
      descriptorsById.set(appId, {
        pluginId: appId,
        displayName: appRecord?.name || localMeta?.displayName || appId,
        ...(appRecord?.purpose || localMeta?.description
          ? { description: appRecord?.purpose || localMeta?.description }
          : {}),
        mcpServers: [],
        ...(extraMcpServers.length > 0 ? { extraMcpServers } : {}),
      });
    }

    await host.syncAppDetails({
      miniApps: [...descriptorsById.values()],
      ...(workerModel ? { workerModel } : {}),
      ...(detailOverrideModel ? { modelOverrides: { [appId]: detailOverrideModel } } : {}),
      ...(this.defaultWorkspaceDir ? { defaultWorkspaceDir: this.defaultWorkspaceDir } : {}),
    });
    return agentName;
  }

  private async createFreshMiniAppHiddenSession(
    host: TinyBunnyRuntimeHost,
    appId: string,
    segmentId: string,
  ): Promise<MiniAppHiddenRuntimeSession> {
    const agentName = await this.ensureMiniAppDetailAgentRegistered(host, appId);
    const { workspaceDir } = this.resolveEffectiveChatWorkspace();

    let runtimeSessionId: string | undefined;
    if (this.runtimeLifecycleBridgeOverride?.createHiddenSession) {
      const created = await this.runtimeLifecycleBridgeOverride.createHiddenSession({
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
      throw new Error(`Runtime did not return a hidden sessionId for MiniApp "${appId}".`);
    }

    const roles = this.settings.getSettings().models.roles;
    const detailRoleRef = roles.detail.inheritWorker ? roles.worker : roles.detail.model;
    const effectiveDetailModel = this.settings.resolveRunnableModelRef(detailRoleRef);
    if (effectiveDetailModel.providerId && effectiveDetailModel.modelId) {
      await host.cliService
        .selectModel({
          providerId: this.settings.toRuntimeProviderId(effectiveDetailModel.providerId),
          modelId: effectiveDetailModel.modelId,
          sessionId: runtimeSessionId,
        })
        .catch(() => undefined);
    }

    const binding: MiniAppHiddenRuntimeSession = {
      runtimeSessionId,
      segmentId,
      agentName,
    };
    this.miniAppRuntimeSessions.set(appId, binding);
    return binding;
  }

  /**
   * Ensures a dedicated hidden runtime session (`agent: app-<id>`, `visibility: 'hidden'`)
   * exists for the given MiniApp detail conversation segment. Never shares Bunny's main session.
   */
  async ensureMiniAppHiddenRuntimeSession(
    appId: string,
    expectedSegmentId?: string,
  ): Promise<MiniAppHiddenRuntimeSession | undefined> {
    const host = await this.ensureLiveRuntime();
    if (!host) return undefined;
    const detail = this.ensureMiniAppDetail(appId);
    const targetSegmentId = expectedSegmentId ?? detail.segmentId;
    const existing = this.miniAppRuntimeSessions.get(appId);
    if (existing && existing.segmentId === targetSegmentId) {
      return existing;
    }
    return this.createFreshMiniAppHiddenSession(host, appId, targetSegmentId);
  }

  private ensureMiniAppDetail(appId: string): DetailState {
    const existing = this.state.details[appId];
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
    const segSeq = (this.state.miniAppSegmentSeq[appId] ?? 0) + 1;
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
    if (!this.state.miniAppSessionTimestamps[appId]) {
      this.state.miniAppSessionTimestamps[appId] = { createdAtMs: nowMs, updatedAtMs: nowMs };
    }
    this.persistState();
    return detail;
  }

  private setConversationStatus(source: Conversation, status: AgentStatus): void {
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
    this.persistState();
    this.events.emit({ type: 'status.changed', source, status: { ...status } });
  }

  private appendConversationMessage(source: Conversation, message: ChatMessage): void {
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
      this.persistState();
      this.events.emit({
        type: 'message.upsert',
        source,
        segmentId: this.state.bunny.segmentId,
        message,
      });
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
      this.persistState();
      this.events.emit({
        type: 'message.upsert',
        source,
        segmentId: detail.segmentId,
        message,
      });
    }
  }

  getSnapshot(): CoreSnapshot {
    const state: ShellState = {
      mode: { ...this.state.mode },
      bunny: {
        conversationId: BUNNY_CONVERSATION_ID,
        source: { kind: 'bunny' },
        segmentId: this.state.bunny.segmentId,
        status: { ...this.state.bunny.status },
        messages: [...this.state.bunny.messages],
      },
      board: {
        tasks: [...this.state.board.tasks],
        library: [...this.state.board.library],
        miniapps: [...this.state.board.miniapps],
      },
      details: Object.fromEntries(
        Object.entries(this.state.details).map(([key, detail]) => {
          const draft = this.miniAppGateway.getDraft(key);
          return [
            key,
            {
              ...detail,
              conversationId: toMiniAppConversationId(key),
              status: { ...detail.status },
              plugins: detail.plugins.map((p) => ({ ...p })),
              messages: [...detail.messages],
              ...(draft ? { draft } : {}),
            },
          ];
        }),
      ),
      cards: [...this.state.cards],
      notices: [...this.state.notices],
      settings: this.settings.getSettings(),
    };
    return {
      state,
      cursor: this.events.currentCursor(),
    };
  }

  listTasks(): readonly Task[] {
    return [...this.state.board.tasks];
  }

  listLibrary(): readonly LibraryItem[] {
    return [...this.state.board.library];
  }

  async listMiniApps(): Promise<readonly MiniApp[]> {
    if (this.runtimeMode !== 'offline') {
      if (this.runtimeHost) {
        await this.syncMiniAppsFromLiveRuntime(this.runtimeHost).catch(() => undefined);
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
    return {
      ...detail,
      conversationId: toMiniAppConversationId(appId),
      status: { ...detail.status },
      plugins: detail.plugins.map((p) => ({ ...p })),
      messages: [...detail.messages],
      ...(draft ? { draft } : {}),
    };
  }

  searchHistory(query: string): readonly HistoryEntry[] {
    return this.history.search(query);
  }

  async readSessionMessages(sessionId: string): Promise<readonly ChatMessage[]> {
    if (sessionId === 'bunny' || (this.bunnyMainSessionId && sessionId === this.bunnyMainSessionId)) {
      return [...this.state.bunny.messages];
    }
    for (const detail of Object.values(this.state.details)) {
      if (detail.sessionId === sessionId) {
        return [...detail.messages];
      }
    }
    if (this.state.sessionMessages[sessionId]) {
      return [...this.state.sessionMessages[sessionId]];
    }
    if (this.runtimeHost) {
      try {
        const resp = await this.runtimeHost.cliService.getMessages({ id: sessionId, limit: 100 });
        if (Array.isArray(resp.messages)) {
          return resp.messages
            .filter((m) => m.role === 'user' || m.role === 'assistant')
            .map((m, idx): ChatMessage => {
              const at = new Date().toISOString();
              const text = m.msgContent ?? '';
              if (m.role === 'user') {
                return {
                  id: `rt-${sessionId}-${idx}`,
                  at,
                  kind: 'user',
                  text,
                  attachments: [],
                  folders: [],
                };
              }
              return {
                id: `rt-${sessionId}-${idx}`,
                at,
                kind: 'assistant',
                phase: 'final',
                text,
                artifacts: [],
              };
            });
        }
      } catch {
        // Fall through to 404.
      }
    }
    throw new HttpError(404, 'NOT_FOUND', `Session "${sessionId}" was not found.`);
  }

  getSettings(): Settings {
    return this.settings.getSettings();
  }

  async updateSettings(change: SettingsChange): Promise<Settings> {
    const wasCustomRuntimeProvider =
      change.kind === 'remove-key'
        ? Object.prototype.hasOwnProperty.call(
            this.settings.getCustomProvidersForRuntime(),
            change.providerId,
          )
        : false;
    const updated = this.settings.applyChange(change);

    if (change.kind === 'configure-provider') {
      if (this.runtimeMode !== 'offline') {
        if (this.runtimeHost || this.runtimeInitPromise) {
          await this.reloadLiveRuntime();
        } else if (this.settings.hasConfiguredLiveProvider()) {
          await this.ensureLiveRuntime();
        }
      }
      return updated;
    }

    if (change.kind === 'set-key') {
      if (change.providerId === 'minimax') {
        if (this.runtimeHost) {
          await this.runtimeHost.cliService
            .upsertMiniMaxApiKey({ apiKey: change.value, saveAndUse: true })
            .catch(() => undefined);
          if (this.bunnyMainSessionId) {
            const effectiveBunny = this.settings.resolveRunnableModelRef(
              updated.models.roles.bunny,
            );
            if (effectiveBunny.providerId && effectiveBunny.modelId) {
              await this.runtimeHost.cliService
                .selectModel({
                  providerId: this.settings.toRuntimeProviderId(effectiveBunny.providerId),
                  modelId: effectiveBunny.modelId,
                  sessionId: this.bunnyMainSessionId,
                })
                .catch(() => undefined);
            }
          }
          await this.syncAppDetailsWithSettings(this.runtimeHost).catch(() => undefined);
        } else if (this.runtimeMode !== 'offline') {
          await this.ensureLiveRuntime();
        }
      } else if (
        this.runtimeMode !== 'offline' &&
        Object.prototype.hasOwnProperty.call(
          this.settings.getCustomProvidersForRuntime(),
          change.providerId,
        )
      ) {
        if (this.runtimeHost || this.runtimeInitPromise) {
          await this.reloadLiveRuntime();
        } else if (this.settings.hasConfiguredLiveProvider()) {
          await this.ensureLiveRuntime();
        }
      }
      return updated;
    }

    if (change.kind === 'remove-key') {
      if (this.runtimeMode !== 'offline' && (this.runtimeHost || this.runtimeInitPromise)) {
        if (wasCustomRuntimeProvider) {
          await this.reloadLiveRuntime();
        } else if (change.providerId === 'minimax') {
          if (this.runtimeInitPromise) {
            await this.runtimeInitPromise.catch(() => undefined);
          }
          if (
            this.runtimeHost &&
            this.bunnyMainSessionId &&
            updated.models.roles.bunny.providerId === 'minimax' &&
            this.settings.hasConfiguredLiveProvider()
          ) {
            const effectiveBunny = this.settings.resolveRunnableModelRef(updated.models.roles.bunny);
            if (
              effectiveBunny.providerId &&
              effectiveBunny.providerId !== 'minimax' &&
              effectiveBunny.modelId
            ) {
              await this.runtimeHost.cliService
                .selectModel({
                  providerId: this.settings.toRuntimeProviderId(effectiveBunny.providerId),
                  modelId: effectiveBunny.modelId,
                  sessionId: this.bunnyMainSessionId,
                })
                .catch(() => undefined);
            }
            await this.syncAppDetailsWithSettings(this.runtimeHost).catch(() => undefined);
          }
        }
      }
      return updated;
    }

    if (change.kind === 'models') {
      if (this.runtimeHost) {
        if (this.bunnyMainSessionId) {
          const effectiveBunny = this.settings.resolveRunnableModelRef(change.roles.bunny);
          await this.runtimeHost.cliService
            .selectModel({
              providerId: this.settings.toRuntimeProviderId(effectiveBunny.providerId),
              modelId: effectiveBunny.modelId,
              sessionId: this.bunnyMainSessionId,
            })
            .catch(() => undefined);
        }
        await ensureCapabilityRoleAgents(
          { dataDir: this.dataDir, host: this.runtimeHost.host },
          {
            models: this.buildFourTierModelConfig(),
            defaultWorkspaceDir: this.defaultWorkspaceDir,
          },
        ).catch(() => undefined);
        await this.syncAppDetailsWithSettings(this.runtimeHost).catch(() => undefined);
      } else if (this.runtimeMode !== 'offline' && this.settings.hasConfiguredLiveProvider()) {
        await this.ensureLiveRuntime();
      }
    }

    return updated;
  }

  grantFolder(input: FolderGrantInput): Settings {
    return this.settings.grantHostFolder(input);
  }

  registerAttachments(input: RegisterAttachmentsInput): readonly AttachmentRef[] {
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
      if (!this.settings.isFolderGranted(folder.id)) {
        throw new HttpError(
          403,
          'FOLDER_NOT_AUTHORIZED',
          `Folder "${folder.id}" is not authorized or access was revoked.`,
        );
      }
    }
  }

  /**
   * Resolves a public Shell conversation handle (`"bunny"` or `"miniapp:<appId>"`).
   * Strictly rejects upstream/hidden runtime session IDs so Renderer can never address them directly.
   */
  private resolvePublicConversation(rawId: string): {
    readonly conversationId: ConversationId;
    readonly source: Conversation;
    readonly turnKey: string;
  } {
    const id = rawId.trim();
    if (!id) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'conversationId must not be empty.');
    }
    if (this.bunnyMainSessionId && id === this.bunnyMainSessionId && id !== BUNNY_CONVERSATION_ID) {
      throw new HttpError(404, 'NOT_FOUND', `Conversation "${id}" was not found.`);
    }
    if (this.miniAppAgentGateway.isHiddenSession(id)) {
      throw new HttpError(404, 'NOT_FOUND', `Conversation "${id}" was not found.`);
    }
    for (const binding of this.miniAppRuntimeSessions.values()) {
      if (binding.runtimeSessionId === id) {
        throw new HttpError(404, 'NOT_FOUND', `Conversation "${id}" was not found.`);
      }
    }
    for (const detail of Object.values(this.state.details)) {
      if (detail.sessionId === id) {
        throw new HttpError(404, 'NOT_FOUND', `Conversation "${id}" was not found.`);
      }
    }

    if (id === BUNNY_CONVERSATION_ID) {
      return {
        conversationId: BUNNY_CONVERSATION_ID,
        source: { kind: 'bunny' },
        turnKey: BUNNY_CONVERSATION_ID,
      };
    }

    if (id.startsWith('miniapp:')) {
      const appId = id.slice('miniapp:'.length).trim();
      if (!appId || appId.includes('/') || appId.includes('\\') || appId.startsWith('miniapp:')) {
        throw new HttpError(400, 'VALIDATION_ERROR', `Invalid MiniApp conversationId "${id}".`);
      }
      return {
        conversationId: toMiniAppConversationId(appId),
        source: { kind: 'miniapp', appId },
        turnKey: `miniapp:${appId}`,
      };
    }

    if (
      Object.prototype.hasOwnProperty.call(this.state.details, id) ||
      this.state.board.miniapps.some((app) => app.id === id)
    ) {
      return {
        conversationId: toMiniAppConversationId(id),
        source: { kind: 'miniapp', appId: id },
        turnKey: `miniapp:${id}`,
      };
    }

    throw new HttpError(404, 'NOT_FOUND', `Conversation "${id}" was not found.`);
  }

  private getOrCreateQueueRecord(conversationId: ConversationId): PersistedConversationQueue {
    let record = this.state.queues[conversationId];
    if (!record) {
      record = { revisionSeq: 0, messages: [] };
      this.state.queues[conversationId] = record;
    }
    return record;
  }

  private toConversationQueue(conversationId: ConversationId): ConversationQueue {
    const record = this.getOrCreateQueueRecord(conversationId);
    return {
      conversationId,
      revision: `qrev-${record.revisionSeq}`,
      messages: record.messages.map((msg) => ({
        ...msg,
        attachments: msg.attachments.map((a) => ({ ...a })),
        folders: msg.folders.map((f) => ({ ...f })),
      })),
    };
  }

  private emitQueueChanged(conversationId: ConversationId): ConversationQueue {
    const snapshot = this.toConversationQueue(conversationId);
    this.queueEvents.emit(snapshot);
    return snapshot;
  }

  private getActiveRuntimeSessionForConversation(source: Conversation): {
    readonly sessionId: string;
    readonly agentName: string;
  } | undefined {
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

  private async syncQueueFromLiveRuntime(
    conversationId: ConversationId,
    runtimeSessionId: string,
  ): Promise<ConversationQueue> {
    if (!this.runtimeHost) {
      return this.toConversationQueue(conversationId);
    }
    const live = await this.runtimeHost.cliService.listQueueMessages({ id: runtimeSessionId });
    const liveItems = live.items ?? [];
    const record = this.getOrCreateQueueRecord(conversationId);
    const existingById = new Map(record.messages.map((m) => [m.id, m]));

    const nextMessages: QueuedMessage[] = liveItems
      .filter((item): item is typeof item & { itemId: string } => typeof item.itemId === 'string' && item.itemId.length > 0)
      .map((item) => {
        const preserved = existingById.get(item.itemId);
        if (preserved) {
          return preserved;
        }
        const enqueuedAt =
          typeof item.createdAt === 'number' && item.createdAt > 0
            ? new Date(item.createdAt).toISOString()
            : new Date().toISOString();
        return {
          id: item.itemId,
          enqueuedAt,
          text: item.content ?? '',
          attachments: [],
          folders: [],
        };
      });

    const changed =
      nextMessages.length !== record.messages.length ||
      nextMessages.some((msg, idx) => msg.id !== record.messages[idx]?.id || msg.text !== record.messages[idx]?.text);

    if (changed) {
      record.messages = nextMessages;
      record.revisionSeq += 1;
      this.persistState();
      return this.emitQueueChanged(conversationId);
    }
    return this.toConversationQueue(conversationId);
  }

  private recordRequestDedupe(
    conversationId: ConversationId,
    requestId: string,
    fingerprint: string,
    result: SendConversationResult,
  ): void {
    let map = this.requestDedupe.get(conversationId);
    if (!map) {
      map = new Map();
      this.requestDedupe.set(conversationId, map);
    }
    map.set(requestId, { fingerprint, result });
    if (map.size > MAX_REQUEST_DEDUPE_PER_CONVERSATION) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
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

  private isConversationBusy(turnKey: string): boolean {
    return this.activeTurnControllers.has(turnKey);
  }

  private currentSegmentId(source: Conversation): string {
    if (source.kind === 'bunny') return this.state.bunny.segmentId;
    return this.ensureMiniAppDetail(source.appId).segmentId;
  }

  private async withConversationLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.conversationLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate, () => gate);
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

  private async abortAndAwaitActiveTurn(turnKey: string, sessionIdToAbort?: string): Promise<void> {
    const controller = this.activeTurnControllers.get(turnKey);
    if (controller) {
      controller.abort();
    }
    if (sessionIdToAbort && this.runtimeHost) {
      await this.runtimeHost.cliService
        .abortSession({ id: sessionIdToAbort })
        .catch(() => undefined);
    }
    const activePromise = this.activeTurnPromisesByKey.get(turnKey);
    if (activePromise) {
      await activePromise.catch(() => undefined);
    }
  }

  private ensureMiniAppPresentForChat(appId: string): DetailState {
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
    this.miniAppGateway.clearDraft(appId);
    if (this.state.miniAppDrafts[appId] !== undefined) {
      delete this.state.miniAppDrafts[appId];
    }
    return detail;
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
    } = input;

    let expectedSegmentId: string;
    if (source.kind === 'bunny') {
      expectedSegmentId = this.state.bunny.segmentId;
    } else {
      expectedSegmentId = this.ensureMiniAppPresentForChat(source.appId).segmentId;
    }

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
    this.activeTurnControllers.set(turnKey, controller);
    this.activeTurnSteers.set(turnKey, []);

    let completedNaturally = false;
    const runPromise = this.executeConversationTurn({
      source,
      turnKey,
      text,
      legacyAttachments,
      resolvedAttachments,
      folders,
      expectedSegmentId,
      signal: controller.signal,
    })
      .then((finishedOk) => {
        completedNaturally = finishedOk;
      })
      .catch((error) => {
        if (controller.signal.aborted || this.currentSegmentId(source) !== expectedSegmentId) {
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        this.appendConversationMessage(source, {
          id: `msg-n-${randomUUID().slice(0, 8)}`,
          at: new Date().toISOString(),
          kind: 'notice',
          tone: 'error',
          text: source.kind === 'bunny' ? `处理遇到问题：${message}` : `施工处理遇到问题：${message}`,
        });
        this.setConversationStatus(source, FAILED_STATUS);
      })
      .finally(() => {
        if (this.activeTurnControllers.get(turnKey) === controller) {
          this.activeTurnControllers.delete(turnKey);
        }
        if (this.activeTurnPromisesByKey.get(turnKey) === runPromise) {
          this.activeTurnPromisesByKey.delete(turnKey);
        }
        this.activeTurnSteers.delete(turnKey);

        if (
          completedNaturally &&
          !this.closed &&
          !controller.signal.aborted &&
          this.currentSegmentId(source) === expectedSegmentId
        ) {
          const drainPromise = this.drainNextQueuedMessage(conversationId, source, turnKey).finally(
            () => {
              this.pendingDrainPromises.delete(drainPromise);
            },
          );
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
    if (this.closed) return;
    await this.withConversationLock(turnKey, async () => {
      if (this.closed || this.isConversationBusy(turnKey)) return;
      if (this.state.cards.some((c) => c.state === 'pending')) return;

      const runtimeSession = this.getActiveRuntimeSessionForConversation(source);
      if (runtimeSession && this.settings.hasConfiguredLiveProvider()) {
        // Live runtime owns automatic queue dispatch; sync our projected snapshot.
        await this.syncQueueFromLiveRuntime(conversationId, runtimeSession.sessionId).catch(
          () => undefined,
        );
        return;
      }

      const queue = this.getOrCreateQueueRecord(conversationId);
      if (queue.messages.length === 0) return;

      const next = queue.messages.shift()!;
      queue.revisionSeq += 1;
      this.persistState();
      this.emitQueueChanged(conversationId);

      try {
        this.assertFoldersAuthorized(next.folders);
        const resolved = this.attachments.resolveOwned(next.attachments);
        this.startConversationTurnLocked({
          conversationId,
          source,
          turnKey,
          text: next.text,
          attachmentRefs: resolved.map((r) => r.ref),
          legacyAttachments: toLegacyAttachments(resolved.map((r) => r.ref)),
          resolvedAttachments: resolved,
          folders: next.folders,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.appendConversationMessage(source, {
          id: `msg-n-${randomUUID().slice(0, 8)}`,
          at: new Date().toISOString(),
          kind: 'notice',
          tone: 'error',
          text: `排队消息无法发送：${message}`,
        });
      }
    });
  }

  async submitWish(wish: Wish): Promise<void> {
    this.assertFoldersAuthorized(wish.folders);
    const resolvedAttachments = this.attachments.tryResolveLegacy(wish.attachments);
    const source: Conversation = { kind: 'bunny' };
    const turnKey = BUNNY_CONVERSATION_ID;

    await this.withConversationLock(turnKey, async () => {
      if (this.isConversationBusy(turnKey)) {
        throw new HttpError(
          409,
          'CONVERSATION_BUSY',
          'Bunny is currently running; use steer or enqueue instead of aborting the active turn.',
        );
      }
      this.startConversationTurnLocked({
        conversationId: BUNNY_CONVERSATION_ID,
        source,
        turnKey,
        text: wish.text,
        attachmentRefs: resolvedAttachments.map((r) => r.ref),
        legacyAttachments: wish.attachments,
        resolvedAttachments,
        folders: wish.folders,
      });
    });
  }

  async chatMiniApp(appId: string, wish: Wish): Promise<void> {
    this.assertFoldersAuthorized(wish.folders);
    const resolvedAttachments = this.attachments.tryResolveLegacy(wish.attachments);
    const source: Conversation = { kind: 'miniapp', appId };
    const conversationId = toMiniAppConversationId(appId);
    const turnKey = `miniapp:${appId}`;

    await this.withConversationLock(turnKey, async () => {
      if (this.isConversationBusy(turnKey)) {
        throw new HttpError(
          409,
          'CONVERSATION_BUSY',
          `MiniApp "${appId}" conversation is currently running; use steer or enqueue instead.`,
        );
      }
      this.startConversationTurnLocked({
        conversationId,
        source,
        turnKey,
        text: wish.text,
        attachmentRefs: resolvedAttachments.map((r) => r.ref),
        legacyAttachments: wish.attachments,
        resolvedAttachments,
        folders: wish.folders,
      });
    });
  }

  async sendConversationMessage(
    rawConversationId: string,
    input: SendConversationInput,
  ): Promise<SendConversationResult> {
    const { conversationId, source, turnKey } = this.resolvePublicConversation(rawConversationId);
    const deliveryMode = input.deliveryMode ?? 'send';
    const fingerprint = JSON.stringify({
      deliveryMode,
      text: input.text,
      attachments: input.attachments.map((a) => a.id),
      folders: input.folders.map((f) => f.id),
    });

    const cachedBeforeLock = this.lookupRequestDedupe(conversationId, input.requestId, fingerprint);
    if (cachedBeforeLock) return cachedBeforeLock;

    this.assertFoldersAuthorized(input.folders);
    const resolvedAttachments = this.attachments.resolveOwned(input.attachments);
    const authoritativeRefs = resolvedAttachments.map((r) => r.ref);
    const legacyAttachments = toLegacyAttachments(authoritativeRefs);
    const upstreamAttachments: AttachmentInput[] = resolvedAttachments.map((r) => r.upstream);

    return this.withConversationLock(turnKey, async () => {
      const cached = this.lookupRequestDedupe(conversationId, input.requestId, fingerprint);
      if (cached) return cached;

      const busy = this.isConversationBusy(turnKey);

      if (deliveryMode === 'send') {
        if (busy) {
          throw new HttpError(
            409,
            'CONVERSATION_BUSY',
            'Conversation is currently busy; plain send will not abort or silently convert.',
          );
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
        });
        const result: SendConversationResult = {
          deliveryMode: 'send',
          requestId: input.requestId,
        };
        this.recordRequestDedupe(conversationId, input.requestId, fingerprint, result);
        return result;
      }

      if (deliveryMode === 'steer') {
        if (!busy) {
          this.startConversationTurnLocked({
            conversationId,
            source,
            turnKey,
            text: input.text,
            attachmentRefs: authoritativeRefs,
            legacyAttachments,
            resolvedAttachments,
            folders: input.folders,
          });
          const result: SendConversationResult = {
            deliveryMode: 'steer',
            requestId: input.requestId,
          };
          this.recordRequestDedupe(conversationId, input.requestId, fingerprint, result);
          return result;
        }

        const runtimeSession = this.getActiveRuntimeSessionForConversation(source);
        if (runtimeSession && this.runtimeHost && this.settings.hasConfiguredLiveProvider()) {
          const promptContent = formatWishPrompt(
            input.text,
            input.folders,
            (id) => this.resolveAuthorizedFolderPath(id),
          );
          const steerAttachments = resolvedAttachments.map((item) => ({
            type: item.ref.kind === 'image' ? 'image' : 'file',
            filePath: item.filePath,
            fileName: item.ref.name,
            mimeType: item.ref.mimeType,
            sizeBytes: item.ref.sizeBytes,
          }));
          const steerReceipt = await this.runtimeHost.cliService.steer({
            sessionId: runtimeSession.sessionId,
            source: 'api',
            message: {
              content: promptContent,
              ...(steerAttachments.length > 0 ? { attachments: steerAttachments } : {}),
            },
            producerId: 'tiny-bunny',
            idempotencyKey: input.requestId,
            raceFallback: 'queue',
          });

          if (steerReceipt.mode === 'queued') {
            const queuedMsg: QueuedMessage = {
              id: steerReceipt.queue.itemId,
              enqueuedAt: new Date().toISOString(),
              text: input.text,
              attachments: authoritativeRefs,
              folders: input.folders.map((f) => ({ ...f })),
            };
            const queue = this.getOrCreateQueueRecord(conversationId);
            if (!queue.messages.some((m) => m.id === queuedMsg.id)) {
              queue.messages.push(queuedMsg);
              queue.revisionSeq += 1;
              this.persistState();
              this.emitQueueChanged(conversationId);
            }
            const result: SendConversationResult = {
              deliveryMode: 'enqueue',
              requestId: input.requestId,
              message: queuedMsg,
            };
            this.recordRequestDedupe(conversationId, input.requestId, fingerprint, result);
            return result;
          }

          this.appendConversationMessage(source, {
            id: `msg-u-${randomUUID().slice(0, 8)}`,
            at: new Date().toISOString(),
            kind: 'user',
            text: input.text,
            attachments: legacyAttachments,
            ...(authoritativeRefs.length > 0 ? { attachmentRefs: authoritativeRefs } : {}),
            folders: input.folders.map((f) => ({ ...f })),
          });
          const result: SendConversationResult = {
            deliveryMode: 'steer',
            requestId: input.requestId,
          };
          this.recordRequestDedupe(conversationId, input.requestId, fingerprint, result);
          return result;
        }

        // Offline non-destructive steer: inject into running turn without aborting it.
        if (source.kind === 'miniapp') {
          this.ensureMiniAppPresentForChat(source.appId);
        }
        this.appendConversationMessage(source, {
          id: `msg-u-${randomUUID().slice(0, 8)}`,
          at: new Date().toISOString(),
          kind: 'user',
          text: input.text,
          attachments: legacyAttachments,
          ...(authoritativeRefs.length > 0 ? { attachmentRefs: authoritativeRefs } : {}),
          folders: input.folders.map((f) => ({ ...f })),
        });
        const pendingSteers = this.activeTurnSteers.get(turnKey);
        if (pendingSteers) {
          pendingSteers.push(input.text);
        }
        const result: SendConversationResult = {
          deliveryMode: 'steer',
          requestId: input.requestId,
        };
        this.recordRequestDedupe(conversationId, input.requestId, fingerprint, result);
        return result;
      }

      // deliveryMode === 'enqueue'
      let itemId = `q-${randomUUID().slice(0, 8)}`;
      const runtimeSession = this.getActiveRuntimeSessionForConversation(source);
      if (runtimeSession && this.runtimeHost && this.settings.hasConfiguredLiveProvider()) {
        const promptContent = formatWishPrompt(
          input.text,
          input.folders,
          (id) => this.resolveAuthorizedFolderPath(id),
        );
        const enq = await this.runtimeHost.cliService.enqueueMessage({
          id: runtimeSession.sessionId,
          content: promptContent,
          ...(upstreamAttachments.length > 0 ? { attachments: upstreamAttachments } : {}),
          clientRequestId: input.requestId,
        });
        if (enq.itemId) {
          itemId = enq.itemId;
        }
      }

      const queuedMsg: QueuedMessage = {
        id: itemId,
        enqueuedAt: new Date().toISOString(),
        text: input.text,
        attachments: authoritativeRefs,
        folders: input.folders.map((f) => ({ ...f })),
      };
      const queue = this.getOrCreateQueueRecord(conversationId);
      queue.messages.push(queuedMsg);
      queue.revisionSeq += 1;
      this.persistState();
      this.emitQueueChanged(conversationId);

      const result: SendConversationResult = {
        deliveryMode: 'enqueue',
        requestId: input.requestId,
        message: queuedMsg,
      };
      this.recordRequestDedupe(conversationId, input.requestId, fingerprint, result);
      return result;
    });
  }

  async listConversationQueue(rawConversationId: string): Promise<ConversationQueue> {
    const { conversationId, source } = this.resolvePublicConversation(rawConversationId);
    const runtimeSession = this.getActiveRuntimeSessionForConversation(source);
    if (runtimeSession && this.runtimeHost && this.settings.hasConfiguredLiveProvider()) {
      return this.syncQueueFromLiveRuntime(conversationId, runtimeSession.sessionId).catch(() =>
        this.toConversationQueue(conversationId),
      );
    }
    return this.toConversationQueue(conversationId);
  }

  attachQueueSseClient(
    rawConversationId: string,
    res: ServerResponse,
    afterCursor?: Cursor,
  ): () => void {
    const { conversationId } = this.resolvePublicConversation(rawConversationId);
    return this.queueEvents.attachSseClient(conversationId, res, afterCursor);
  }

  async updateQueuedMessage(
    rawConversationId: string,
    messageId: string,
    input: UpdateQueuedMessageInput,
  ): Promise<ConversationQueue> {
    const { conversationId, source, turnKey } = this.resolvePublicConversation(rawConversationId);
    this.assertFoldersAuthorized(input.content.folders);
    const resolvedAttachments = this.attachments.resolveOwned(input.content.attachments);
    const authoritativeRefs = resolvedAttachments.map((r) => r.ref);
    const upstreamAttachments: AttachmentInput[] = resolvedAttachments.map((r) => r.upstream);

    return this.withConversationLock(turnKey, async () => {
      const queue = this.getOrCreateQueueRecord(conversationId);
      const currentRevision = `qrev-${queue.revisionSeq}`;
      if (input.expectedRevision !== currentRevision) {
        throw new HttpError(
          409,
          'QUEUE_REVISION_CONFLICT',
          `Queue revision mismatch: expected "${input.expectedRevision}", current is "${currentRevision}".`,
        );
      }
      const idx = queue.messages.findIndex((m) => m.id === messageId);
      if (idx < 0) {
        throw new HttpError(404, 'NOT_FOUND', `Queued message "${messageId}" was not found.`);
      }

      const runtimeSession = this.getActiveRuntimeSessionForConversation(source);
      if (runtimeSession && this.runtimeHost && this.settings.hasConfiguredLiveProvider()) {
        const promptContent = formatWishPrompt(
          input.content.text,
          input.content.folders,
          (id) => this.resolveAuthorizedFolderPath(id),
        );
        await this.runtimeHost.cliService.updateQueueItem({
          id: runtimeSession.sessionId,
          itemId: messageId,
          content: promptContent,
          attachments: upstreamAttachments,
        });
      }

      queue.messages[idx] = {
        ...queue.messages[idx],
        text: input.content.text,
        attachments: authoritativeRefs,
        folders: input.content.folders.map((f) => ({ ...f })),
      };
      queue.revisionSeq += 1;
      this.persistState();
      return this.emitQueueChanged(conversationId);
    });
  }

  async reorderQueuedMessages(
    rawConversationId: string,
    input: ReorderQueuedMessagesInput,
  ): Promise<ConversationQueue> {
    const { conversationId, source, turnKey } = this.resolvePublicConversation(rawConversationId);

    return this.withConversationLock(turnKey, async () => {
      const queue = this.getOrCreateQueueRecord(conversationId);
      const currentRevision = `qrev-${queue.revisionSeq}`;
      if (input.expectedRevision !== currentRevision) {
        throw new HttpError(
          409,
          'QUEUE_REVISION_CONFLICT',
          `Queue revision mismatch: expected "${input.expectedRevision}", current is "${currentRevision}".`,
        );
      }
      const byId = new Map(queue.messages.map((m) => [m.id, m]));
      if (
        input.messageIds.length !== queue.messages.length ||
        input.messageIds.some((id) => !byId.has(id))
      ) {
        throw new HttpError(
          409,
          'QUEUE_STALE_MEMBERSHIP',
          'messageIds must be a complete permutation of currently pending queued message IDs.',
        );
      }

      const runtimeSession = this.getActiveRuntimeSessionForConversation(source);
      if (runtimeSession && this.runtimeHost && this.settings.hasConfiguredLiveProvider()) {
        await this.runtimeHost.cliService.reorderQueue({
          id: runtimeSession.sessionId,
          itemIds: [...input.messageIds],
        });
      }

      queue.messages = input.messageIds.map((id) => byId.get(id)!);
      queue.revisionSeq += 1;
      this.persistState();
      return this.emitQueueChanged(conversationId);
    });
  }

  async deleteQueuedMessage(
    rawConversationId: string,
    messageId: string,
    input: DeleteQueuedMessageInput,
  ): Promise<ConversationQueue> {
    const { conversationId, source, turnKey } = this.resolvePublicConversation(rawConversationId);

    return this.withConversationLock(turnKey, async () => {
      const queue = this.getOrCreateQueueRecord(conversationId);
      const currentRevision = `qrev-${queue.revisionSeq}`;
      if (input.expectedRevision !== currentRevision) {
        throw new HttpError(
          409,
          'QUEUE_REVISION_CONFLICT',
          `Queue revision mismatch: expected "${input.expectedRevision}", current is "${currentRevision}".`,
        );
      }
      const idx = queue.messages.findIndex((m) => m.id === messageId);
      if (idx < 0) {
        throw new HttpError(404, 'NOT_FOUND', `Queued message "${messageId}" was not found.`);
      }

      const runtimeSession = this.getActiveRuntimeSessionForConversation(source);
      if (runtimeSession && this.runtimeHost && this.settings.hasConfiguredLiveProvider()) {
        await this.runtimeHost.cliService.deleteQueueItem({
          id: runtimeSession.sessionId,
          itemId: messageId,
        });
      }

      queue.messages.splice(idx, 1);
      queue.revisionSeq += 1;
      this.persistState();
      return this.emitQueueChanged(conversationId);
    });
  }

  private async executeConversationTurn(input: {
    readonly source: Conversation;
    readonly turnKey: string;
    readonly text: string;
    readonly legacyAttachments: readonly Attachment[];
    readonly resolvedAttachments: readonly ResolvedAttachment[];
    readonly folders: readonly FolderRef[];
    readonly expectedSegmentId: string;
    readonly signal: AbortSignal;
  }): Promise<boolean> {
    const {
      source,
      turnKey,
      text,
      legacyAttachments,
      resolvedAttachments,
      folders,
      expectedSegmentId,
      signal,
    } = input;

    const isStillCurrent = (): boolean =>
      !signal.aborted && this.currentSegmentId(source) === expectedSegmentId;

    if (!isStillCurrent()) return false;
    this.setConversationStatus(source, WORKING_STATUS);

    const segmentId = expectedSegmentId;
    const resolvedIds = new Set(resolvedAttachments.map((r) => r.ref.id));
    const unresolvedLegacy = legacyAttachments.filter((a) => !resolvedIds.has(a.id));
    const upstreamAttachments: AttachmentInput[] = resolvedAttachments.map((r) => r.upstream);

    // Live runtime path for BOTH Bunny main conversation AND MiniApp dedicated hidden sessions.
    if (this.runtimeMode !== 'offline' && this.settings.hasConfiguredLiveProvider()) {
      const host = await this.ensureLiveRuntime();
      let targetSessionId: string | undefined;
      if (host && isStillCurrent()) {
        if (source.kind === 'bunny') {
          targetSessionId = this.bunnyMainSessionId;
        } else {
          const hidden = await this.ensureMiniAppHiddenRuntimeSession(source.appId, segmentId);
          targetSessionId = hidden?.runtimeSessionId;
        }
      }

      if (host && targetSessionId && isStillCurrent()) {
        const promptContent = formatWishPrompt(
          text,
          folders,
          (id) => this.settings.getFolderPath(id),
          unresolvedLegacy,
        );
        const opened = await host.cliService.sendMessage({
          id: targetSessionId,
          content: promptContent,
          ...(upstreamAttachments.length > 0 ? { attachments: upstreamAttachments } : {}),
          turnId: `${source.kind === 'bunny' ? 'wish' : 'miniapp'}-${randomUUID().slice(0, 8)}`,
        });
        if (!opened.ok) {
          throw new Error(`${opened.body.key}: ${opened.body.message}`);
        }
        const assistantId = `msg-a-${randomUUID().slice(0, 8)}`;
        let streamedText = '';
        let finalText = '';

        for await (const frame of opened.source) {
          if (!isStillCurrent()) break;
          const update = extractStreamFrameUpdate(frame);
          if (update.error) {
            throw new Error(update.error);
          }
          if (update.textDelta) {
            streamedText += update.textDelta;
            this.events.emit({
              type: 'message.delta',
              source,
              segmentId,
              messageId: assistantId,
              text: update.textDelta,
            });
          }
          if (update.finalAssistantText) {
            finalText = update.finalAssistantText;
          }
          if (update.done) break;
        }

        if (!isStillCurrent()) return false;

        const resolvedText = (finalText || streamedText).trim() || '已收到你的请求。';
        this.appendConversationMessage(source, {
          id: assistantId,
          at: new Date().toISOString(),
          kind: 'assistant',
          phase: 'final',
          text: resolvedText,
          artifacts: [],
        });

        if (source.kind === 'bunny') {
          await this.syncTasksFromLiveRuntime(host).catch(() => undefined);
        }
        if (!isStillCurrent()) return false;
        const hasOpenTasks =
          source.kind === 'bunny' &&
          this.state.board.tasks.some((t) => t.state === 'running' || t.state === 'queued');
        const hasPendingCards = this.state.cards.some((c) => c.state === 'pending');
        this.setConversationStatus(
          source,
          hasPendingCards ? WAITING_STATUS : hasOpenTasks ? BACKGROUND_STATUS : IDLE_STATUS,
        );
        return !hasPendingCards;
      }
    }

    // Offline graceful degradation path: streams realistic deltas + final reply with zero network dependency.
    const assistantId = `msg-a-${randomUUID().slice(0, 8)}`;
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

    const hasPendingCards = this.state.cards.some((c) => c.state === 'pending');
    this.setConversationStatus(source, hasPendingCards ? WAITING_STATUS : IDLE_STATUS);
    return !hasPendingCards;
  }

  private async clearUpstreamSessionQueue(sessionId: string): Promise<void> {
    if (this.runtimeLifecycleBridgeOverride?.clearSessionQueue) {
      await this.runtimeLifecycleBridgeOverride.clearSessionQueue(sessionId);
      return;
    }
    if (!this.runtimeHost) return;

    // Upstream `bunny_user_reset` leaves the session queue unpaused & intact (context-reset spec 3.3),
    // so explicitly clear any pending upstream items before committing a turned-over segment.
    for (let pass = 0; pass < 3; pass += 1) {
      const listed = await this.runtimeHost.cliService.listQueueMessages({ id: sessionId });
      const items = (listed.items ?? []).filter(
        (item): item is typeof item & { itemId: string } =>
          typeof item.itemId === 'string' && item.itemId.length > 0,
      );
      if (items.length === 0) return;

      for (const item of items) {
        try {
          await this.runtimeHost.cliService.deleteQueueItem({
            id: sessionId,
            itemId: item.itemId,
          });
        } catch (error) {
          const code = extractErrorCode(error).toLowerCase();
          if (
            code === 'not_found' ||
            code === 'queue_item_not_found' ||
            code === 'not_editable' ||
            code === 'queue_item_not_editable'
          ) {
            continue;
          }
          throw error;
        }
      }
    }
  }

  private async rollbackAppDetailsSync(host: TinyBunnyRuntimeHost, appId: string): Promise<void> {
    this.lastAppDetailsSyncFingerprint = undefined;
    try {
      await this.syncAppDetailsWithSettings(host);
    } catch (rollbackError) {
      const message = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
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
      ...(input.customInstructions ? { customInstructions: input.customInstructions } : {}),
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
    const { source, turnKey } = this.resolvePublicConversation(rawConversationId);
    return this.withConversationLock(turnKey, async () => {
      if (this.isConversationBusy(turnKey)) {
        return { status: 'failed', code: 'busy' };
      }

      const hasBridge = Boolean(this.runtimeLifecycleBridgeOverride?.requestCompaction);
      const runtimeSession = this.getActiveRuntimeSessionForConversation(source);

      if (hasBridge || this.runtimeHost) {
        const targetSessionId =
          runtimeSession?.sessionId ??
          (source.kind === 'bunny'
            ? this.bunnyMainSessionId ?? (hasBridge ? 'bunny' : undefined)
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
            ...(input.customInstructions ? { customInstructions: input.customInstructions } : {}),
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
            ...(res.tokensBefore !== undefined ? { beforeTokens: res.tokensBefore } : {}),
            ...(res.tokensAfter !== undefined ? { afterTokens: res.tokensAfter } : {}),
          };
        } catch (error) {
          const code = extractErrorCode(error);
          if (code === 'NOTHING_TO_COMPACT') {
            return { status: 'not-needed' };
          }
          if (code === 'local_session_busy' || code === 'BUSY') {
            return { status: 'failed', code: 'busy' };
          }
          if (error instanceof Error && error.message === 'RUNTIME_UNAVAILABLE') {
            return { status: 'failed', code: 'runtime-unavailable' };
          }
          return { status: 'failed', code: 'compaction-failed' };
        }
      }

      if (this.runtimeMode === 'live') {
        return { status: 'failed', code: 'runtime-unavailable' };
      }

      // Offline mode: compact in place without rotating segmentId or losing messages/tool evidence.
      const messages =
        source.kind === 'bunny'
          ? this.state.bunny.messages
          : this.ensureMiniAppDetail(source.appId).messages;
      if (messages.length === 0) {
        return { status: 'not-needed' };
      }
      const totalChars = messages.reduce((sum, msg) => {
        if ('text' in msg && typeof msg.text === 'string') return sum + msg.text.length;
        return sum + 32;
      }, 0);
      const beforeTokens = Math.max(64, Math.ceil(totalChars / 3));
      const afterTokens = Math.max(32, Math.floor(beforeTokens * 0.55));
      return { status: 'compacted', beforeTokens, afterTokens };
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
    const { conversationId, source } = this.resolvePublicConversation(rawConversationId);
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
    const { conversationId, source, turnKey } = this.resolvePublicConversation(rawConversationId);

    return this.withConversationLock(turnKey, async () => {
      const preservedSegmentId = this.currentSegmentId(source);
      const nowMs = Date.now();
      const receipt = this.pendingTurnOverConfirmations.get(input.confirmationId);

      if (!receipt || receipt.used || receipt.conversationId !== conversationId) {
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
        const hasBridge = Boolean(this.runtimeLifecycleBridgeOverride?.requestCompaction);
        if (this.runtimeMode === 'live' && !this.runtimeHost && !hasBridge) {
          return {
            status: 'failed',
            code: 'runtime-unavailable',
            preservedSegmentId,
          };
        }

        if (this.runtimeHost || hasBridge) {
          const targetSessionId = this.bunnyMainSessionId ?? (hasBridge ? 'bunny' : undefined);
          const targetAgentName = this.bunnyAgentName || 'bunny';
          if (!targetSessionId) {
            return {
              status: 'failed',
              code: 'runtime-unavailable',
              preservedSegmentId,
            };
          }
          try {
            const resetRes = await this.runRuntimeCompactionOrReset({
              sessionId: targetSessionId,
              agentName: targetAgentName,
              reason: BUNNY_CONTEXT_RESET_REASON,
            });
            if (!resetRes.success && resetRes.code !== 'NOTHING_TO_COMPACT') {
              return {
                status: 'failed',
                code: 'reset-failed',
                preservedSegmentId,
              };
            }
          } catch (error) {
            const code = extractErrorCode(error);
            if (code !== 'NOTHING_TO_COMPACT') {
              return {
                status: 'failed',
                code: 'reset-failed',
                preservedSegmentId,
              };
            }
          }

          try {
            await this.clearUpstreamSessionQueue(targetSessionId);
          } catch (queueClearError) {
            const message =
              queueClearError instanceof Error ? queueClearError.message : String(queueClearError);
            console.warn(
              `[tiny-bunny-core] Failed to clear upstream Bunny queue after context reset: ${message}`,
            );
          }
        }

        // Confirmed: archive pure history and commit next segment atomically.
        const messagesToArchive = [...this.state.bunny.messages];
        await this.history.archiveSegment(
          { kind: 'bunny' },
          preservedSegmentId,
          messagesToArchive,
        );

        const nextSeq = this.state.bunnySegmentSeq + 1;
        const nextSegmentId = `bunny-seg-${nextSeq}`;
        const hadQueued = (this.state.queues[BUNNY_CONVERSATION_ID]?.messages.length ?? 0) > 0;
        const nextQueues = { ...this.state.queues };
        if (hadQueued) {
          const prevQueue = nextQueues[BUNNY_CONVERSATION_ID]!;
          nextQueues[BUNNY_CONVERSATION_ID] = {
            revisionSeq: prevQueue.revisionSeq + 1,
            messages: [],
          };
        }
        const nextState: PersistedCoreState = {
          ...this.state,
          bunnySegmentSeq: nextSeq,
          queues: nextQueues,
          bunny: {
            conversationId: BUNNY_CONVERSATION_ID,
            source: { kind: 'bunny' },
            segmentId: nextSegmentId,
            status: { ...IDLE_STATUS },
            messages: [],
          },
        };
        writeJsonAtomic(this.statePath, nextState);
        this.state = nextState;
        if (hadQueued) {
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
          status: { ...IDLE_STATUS },
        });

        return {
          status: 'turned-over',
          previousSegmentId: preservedSegmentId,
          segmentId: nextSegmentId,
        };
      }

      // MiniApp detail confirmed turn-over
      const appId = source.appId;
      const detail = this.ensureMiniAppDetail(appId);
      const nextSeq = (this.state.miniAppSegmentSeq[appId] ?? 1) + 1;
      const nextSegmentId = `miniapp-${appId}-seg-${nextSeq}`;
      const nextPlugins: PluginSelection[] = detail.plugins.map((plugin) => ({
        ...plugin,
        active: plugin.own ? true : plugin.selected,
      }));

      const hasSessionBridge = Boolean(this.runtimeLifecycleBridgeOverride?.createHiddenSession);
      if (this.runtimeMode === 'live' && !this.runtimeHost && !hasSessionBridge) {
        return {
          status: 'failed',
          code: 'runtime-unavailable',
          preservedSegmentId,
        };
      }

      let rotatedHiddenSession: MiniAppHiddenRuntimeSession | undefined;
      if (this.runtimeHost) {
        const prevDetail = this.state.details[appId];
        let syncedStagedPlugins = false;
        try {
          // Temporarily compute staged plugins and rotate to a fresh hidden runtime session BEFORE committing.
          this.state.details[appId] = { ...detail, plugins: nextPlugins };
          await this.syncAppDetailsWithSettings(this.runtimeHost);
          syncedStagedPlugins = true;
        } catch {
          this.state.details[appId] = prevDetail;
          await this.rollbackAppDetailsSync(this.runtimeHost, appId);
          return {
            status: 'failed',
            code: 'reset-failed',
            preservedSegmentId,
          };
        } finally {
          this.state.details[appId] = prevDetail;
        }
        try {
          rotatedHiddenSession = await this.createFreshMiniAppHiddenSession(
            this.runtimeHost,
            appId,
            nextSegmentId,
          );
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
      } else if (hasSessionBridge) {
        try {
          const agentName = normalizeAppDetailAgentName(appId);
          const { workspaceDir } = this.resolveEffectiveChatWorkspace();
          const created = await this.runtimeLifecycleBridgeOverride!.createHiddenSession!({
            appId,
            agentName,
            workspaceDir,
          });
          if (!created.sessionId?.trim()) {
            return { status: 'failed', code: 'reset-failed', preservedSegmentId };
          }
          rotatedHiddenSession = {
            runtimeSessionId: created.sessionId.trim(),
            segmentId: nextSegmentId,
            agentName,
          };
        } catch {
          return {
            status: 'failed',
            code: 'reset-failed',
            preservedSegmentId,
          };
        }
      }

      await this.history.archiveSegment(
        { kind: 'miniapp', appId },
        preservedSegmentId,
        detail.messages,
      );

      const hadQueued = (this.state.queues[conversationId]?.messages.length ?? 0) > 0;
      const nextQueues = { ...this.state.queues };
      if (hadQueued) {
        const prevQueue = nextQueues[conversationId]!;
        nextQueues[conversationId] = {
          revisionSeq: prevQueue.revisionSeq + 1,
          messages: [],
        };
      }
      const nextState: PersistedCoreState = {
        ...this.state,
        queues: nextQueues,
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
      this.state = nextState;
      if (hadQueued) {
        this.emitQueueChanged(conversationId);
      }
      if (rotatedHiddenSession) {
        this.miniAppRuntimeSessions.set(appId, rotatedHiddenSession);
      } else {
        this.miniAppRuntimeSessions.delete(appId);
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
    });
  }

  async turnOverBunny(reason: 'manual' | 'automatic' = 'manual'): Promise<readonly HistoryEntry[]> {
    return this.withConversationLock('bunny', async () => {
      // Abort and drain any in-flight turn before archiving so Q&A never tears across segments.
      await this.abortAndAwaitActiveTurn('bunny', this.bunnyMainSessionId);

      // Confirm runtime context reset BEFORE switching segments when live runtime is active.
      const hasBridge = Boolean(this.runtimeLifecycleBridgeOverride?.requestCompaction);
      if ((this.runtimeHost && this.bunnyMainSessionId && this.bunnyAgentName) || hasBridge) {
        const targetSessionId = this.bunnyMainSessionId ?? 'bunny';
        const targetAgentName = this.bunnyAgentName || 'bunny';
        try {
          const resetRes = await this.runRuntimeCompactionOrReset({
            sessionId: targetSessionId,
            agentName: targetAgentName,
            reason: BUNNY_CONTEXT_RESET_REASON,
          });
          if (!resetRes.success && resetRes.code !== 'NOTHING_TO_COMPACT') {
            throw new HttpError(
              502,
              'RESET_FAILED',
              resetRes.error || 'Runtime did not confirm Bunny context reset.',
            );
          }
        } catch (error) {
          if (error instanceof HttpError) throw error;
          if (extractErrorCode(error) !== 'NOTHING_TO_COMPACT') {
            const message = error instanceof Error ? error.message : String(error);
            throw new HttpError(
              502,
              'RESET_FAILED',
              `Runtime failed to confirm Bunny context reset: ${message}`,
            );
          }
        }

        try {
          await this.clearUpstreamSessionQueue(targetSessionId);
        } catch (queueClearError) {
          const message =
            queueClearError instanceof Error ? queueClearError.message : String(queueClearError);
          console.warn(
            `[tiny-bunny-core] Failed to clear upstream Bunny queue after legacy turn-over: ${message}`,
          );
        }
      }

      const previousSegmentId = this.state.bunny.segmentId;
      const messagesToArchive = [...this.state.bunny.messages];
      const archived = await this.history.archiveSegment(
        { kind: 'bunny' },
        previousSegmentId,
        messagesToArchive,
      );

      const nextSeq = this.state.bunnySegmentSeq + 1;
      const nextSegmentId = `bunny-seg-${nextSeq}`;
      const hadQueued = (this.state.queues[BUNNY_CONVERSATION_ID]?.messages.length ?? 0) > 0;
      const nextQueues = { ...this.state.queues };
      if (hadQueued) {
        const prevQueue = nextQueues[BUNNY_CONVERSATION_ID]!;
        nextQueues[BUNNY_CONVERSATION_ID] = {
          revisionSeq: prevQueue.revisionSeq + 1,
          messages: [],
        };
      }
      const nextState: PersistedCoreState = {
        ...this.state,
        bunnySegmentSeq: nextSeq,
        queues: nextQueues,
        bunny: {
          conversationId: BUNNY_CONVERSATION_ID,
          source: { kind: 'bunny' },
          segmentId: nextSegmentId,
          status: { ...IDLE_STATUS },
          messages: [],
        },
      };

      // Persist durably BEFORE switching in-memory state and emitting segment.changed.
      writeJsonAtomic(this.statePath, nextState);
      this.state = nextState;
      if (hadQueued) {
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
        status: { ...IDLE_STATUS },
      });

      return archived;
    });
  }

  async turnOverMiniApp(
    appId: string,
    input: DetailTurnOver = {},
    reason: 'manual' | 'automatic' = 'manual',
  ): Promise<readonly HistoryEntry[]> {
    return this.withConversationLock(`miniapp:${appId}`, async () => {
      const existingRuntimeSessionId = this.miniAppRuntimeSessions.get(appId)?.runtimeSessionId;
      await this.abortAndAwaitActiveTurn(`miniapp:${appId}`, existingRuntimeSessionId);

      const detail = this.ensureMiniAppDetail(appId);
      const previousSegmentId = detail.segmentId;
      const nextSeq = (this.state.miniAppSegmentSeq[appId] ?? 1) + 1;
      const nextSegmentId = `miniapp-${appId}-seg-${nextSeq}`;

      let nextPlugins: PluginSelection[] = detail.plugins.map((p) => ({ ...p }));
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

      let rotatedHiddenSession: MiniAppHiddenRuntimeSession | undefined;
      if (this.runtimeHost) {
        const prevDetail = this.state.details[appId];
        let syncedStagedPlugins = false;
        try {
          this.state.details[appId] = { ...detail, plugins: nextPlugins };
          await this.syncAppDetailsWithSettings(this.runtimeHost);
          syncedStagedPlugins = true;
        } catch (syncError) {
          this.state.details[appId] = prevDetail;
          await this.rollbackAppDetailsSync(this.runtimeHost, appId);
          console.warn(
            `[tiny-bunny-core] Failed to sync staged app details for "${appId}" on legacy turn-over:`,
            syncError,
          );
        } finally {
          this.state.details[appId] = prevDetail;
        }
        if (this.miniAppRuntimeSessions.has(appId)) {
          try {
            rotatedHiddenSession = await this.createFreshMiniAppHiddenSession(
              this.runtimeHost,
              appId,
              nextSegmentId,
            );
          } catch (sessionError) {
            if (syncedStagedPlugins) {
              await this.rollbackAppDetailsSync(this.runtimeHost, appId);
            }
            throw sessionError;
          }
        }
      }

      const archived = await this.history.archiveSegment(
        { kind: 'miniapp', appId },
        previousSegmentId,
        detail.messages,
      );

      const nextState: PersistedCoreState = {
        ...this.state,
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
      this.state = nextState;
      if (rotatedHiddenSession) {
        this.miniAppRuntimeSessions.set(appId, rotatedHiddenSession);
      } else {
        this.miniAppRuntimeSessions.delete(appId);
      }

      this.events.emit({
        type: 'segment.changed',
        source: { kind: 'miniapp', appId },
        previousSegmentId,
        segmentId: nextSegmentId,
        reason,
      });
      this.events.emit({
        type: 'status.changed',
        source: { kind: 'miniapp', appId },
        status: { ...IDLE_STATUS },
      });

      return archived;
    });
  }

  updateMiniAppPlugins(appId: string, pluginIds: readonly string[]): void {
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
    this.state.details[appId] = {
      ...detail,
      plugins: updated,
    };
    this.persistState();
  }

  async openMiniApp(
    appId: string,
    options: { readonly signal?: AbortSignal; readonly fromPresenter?: boolean } = {},
  ): Promise<MiniAppOpenResponse> {
    const trimmedId = appId.trim();
    if (!trimmedId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'MiniApp appId must not be empty.');
    }
    const now = new Date().toISOString();

    if (this.runtimeMode === 'offline') {
      const existing = this.state.board.miniapps.find((item) => item.id === trimmedId);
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

    let launched;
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
        throw new HttpError(404, 'NOT_FOUND', `MiniApp "${trimmedId}" is not installed.`);
      }
      if (code === 'BUSY') {
        throw new HttpError(409, 'BUSY', `MiniApp "${trimmedId}" is currently busy: ${message}`);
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

    const localMeta = readLocalMiniAppManifestMetadata(this.dataDir).get(trimmedId);
    const existing = this.state.board.miniapps.find((item) => item.id === trimmedId);
    const displayName =
      launched.miniApp.displayName || localMeta?.displayName || existing?.name || trimmedId;

    const surfaceWindow = launched.launch.surfaceWindow ?? localMeta?.surfaceWindow;
    const agentAccess = launched.launch.agentAccess ?? localMeta?.agentAccess;
    const agentConcurrency = launched.launch.agentConcurrency ?? localMeta?.agentConcurrency;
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
      ...(agentAccess && agentAccess.length > 0 ? { agentAccess: [...agentAccess] } : {}),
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
      purpose: launched.miniApp.description || localMeta?.description || existing?.purpose || '',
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
  redeemMiniAppLaunch(appId: string, viewToken: string): MiniAppLaunchCoordinates {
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
    this.miniAppGateway.revokeApp(trimmedId);
    this.miniAppAgentGateway.cancelProcessRuns(trimmedId);
    this.activeMiniAppGenerations.delete(trimmedId);
    this.miniAppSurfaceWindows.delete(trimmedId);
    this.miniAppAgentAccess.delete(trimmedId);
    this.miniAppAgentConcurrency.delete(trimmedId);
    this.activeTurnControllers.get(`miniapp:${trimmedId}`)?.abort();

    let stoppedInRuntime = false;
    if (this.runtimeHost?.host.application?.miniApps) {
      try {
        await this.runtimeHost.host.application.miniApps.stop({ pluginId: trimmedId });
        stoppedInRuntime = true;
      } catch (error) {
        const code =
          error instanceof Error && 'code' in error
            ? String((error as Error & { code?: unknown }).code)
            : '';
        if (code !== 'NOT_FOUND' && code !== 'MINIAPP_NOT_ACCEPTED') {
          const message = error instanceof Error ? error.message : String(error);
          throw new HttpError(
            502,
            'MINIAPP_STOP_FAILED',
            `Failed to stop MiniApp "${trimmedId}": ${message}`,
          );
        }
      }
    }

    const existing = this.state.board.miniapps.find((item) => item.id === trimmedId);
    if (!existing && !stoppedInRuntime) {
      throw new HttpError(404, 'NOT_FOUND', `MiniApp "${trimmedId}" was not found.`);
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
        if (this.state.details[id]) return true;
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

  private resolveMiniAppAgentManifestMeta(appId: string): {
    readonly agentAccess?: readonly MiniAppAgentAccessScope[];
    readonly agentConcurrency?: number;
  } | undefined {
    const cachedAccess = this.miniAppAgentAccess.get(appId);
    const cachedConcurrency = this.miniAppAgentConcurrency.get(appId);
    if (cachedAccess !== undefined || cachedConcurrency !== undefined) {
      return {
        ...(cachedAccess ? { agentAccess: cachedAccess } : {}),
        ...(cachedConcurrency !== undefined ? { agentConcurrency: cachedConcurrency } : {}),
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
    const settings = this.settings.getSettings();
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
    const defaultRoleRef = roles.detail.inheritWorker ? roles.worker : roles.detail.model;
    const ensureInCatalog = (ref: { providerId: string; modelId: string }): MiniAppAgentModelSelection => {
      if (!models.some((m) => m.providerId === ref.providerId && m.modelId === ref.modelId)) {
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
    const hostRoleRef =
      input.hostSessionId &&
      (input.hostSessionId === 'bunny' || input.hostSessionId === this.bunnyMainSessionId)
        ? roles.bunny
        : defaultRoleRef;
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
    const appRecord = this.state.board.miniapps.find((a) => a.id === input.appId);
    const localMeta = readLocalMiniAppManifestMetadata(this.dataDir).get(input.appId);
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

  private lastAssistantTextOf(messages: readonly ChatMessage[]): string | undefined {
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
    if (this.defaultWorkspaceDir?.trim()) {
      return { workspaceDir: this.defaultWorkspaceDir.trim(), isDefaultWorkspace: false };
    }
    const granted = this.settings.getSettings().files.folders;
    for (const grant of granted) {
      const resolved = this.settings.getFolderPath(grant.folder.id);
      if (resolved?.trim()) {
        return { workspaceDir: resolved.trim(), isDefaultWorkspace: false };
      }
    }
    const fallback = path.join(this.dataDir, 'workspace');
    mkdirSync(fallback, { recursive: true });
    return { workspaceDir: fallback, isDefaultWorkspace: true };
  }

  private listVisibleUserSessions(): readonly MiniAppAgentSessionInfo[] {
    const roles = this.settings.getSettings().models.roles;
    const { workspaceDir, isDefaultWorkspace } = this.resolveEffectiveChatWorkspace();
    const sessions: MiniAppAgentSessionInfo[] = [];

    const bunnySessionId = this.bunnyMainSessionId || 'bunny';
    const bunnyLastAssistant = this.lastAssistantTextOf(this.state.bunny.messages);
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
      ...(bunnyLastAssistant !== undefined ? { lastAssistantText: bunnyLastAssistant } : {}),
    });

    const detailModelRef = roles.detail.inheritWorker ? roles.worker : roles.detail.model;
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
        ...(lastAssistant !== undefined ? { lastAssistantText: lastAssistant } : {}),
      });
    }

    return sessions;
  }

  private findVisibleUserSessionById(sessionId: string): MiniAppAgentSessionInfo | undefined {
    const trimmed = sessionId.trim();
    if (!trimmed || this.miniAppAgentGateway.isHiddenSession(trimmed)) return undefined;
    return this.listVisibleUserSessions().find((s) => s.sessionId === trimmed);
  }

  private resolveCurrentHostSessionInfo(input: {
    readonly appId: string;
    readonly hostSessionId?: string;
    readonly inChat?: boolean;
  }): MiniAppAgentSessionInfo | undefined {
    if (input.inChat !== true) return undefined;
    const all = this.listVisibleUserSessions();
    if (input.hostSessionId?.trim()) {
      const exact = all.find((s) => s.sessionId === input.hostSessionId!.trim());
      if (exact) return exact;
    }
    const detail = this.state.details[input.appId];
    if (detail) {
      const detailMatch = all.find((s) => s.sessionId === detail.sessionId);
      if (detailMatch) return detailMatch;
    }
    return all[0];
  }

  private buildLiveMiniAppAgentExecutor(): MiniAppAgentTurnExecutor | undefined {
    if (
      !this.runtimeHost ||
      this.runtimeMode === 'offline' ||
      !this.settings.hasConfiguredLiveProvider() ||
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

        const effectiveModel = this.settings.resolveRunnableModelRef(input.model);
        await host.cliService
          .selectModel({
            providerId: this.settings.toRuntimeProviderId(effectiveModel.providerId),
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
                .abortSession({ id: runtimeSessionId })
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
        const iterator: AsyncIterator<SessionStreamFrameView> | Iterator<SessionStreamFrameView> =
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

            const step = await Promise.race([Promise.resolve(iterator.next()), abortPromise]);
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
    query: { readonly generation?: string; readonly hostSessionId?: string; readonly inChat?: boolean },
  ): MiniAppAgentModels {
    return this.miniAppAgentGateway.models({
      appId,
      caller: 'page',
      ...query,
    });
  }

  handleMiniAppAgentAgents(
    appId: string,
    query: { readonly generation?: string; readonly hostSessionId?: string; readonly inChat?: boolean },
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
      ...(body.hostSessionId !== undefined ? { hostSessionId: body.hostSessionId } : {}),
      ...(body.inChat !== undefined ? { inChat: body.inChat } : {}),
    });
  }

  handleMiniAppAgentOpen(appId: string, body: MiniAppAgentOpenGatewayRequest): void {
    this.miniAppAgentGateway.open({
      appId,
      caller: 'page',
      sessionId: body.sessionId,
      ...(body.generation !== undefined ? { generation: body.generation } : {}),
      ...(body.hostSessionId !== undefined ? { hostSessionId: body.hostSessionId } : {}),
      ...(body.inChat !== undefined ? { inChat: body.inChat } : {}),
    });
  }

  handleMiniAppAgentReply(appId: string, body: MiniAppAgentReplyGatewayRequest): void {
    this.miniAppAgentGateway.reply({
      appId,
      caller: 'page',
      sessionId: body.sessionId,
      requestId: body.requestId,
      decision: body.decision,
      ...(body.generation !== undefined ? { generation: body.generation } : {}),
    });
  }

  handleMiniAppAgentCancel(appId: string, body: MiniAppAgentCancelGatewayRequest): void {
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
      ...(body.hostSessionId !== undefined ? { hostSessionId: body.hostSessionId } : {}),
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
      ...(body.requestId !== undefined ? { cancelRequestId: body.requestId } : {}),
      hasEventListener: body.hasEventListener ?? Boolean(options.onEvent),
      ...(body.generation !== undefined ? { generation: body.generation } : {}),
      ...(body.hostSessionId !== undefined ? { hostSessionId: body.hostSessionId } : {}),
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
    query: { readonly generation?: string; readonly hostSessionId?: string; readonly inChat?: boolean },
  ): MiniAppAgentSessionsResult {
    return this.miniAppAgentGateway.sessions({
      appId,
      caller: 'page',
      ...query,
    });
  }

  /**
   * Stops ONLY the active turn in the target conversation.
   * Leaves other conversations, background tasks, and pending queues untouched.
   */
  async stopCurrent(rawConversationId: string): Promise<void> {
    const { source, turnKey } = this.resolvePublicConversation(rawConversationId);
    const runtimeSession = this.getActiveRuntimeSessionForConversation(source);
    await this.abortAndAwaitActiveTurn(turnKey, runtimeSession?.sessionId);
    this.setConversationStatus(source, STOPPED_STATUS);
  }

  /**
   * Stops ONLY the specified background task.
   * Leaves other tasks, active conversation turns, and pending queues untouched.
   */
  async stopTask(taskId: string): Promise<void> {
    const idx = this.state.board.tasks.findIndex((t) => t.id === taskId);
    if (idx < 0) {
      throw new HttpError(404, 'NOT_FOUND', `Task "${taskId}" was not found.`);
    }
    const task = this.state.board.tasks[idx];
    if (task.state === 'running' || task.state === 'queued' || task.state === 'waiting') {
      if (this.runtimeHost && task.sessionId) {
        await this.runtimeHost.cliService
          .abortSession({ id: task.sessionId })
          .catch(() => undefined);
      }
      const stopped: Task = {
        ...task,
        state: 'stopped',
        label: '已按你的要求停下',
        updatedAt: new Date().toISOString(),
      };
      this.state.board.tasks[idx] = stopped;
      this.persistState();
      this.events.emit({ type: 'task.changed', task: stopped });

      if (this.state.bunny.status.state === 'background') {
        const hasOtherOpenTasks = this.state.board.tasks.some(
          (t) => t.state === 'running' || t.state === 'queued',
        );
        if (!hasOtherOpenTasks) {
          this.refreshBunnyStatusAfterCardChange();
        }
      }
    }
  }

  /**
   * Stops all running conversation turns and background tasks.
   * Never deletes pending conversation queue entries.
   */
  async stopAll(): Promise<void> {
    const controllers = [...this.activeTurnControllers.values()];
    for (const controller of controllers) {
      controller.abort();
    }

    if (this.runtimeHost) {
      if (this.bunnyMainSessionId) {
        await this.runtimeHost.cliService
          .abortSession({ id: this.bunnyMainSessionId })
          .catch(() => undefined);
      }
      for (const binding of this.miniAppRuntimeSessions.values()) {
        await this.runtimeHost.cliService
          .abortSession({ id: binding.runtimeSessionId })
          .catch(() => undefined);
      }
    }

    await Promise.allSettled([...this.activeTurnPromises]);
    this.activeTurnControllers.clear();

    const now = new Date().toISOString();
    for (let i = 0; i < this.state.board.tasks.length; i += 1) {
      const task = this.state.board.tasks[i];
      if (task.state === 'running' || task.state === 'queued' || task.state === 'waiting') {
        if (this.runtimeHost && task.sessionId) {
          await this.runtimeHost.cliService
            .abortSession({ id: task.sessionId })
            .catch(() => undefined);
        }
        const stopped: Task = {
          ...task,
          state: 'stopped',
          label: '已按你的要求停下',
          updatedAt: now,
        };
        this.state.board.tasks[i] = stopped;
        this.events.emit({ type: 'task.changed', task: stopped });
      }
    }

    this.setConversationStatus({ kind: 'bunny' }, STOPPED_STATUS);
    for (const appId of Object.keys(this.state.details)) {
      const detail = this.state.details[appId];
      if (detail.status.state === 'working' || detail.status.state === 'waiting') {
        this.setConversationStatus({ kind: 'miniapp', appId }, STOPPED_STATUS);
      }
    }
  }

  private getActiveReplyBridge(): RuntimeReplyBridge | undefined {
    return this.runtimeReplyBridgeOverride ?? this.runtimeHost?.cliService;
  }

  async replyPermission(cardId: string, response: PermissionResponse): Promise<void> {
    const idx = this.state.cards.findIndex((c) => c.id === cardId && c.kind === 'permission');
    if (idx < 0) {
      throw new HttpError(404, 'NOT_FOUND', `Permission request "${cardId}" was not found.`);
    }
    const card = this.state.cards[idx];
    if (card.kind !== 'permission') {
      throw new HttpError(400, 'VALIDATION_ERROR', `Card "${cardId}" is not a permission card.`);
    }
    if (card.state !== 'pending') {
      throw new HttpError(409, 'CONFLICT', `Permission request "${cardId}" is already ${card.state}.`);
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
    const currentIdx = this.state.cards.findIndex((c) => c.id === cardId && c.kind === 'permission');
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
    this.refreshBunnyStatusAfterCardChange();
  }

  async answerQuestions(cardId: string, response: QuestionResponse): Promise<void> {
    const idx = this.state.cards.findIndex((c) => c.id === cardId && c.kind === 'question');
    if (idx < 0) {
      throw new HttpError(404, 'NOT_FOUND', `Question card "${cardId}" was not found.`);
    }
    const card = this.state.cards[idx];
    if (card.kind !== 'question') {
      throw new HttpError(400, 'VALIDATION_ERROR', `Card "${cardId}" is not a question card.`);
    }
    if (card.state !== 'pending') {
      throw new HttpError(409, 'CONFLICT', `Question card "${cardId}" is already ${card.state}.`);
    }

    // Verify required questions are answered.
    const answeredById = new Map(response.answers.map((a) => [a.questionId, a]));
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
      const runtimeAnswers: QuestionnaireReplyAnswer[] = response.answers.map((ans) => {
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
      });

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

    const currentIdx = this.state.cards.findIndex((c) => c.id === cardId && c.kind === 'question');
    if (currentIdx < 0) return;
    const currentCard = this.state.cards[currentIdx];
    if (currentCard.kind !== 'question') return;

    const resolved: InlineCard = {
      ...currentCard,
      state: 'answered',
      answers: response.answers.map((a) =>
        a.kind === 'multiple' ? { ...a, optionIds: [...a.optionIds] } : { ...a },
      ),
    };
    this.state.cards[currentIdx] = resolved;
    this.runtimeCardMeta.delete(cardId);
    this.persistState();
    this.events.emit({ type: 'card.changed', card: resolved });
    this.refreshBunnyStatusAfterCardChange();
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
    if (card.state === 'pending') {
      this.setConversationStatus({ kind: 'bunny' }, WAITING_STATUS);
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

  /** Waits for any in-flight turns and scheduled queue drains to settle (useful for deterministic tests and graceful drain). */
  async waitForIdle(): Promise<void> {
    while (this.activeTurnPromises.size > 0 || this.pendingDrainPromises.size > 0) {
      await Promise.allSettled([...this.activeTurnPromises, ...this.pendingDrainPromises]);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const controller of this.activeTurnControllers.values()) {
      controller.abort();
    }
    this.activeTurnControllers.clear();
    await Promise.allSettled([...this.activeTurnPromises, ...this.pendingDrainPromises]);

    // Wait for any in-flight runtime reload/init to settle before tearing down the event pump
    // and gateways so a finishing reload cannot restart the pump after shutdown.
    await Promise.allSettled([
      this.runtimeReloadChain,
      ...(this.runtimeInitPromise ? [this.runtimeInitPromise] : []),
    ]);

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
    this.miniAppRuntimeSessions.clear();
    this.pendingTurnOverConfirmations.clear();
    this.requestDedupe.clear();
    this.lastAppDetailsSyncFingerprint = undefined;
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
