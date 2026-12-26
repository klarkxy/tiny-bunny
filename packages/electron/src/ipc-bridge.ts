import { createHash } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

import {
  dialog,
  ipcMain,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron'

import type {
  AttachmentRef,
  CliBtwInput,
  CliChatFlag,
  CliChatSendInput,
  CliGoalInput,
  CliGoalPatch,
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
  ComposerInput,
  ConfirmTurnOverInput,
  ConversationQueueEvent,
  CoreEvent,
  DeleteQueuedMessageInput,
  DeliveryMode,
  DetailState,
  DetailTurnOver,
  FolderGrant,
  FolderRef,
  MiniMaxModelSource,
  PermissionResponse,
  QuestionResponse,
  ReorderQueuedMessagesInput,
  SendConversationInput,
  Settings,
  SettingsChange,
  UpdateQueuedMessageInput,
  Wish,
} from '@tiny-bunny/shared-contract'
import type { CoreProviderSecretDraft } from '@tiny-bunny/core-contract'

import { IPC_CHANNELS, type ShellLayoutMode } from './channels.js'
import { assertSafeElectronDataDir, type CoreManager } from './core-manager.js'
import {
  MainCredentialManager,
  type CredentialEditTarget,
} from './credential-prompt.js'
import type { MiniAppViewManager } from './miniapp-view-manager.js'

export interface IpcBridgeOptions {
  readonly coreManager: CoreManager
  readonly miniAppViewManager?: MiniAppViewManager
  readonly getMainWindow: () => BrowserWindow | null
  readonly onLayoutModeChange?: (mode: ShellLayoutMode) => void
  readonly onPreferencesChange?: (
    preferences: Pick<Settings['preferences'], 'theme' | 'keepInTray'>,
  ) => void
}

const VALID_LAYOUT_MODES = new Set<ShellLayoutMode>(['narrow', 'expanded', 'desk'])
const VALID_DELIVERY_MODES = new Set<DeliveryMode>(['send', 'steer', 'enqueue'])
const VALID_ATTACHMENT_KINDS = new Set<AttachmentRef['kind']>(['image', 'video', 'file'])
const VALID_FOLDER_KINDS = new Set<FolderRef['kind']>(['folder', 'repository'])
const VALID_FOLDER_ACCESS = new Set<FolderGrant['access']>(['read', 'read-write'])
const VALID_MINIMAX_SOURCES = new Set<MiniMaxModelSource>(['token_plan', 'minimax_api_key'])
const VALID_OAUTH_PROVIDERS = new Set<CliOAuthProvider>(['minimax', 'codex'])
const VALID_CLI_PROTOCOLS = new Set<CliProviderProtocol>([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
])
const VALID_CLI_PERMISSION_MODES = new Set<CliPermissionMode>([
  'default',
  'auto',
  'bypassPermissions',
  'acceptEdits',
  'off',
])
const VALID_CLI_PERMISSION_DECISIONS = new Set<CliPermissionDecision>([
  'allowOnce',
  'allowAlways',
  'deny',
])
const VALID_CLI_PERMISSION_RULE_EFFECTS = new Set<CliPermissionRuleEffect>([
  'allow',
  'ask',
  'deny',
])
const VALID_CLI_SANDBOX_FS_MODES = new Set<CliSandboxFilesystemMode>([
  'read_only',
  'workspace_write',
  'delete_guard',
  'full_access',
])
const VALID_CLI_SANDBOX_NETWORK_MODES = new Set<CliSandboxNetworkMode>(['deny', 'allow_all'])
const VALID_CLI_SANDBOX_LOCAL_ACCESS = new Set<CliSandboxConfig['localAccess']>([
  'open',
  'restricted',
])
const VALID_CLI_CHAT_FLAGS = new Set<CliChatFlag>(['ptc', 'promptSuggestion'])
const VALID_CLI_GOAL_PATCH_STATES = new Set<NonNullable<CliGoalPatch['state']>>([
  'active',
  'paused',
])
const MAX_DROPPED_PATHS = 64
const CORE_ATTACHMENT_REGISTER_BATCH_SIZE = 20
const MAX_ATTACHMENTS_PER_MESSAGE = 64
const MAX_FOLDERS_PER_MESSAGE = 64
const MAX_PROVIDER_MODELS = 256
const MAX_SANDBOX_LIST_ITEMS = 256

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${field}: expected non-empty string.`)
  }
  return value.trim()
}

function assertStringArray(value: unknown, field: string, maxLength = 256): string[] {
  if (!Array.isArray(value) || value.length > maxLength) {
    throw new Error(`Invalid ${field}: expected array of strings.`)
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new Error(`Invalid ${field}: array entries must be strings.`)
    }
    out.push(item)
  }
  return out
}

function assertFolderRef(value: unknown, field = 'folder'): FolderRef {
  if (!value || typeof value !== 'object') {
    throw new Error(`Invalid ${field}: expected folder reference object.`)
  }
  const candidate = value as Partial<FolderRef>
  const id = assertNonEmptyString(candidate.id, `${field}.id`)
  const name = assertNonEmptyString(candidate.name, `${field}.name`)
  if (typeof candidate.kind !== 'string' || !VALID_FOLDER_KINDS.has(candidate.kind)) {
    throw new Error(`Invalid ${field}.kind.`)
  }
  return { id, name, kind: candidate.kind }
}

function assertFolderAccess(value: unknown, field = 'access'): FolderGrant['access'] {
  if (typeof value !== 'string' || !VALID_FOLDER_ACCESS.has(value as FolderGrant['access'])) {
    throw new Error(`Invalid ${field}: expected "read" or "read-write".`)
  }
  return value as FolderGrant['access']
}

function assertCliPermissionMode(value: unknown): CliPermissionMode {
  if (
    typeof value !== 'string' ||
    !VALID_CLI_PERMISSION_MODES.has(value as CliPermissionMode)
  ) {
    throw new Error('Invalid permission mode.')
  }
  return value as CliPermissionMode
}

function assertCliPermissionDecision(value: unknown): CliPermissionDecision {
  if (
    typeof value !== 'string' ||
    !VALID_CLI_PERMISSION_DECISIONS.has(value as CliPermissionDecision)
  ) {
    throw new Error('Invalid permission decision.')
  }
  return value as CliPermissionDecision
}

function assertCliPermissionRuleTarget(value: unknown): CliPermissionRuleTarget {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid rule.target.')
  }
  const candidate = value as { kind?: unknown; toolName?: unknown; folderId?: unknown }
  if (candidate.kind === 'tool') {
    return {
      kind: 'tool',
      toolName: assertNonEmptyString(candidate.toolName, 'rule.target.toolName'),
    }
  }
  if (candidate.kind === 'folder') {
    return {
      kind: 'folder',
      toolName: assertNonEmptyString(candidate.toolName, 'rule.target.toolName'),
      folderId: assertNonEmptyString(candidate.folderId, 'rule.target.folderId'),
    }
  }
  throw new Error('Invalid rule.target.kind: expected "tool" or "folder".')
}

function assertCliPermissionRuleInput(value: unknown): CliPermissionRuleInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid rule input.')
  }
  const candidate = value as Partial<CliPermissionRuleInput>
  if (
    typeof candidate.effect !== 'string' ||
    !VALID_CLI_PERMISSION_RULE_EFFECTS.has(candidate.effect)
  ) {
    throw new Error('Invalid rule.effect.')
  }
  return {
    effect: candidate.effect,
    target: assertCliPermissionRuleTarget(candidate.target),
  }
}

function assertCliPermissionRuleChange(value: unknown): CliPermissionRuleChange {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid permission rule change payload.')
  }
  const candidate = value as {
    expectedRevision?: unknown
    kind?: unknown
    id?: unknown
    rule?: unknown
  }
  const expectedRevision = assertNonEmptyString(
    candidate.expectedRevision,
    'expectedRevision',
  )
  if (candidate.kind === 'create') {
    return {
      expectedRevision,
      kind: 'create',
      rule: assertCliPermissionRuleInput(candidate.rule),
    }
  }
  if (candidate.kind === 'update') {
    return {
      expectedRevision,
      kind: 'update',
      id: assertNonEmptyString(candidate.id, 'id'),
      rule: assertCliPermissionRuleInput(candidate.rule),
    }
  }
  if (candidate.kind === 'delete') {
    return {
      expectedRevision,
      kind: 'delete',
      id: assertNonEmptyString(candidate.id, 'id'),
    }
  }
  throw new Error('Invalid permission rule change kind.')
}

function assertCliSandboxConfig(value: unknown): CliSandboxConfig {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid sandbox config payload.')
  }
  const candidate = value as Partial<CliSandboxConfig>
  if (typeof candidate.enabled !== 'boolean') {
    throw new Error('Invalid sandbox.enabled: expected boolean.')
  }
  if (!candidate.filesystem || typeof candidate.filesystem !== 'object') {
    throw new Error('Invalid sandbox.filesystem.')
  }
  const fsMode = candidate.filesystem.mode
  if (typeof fsMode !== 'string' || !VALID_CLI_SANDBOX_FS_MODES.has(fsMode)) {
    throw new Error('Invalid sandbox.filesystem.mode.')
  }
  const denyReadFolderIds = assertStringArray(
    candidate.filesystem.denyReadFolderIds,
    'sandbox.filesystem.denyReadFolderIds',
    MAX_SANDBOX_LIST_ITEMS,
  ).map((id) => assertNonEmptyString(id, 'sandbox.filesystem.denyReadFolderIds[]'))
  const denyWriteFolderIds = assertStringArray(
    candidate.filesystem.denyWriteFolderIds,
    'sandbox.filesystem.denyWriteFolderIds',
    MAX_SANDBOX_LIST_ITEMS,
  ).map((id) => assertNonEmptyString(id, 'sandbox.filesystem.denyWriteFolderIds[]'))

  if (!candidate.network || typeof candidate.network !== 'object') {
    throw new Error('Invalid sandbox.network.')
  }
  const netMode = candidate.network.mode
  if (typeof netMode !== 'string' || !VALID_CLI_SANDBOX_NETWORK_MODES.has(netMode)) {
    throw new Error('Invalid sandbox.network.mode.')
  }
  const deniedDomains = assertStringArray(
    candidate.network.deniedDomains,
    'sandbox.network.deniedDomains',
    MAX_SANDBOX_LIST_ITEMS,
  ).map((domain) => assertNonEmptyString(domain, 'sandbox.network.deniedDomains[]'))

  if (
    typeof candidate.localAccess !== 'string' ||
    !VALID_CLI_SANDBOX_LOCAL_ACCESS.has(candidate.localAccess)
  ) {
    throw new Error('Invalid sandbox.localAccess.')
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
  }
}

function assertCliPlanIntent(value: unknown): CliPlanIntent {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid clientIntent.')
  }
  const kind = (value as { kind?: unknown }).kind
  if (kind === 'plan-entry' || kind === 'plan-exit') {
    return { kind }
  }
  throw new Error('Invalid clientIntent.kind.')
}

function assertCliReviewRequest(value: unknown): CliReviewRequest {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid reviewRequest.')
  }
  const candidate = value as {
    kind?: unknown
    includeUntracked?: unknown
    ref?: unknown
    instructions?: unknown
  }
  if (candidate.kind === 'uncommitted') {
    if (typeof candidate.includeUntracked !== 'boolean') {
      throw new Error('Invalid reviewRequest.includeUntracked: expected boolean.')
    }
    return { kind: 'uncommitted', includeUntracked: candidate.includeUntracked }
  }
  if (candidate.kind === 'base') {
    return { kind: 'base', ref: assertNonEmptyString(candidate.ref, 'reviewRequest.ref') }
  }
  if (candidate.kind === 'commit') {
    return { kind: 'commit', ref: assertNonEmptyString(candidate.ref, 'reviewRequest.ref') }
  }
  if (candidate.kind === 'custom') {
    return {
      kind: 'custom',
      instructions: assertNonEmptyString(candidate.instructions, 'reviewRequest.instructions'),
    }
  }
  throw new Error('Invalid reviewRequest.kind.')
}

function assertCliChatSendInput(value: unknown): CliChatSendInput {
  const base = assertSendConversationInput(value)
  const candidate = value as { clientIntent?: unknown; reviewRequest?: unknown }
  const hasIntent = candidate.clientIntent !== undefined
  const hasReview = candidate.reviewRequest !== undefined
  if (hasIntent && hasReview) {
    throw new Error('Invalid sendInput: clientIntent and reviewRequest are mutually exclusive.')
  }
  if (hasIntent) {
    return { ...base, clientIntent: assertCliPlanIntent(candidate.clientIntent) }
  }
  if (hasReview) {
    return { ...base, reviewRequest: assertCliReviewRequest(candidate.reviewRequest) }
  }
  return base
}

function assertCliGoalInput(value: unknown): CliGoalInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid goal input.')
  }
  const candidate = value as { objective?: unknown; tokenBudget?: unknown }
  const objective = assertNonEmptyString(candidate.objective, 'goal.objective')
  if (candidate.tokenBudget !== undefined) {
    if (
      typeof candidate.tokenBudget !== 'number' ||
      !Number.isInteger(candidate.tokenBudget) ||
      candidate.tokenBudget <= 0
    ) {
      throw new Error('Invalid goal.tokenBudget: expected positive integer.')
    }
    return { objective, tokenBudget: candidate.tokenBudget }
  }
  return { objective }
}

function assertCliGoalPatch(value: unknown): CliGoalPatch {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid goal patch.')
  }
  const candidate = value as { objective?: unknown; tokenBudget?: unknown; state?: unknown }
  const patch: {
    objective?: string
    tokenBudget?: number | null
    state?: 'active' | 'paused'
  } = {}
  if (candidate.objective !== undefined) {
    patch.objective = assertNonEmptyString(candidate.objective, 'goal.objective')
  }
  if (candidate.tokenBudget !== undefined) {
    if (candidate.tokenBudget === null) {
      patch.tokenBudget = null
    } else if (
      typeof candidate.tokenBudget === 'number' &&
      Number.isInteger(candidate.tokenBudget) &&
      candidate.tokenBudget > 0
    ) {
      patch.tokenBudget = candidate.tokenBudget
    } else {
      throw new Error('Invalid goal.tokenBudget: expected positive integer or null.')
    }
  }
  if (candidate.state !== undefined) {
    if (
      typeof candidate.state !== 'string' ||
      !VALID_CLI_GOAL_PATCH_STATES.has(candidate.state as NonNullable<CliGoalPatch['state']>)
    ) {
      throw new Error('Invalid goal.state.')
    }
    patch.state = candidate.state as 'active' | 'paused'
  }
  if (
    patch.objective === undefined &&
    patch.tokenBudget === undefined &&
    patch.state === undefined
  ) {
    throw new Error('Invalid goal patch: expected at least one field.')
  }
  return patch
}

function assertCliSessionListQuery(value: unknown): CliSessionListQuery {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid session list query.')
  }
  const candidate = value as { q?: unknown; includeArchived?: unknown; cursor?: unknown }
  const out: { q?: string; includeArchived?: boolean; cursor?: string } = {}
  if (candidate.q !== undefined) {
    if (typeof candidate.q !== 'string') {
      throw new Error('Invalid query.q: expected string.')
    }
    out.q = candidate.q
  }
  if (candidate.includeArchived !== undefined) {
    if (typeof candidate.includeArchived !== 'boolean') {
      throw new Error('Invalid query.includeArchived: expected boolean.')
    }
    out.includeArchived = candidate.includeArchived
  }
  if (candidate.cursor !== undefined) {
    out.cursor = assertNonEmptyString(candidate.cursor, 'query.cursor')
  }
  return out
}

function assertCliSessionUpdatePatch(value: unknown): {
  readonly title?: string
  readonly archived?: boolean
} {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid session update patch.')
  }
  const candidate = value as { title?: unknown; archived?: unknown }
  const patch: { title?: string; archived?: boolean } = {}
  if (candidate.title !== undefined) {
    patch.title = assertNonEmptyString(candidate.title, 'session.title')
  }
  if (candidate.archived !== undefined) {
    if (typeof candidate.archived !== 'boolean') {
      throw new Error('Invalid session.archived: expected boolean.')
    }
    patch.archived = candidate.archived
  }
  if (patch.title === undefined && patch.archived === undefined) {
    throw new Error('Invalid session update patch: expected title or archived.')
  }
  return patch
}

function assertCliSessionForkInput(value: unknown): CliSessionForkInput {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid session fork input.')
  }
  const candidate = value as { messageId?: unknown; isolateWorktree?: unknown }
  const out: { messageId?: string; isolateWorktree?: boolean } = {}
  if (candidate.messageId !== undefined) {
    out.messageId = assertNonEmptyString(candidate.messageId, 'fork.messageId')
  }
  if (candidate.isolateWorktree !== undefined) {
    if (typeof candidate.isolateWorktree !== 'boolean') {
      throw new Error('Invalid fork.isolateWorktree: expected boolean.')
    }
    out.isolateWorktree = candidate.isolateWorktree
  }
  return out
}

function assertCliSessionRewindInput(value: unknown): CliSessionRewindInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid rewind preview input.')
  }
  const candidate = value as { messageId?: unknown; includeFileChanges?: unknown }
  const messageId = assertNonEmptyString(candidate.messageId, 'rewind.messageId')
  if (typeof candidate.includeFileChanges !== 'boolean') {
    throw new Error('Invalid rewind.includeFileChanges: expected boolean.')
  }
  return { messageId, includeFileChanges: candidate.includeFileChanges }
}

function assertCliBtwInput(value: unknown): CliBtwInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid btw input.')
  }
  const candidate = value as { text?: unknown; requestId?: unknown }
  return {
    text: assertNonEmptyString(candidate.text, 'btw.text'),
    requestId: assertNonEmptyString(candidate.requestId, 'btw.requestId'),
  }
}

function assertCliChatFlag(value: unknown): CliChatFlag {
  if (typeof value !== 'string' || !VALID_CLI_CHAT_FLAGS.has(value as CliChatFlag)) {
    throw new Error('Invalid chat flag: expected "ptc" or "promptSuggestion".')
  }
  return value as CliChatFlag
}

function assertCliExecuteCommandInput(value: unknown): {
  readonly commandId: string
  readonly args: string
} {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid command execution input.')
  }
  const candidate = value as { commandId?: unknown; args?: unknown }
  const commandId = assertNonEmptyString(candidate.commandId, 'commandId')
  if (typeof candidate.args !== 'string') {
    throw new Error('Invalid args: expected string.')
  }
  return { commandId, args: candidate.args }
}

function assertWish(value: unknown): Wish {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid wish payload.')
  }
  const candidate = value as Partial<Wish>
  if (typeof candidate.text !== 'string') {
    throw new Error('Invalid wish.text.')
  }
  if (!Array.isArray(candidate.attachments) || !Array.isArray(candidate.folders)) {
    throw new Error('Invalid wish attachments or folders.')
  }
  return {
    text: candidate.text,
    attachments: candidate.attachments,
    folders: candidate.folders,
  }
}

function assertAttachmentRefs(value: unknown, field: string): AttachmentRef[] {
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(`Invalid ${field}: expected array of attachments.`)
  }
  const out: AttachmentRef[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      throw new Error(`Invalid ${field} entry.`)
    }
    const candidate = item as Partial<AttachmentRef>
    const id = assertNonEmptyString(candidate.id, `${field}.id`)
    const name = assertNonEmptyString(candidate.name, `${field}.name`)
    const mimeType = typeof candidate.mimeType === 'string' ? candidate.mimeType : ''
    const sizeBytes =
      typeof candidate.sizeBytes === 'number' && Number.isFinite(candidate.sizeBytes) && candidate.sizeBytes >= 0
        ? candidate.sizeBytes
        : -1
    if (sizeBytes < 0) {
      throw new Error(`Invalid ${field}.sizeBytes.`)
    }
    if (typeof candidate.kind !== 'string' || !VALID_ATTACHMENT_KINDS.has(candidate.kind)) {
      throw new Error(`Invalid ${field}.kind.`)
    }
    out.push({ id, name, mimeType, sizeBytes, kind: candidate.kind })
  }
  return out
}

function assertFolderRefs(value: unknown, field: string): FolderRef[] {
  if (!Array.isArray(value) || value.length > MAX_FOLDERS_PER_MESSAGE) {
    throw new Error(`Invalid ${field}: expected array of folders.`)
  }
  const out: FolderRef[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      throw new Error(`Invalid ${field} entry.`)
    }
    const candidate = item as Partial<FolderRef>
    const id = assertNonEmptyString(candidate.id, `${field}.id`)
    const name = assertNonEmptyString(candidate.name, `${field}.name`)
    if (typeof candidate.kind !== 'string' || !VALID_FOLDER_KINDS.has(candidate.kind)) {
      throw new Error(`Invalid ${field}.kind.`)
    }
    out.push({ id, name, kind: candidate.kind })
  }
  return out
}

function assertComposerInput(value: unknown, field = 'input'): ComposerInput {
  if (!value || typeof value !== 'object') {
    throw new Error(`Invalid ${field}.`)
  }
  const candidate = value as Partial<ComposerInput>
  if (typeof candidate.text !== 'string') {
    throw new Error(`Invalid ${field}.text.`)
  }
  return {
    text: candidate.text,
    attachments: assertAttachmentRefs(candidate.attachments, `${field}.attachments`),
    folders: assertFolderRefs(candidate.folders, `${field}.folders`),
  }
}

function assertSendConversationInput(value: unknown): SendConversationInput {
  const base = assertComposerInput(value, 'sendInput')
  const candidate = value as Partial<SendConversationInput>
  const requestId = assertNonEmptyString(candidate.requestId, 'sendInput.requestId')
  let deliveryMode: DeliveryMode | undefined
  if (candidate.deliveryMode !== undefined) {
    if (typeof candidate.deliveryMode !== 'string' || !VALID_DELIVERY_MODES.has(candidate.deliveryMode)) {
      throw new Error('Invalid sendInput.deliveryMode.')
    }
    deliveryMode = candidate.deliveryMode
  }
  return {
    ...base,
    requestId,
    ...(deliveryMode ? { deliveryMode } : {}),
  }
}

function assertUpdateQueuedMessageInput(value: unknown): UpdateQueuedMessageInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid updateQueuedMessage input.')
  }
  const candidate = value as Partial<UpdateQueuedMessageInput>
  return {
    expectedRevision: assertNonEmptyString(candidate.expectedRevision, 'expectedRevision'),
    content: assertComposerInput(candidate.content, 'content'),
  }
}

function assertReorderQueuedMessagesInput(value: unknown): ReorderQueuedMessagesInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid reorderQueuedMessages input.')
  }
  const candidate = value as Partial<ReorderQueuedMessagesInput>
  const messageIds = assertStringArray(candidate.messageIds, 'messageIds').map((entry) =>
    assertNonEmptyString(entry, 'messageIds[]'),
  )
  return {
    expectedRevision: assertNonEmptyString(candidate.expectedRevision, 'expectedRevision'),
    messageIds,
  }
}

function assertDeleteQueuedMessageInput(value: unknown): DeleteQueuedMessageInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid deleteQueuedMessage input.')
  }
  const candidate = value as Partial<DeleteQueuedMessageInput>
  return {
    expectedRevision: assertNonEmptyString(candidate.expectedRevision, 'expectedRevision'),
  }
}

function assertConfirmTurnOverInput(value: unknown): ConfirmTurnOverInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid confirmTurnOver input.')
  }
  const candidate = value as Partial<ConfirmTurnOverInput>
  return {
    confirmationId: assertNonEmptyString(candidate.confirmationId, 'confirmationId'),
  }
}

function assertMiniMaxModelSource(value: unknown): MiniMaxModelSource {
  if (typeof value !== 'string' || !VALID_MINIMAX_SOURCES.has(value as MiniMaxModelSource)) {
    throw new Error('Invalid MiniMax model source.')
  }
  return value as MiniMaxModelSource
}

function assertCliOAuthProvider(value: unknown): CliOAuthProvider {
  if (typeof value !== 'string' || !VALID_OAUTH_PROVIDERS.has(value as CliOAuthProvider)) {
    throw new Error('Invalid OAuth provider.')
  }
  return value as CliOAuthProvider
}

function assertCliProviderProtocol(value: unknown, field = 'protocol'): CliProviderProtocol {
  if (typeof value !== 'string' || !VALID_CLI_PROTOCOLS.has(value as CliProviderProtocol)) {
    throw new Error(`Invalid ${field}: unsupported provider protocol.`)
  }
  return value as CliProviderProtocol
}

function assertCredentialEditTarget(value: unknown): CredentialEditTarget {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid credential edit target.')
  }
  const candidate = value as Record<string, unknown>
  if (candidate.kind === 'minimax') {
    return { kind: 'minimax' }
  }
  if (candidate.kind === 'custom') {
    const providerId =
      candidate.providerId !== undefined
        ? assertNonEmptyString(candidate.providerId, 'target.providerId')
        : undefined
    const protocol = assertCliProviderProtocol(candidate.protocol, 'target.protocol')
    const baseUrl = assertNonEmptyString(candidate.baseUrl, 'target.baseUrl')
    return {
      kind: 'custom',
      ...(providerId ? { providerId } : {}),
      protocol,
      baseUrl,
    }
  }
  throw new Error('Invalid credential edit target kind.')
}

function assertCliOAuthStartInput(value: unknown): CliOAuthStartInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid OAuth start input.')
  }
  const candidate = value as Record<string, unknown>
  if (candidate.provider === 'codex') {
    return { provider: 'codex' }
  }
  if (candidate.provider === 'minimax') {
    const region = candidate.region
    const interaction = candidate.interaction
    if (region !== 'cn' && region !== 'global') {
      throw new Error('Invalid MiniMax OAuth region.')
    }
    if (interaction !== 'browser' && interaction !== 'manual') {
      throw new Error('Invalid MiniMax OAuth interaction mode.')
    }
    return { provider: 'minimax', region, interaction }
  }
  throw new Error('Invalid OAuth start provider.')
}

function assertCliProviderDraft(value: unknown, field = 'provider'): CliProviderDraft {
  if (!value || typeof value !== 'object') {
    throw new Error(`Invalid ${field}.`)
  }
  const candidate = value as Record<string, unknown>
  const name = assertNonEmptyString(candidate.name, `${field}.name`)
  const protocol = assertCliProviderProtocol(candidate.protocol, `${field}.protocol`)
  const baseUrl = assertNonEmptyString(candidate.baseUrl, `${field}.baseUrl`)
  if (typeof candidate.enabled !== 'boolean') {
    throw new Error(`Invalid ${field}.enabled: expected boolean.`)
  }
  if (!Array.isArray(candidate.models) || candidate.models.length > MAX_PROVIDER_MODELS) {
    throw new Error(`Invalid ${field}.models: expected array.`)
  }
  const models: Array<{ readonly id: string; readonly displayName?: string }> = []
  for (const item of candidate.models) {
    if (!item || typeof item !== 'object') {
      throw new Error(`Invalid ${field}.models entry.`)
    }
    const entry = item as Record<string, unknown>
    const id = assertNonEmptyString(entry.id, `${field}.models[].id`)
    const displayName =
      typeof entry.displayName === 'string' && entry.displayName.trim().length > 0
        ? entry.displayName.trim()
        : undefined
    models.push(displayName ? { id, displayName } : { id })
  }
  const credentialEditId =
    candidate.credentialEditId !== undefined
      ? assertNonEmptyString(candidate.credentialEditId, `${field}.credentialEditId`)
      : undefined
  return {
    name,
    protocol,
    baseUrl,
    enabled: candidate.enabled,
    models,
    ...(credentialEditId ? { credentialEditId } : {}),
  }
}

function assertCliProviderUpdate(value: unknown): CliProviderUpdate {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid provider update input.')
  }
  const candidate = value as Record<string, unknown>
  return {
    expectedRevision: assertNonEmptyString(candidate.expectedRevision, 'expectedRevision'),
    provider: assertCliProviderDraft(candidate.provider, 'provider'),
  }
}

function assertCliProviderCandidateTarget(value: unknown): CliProviderCandidateTarget {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid provider candidate target.')
  }
  const candidate = value as Record<string, unknown>
  if (candidate.kind === 'new') {
    return { kind: 'new' }
  }
  if (candidate.kind === 'existing') {
    return {
      kind: 'existing',
      providerId: assertNonEmptyString(candidate.providerId, 'target.providerId'),
      expectedRevision: assertNonEmptyString(candidate.expectedRevision, 'target.expectedRevision'),
    }
  }
  throw new Error('Invalid provider candidate target kind.')
}

function assertCliModelSelection(value: unknown, field = 'selection'): CliModelSelection {
  if (!value || typeof value !== 'object') {
    throw new Error(`Invalid ${field}.`)
  }
  const candidate = value as Record<string, unknown>
  const providerId = assertNonEmptyString(candidate.providerId, `${field}.providerId`)
  const modelId = assertNonEmptyString(candidate.modelId, `${field}.modelId`)
  let variant: string | undefined
  if (candidate.variant !== undefined) {
    if (typeof candidate.variant !== 'string') {
      throw new Error(`Invalid ${field}.variant: expected string.`)
    }
    // Preserve explicit '' (thinking/variant off) distinct from omission.
    variant = candidate.variant
  }
  let thinking: { readonly effort: string } | undefined
  if (candidate.thinking !== undefined) {
    if (!candidate.thinking || typeof candidate.thinking !== 'object') {
      throw new Error(`Invalid ${field}.thinking.`)
    }
    const effort = assertNonEmptyString(
      (candidate.thinking as Record<string, unknown>).effort,
      `${field}.thinking.effort`,
    )
    thinking = { effort }
  }
  let contextLimit: number | undefined
  if (candidate.contextLimit !== undefined) {
    if (
      typeof candidate.contextLimit !== 'number' ||
      !Number.isFinite(candidate.contextLimit) ||
      candidate.contextLimit <= 0
    ) {
      throw new Error(`Invalid ${field}.contextLimit: expected positive number.`)
    }
    contextLimit = Math.round(candidate.contextLimit)
  }
  return {
    providerId,
    modelId,
    ...(variant !== undefined ? { variant } : {}),
    ...(thinking ? { thinking } : {}),
    ...(contextLimit !== undefined ? { contextLimit } : {}),
  }
}

function canonicalizeFilePath(rawPath: string): string | undefined {
  // Preserve exact native characters (including trailing spaces on POSIX filesystems).
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0')) {
    return undefined
  }
  const resolved = path.resolve(rawPath)
  try {
    const stat = statSync(resolved)
    if (!stat.isFile()) return undefined
    try {
      return realpathSync.native(resolved)
    } catch {
      return realpathSync(resolved)
    }
  } catch {
    return undefined
  }
}

function isSameOrSubpath(candidatePath: string, rootPath: string): boolean {
  const normalize = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const candidate = normalize(candidatePath)
  const root = normalize(rootPath)
  if (candidate === root) return true
  const rel = path.relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function canonicalizeDirectoryPath(rawPath: string): string | undefined {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0')) {
    return undefined
  }
  const resolved = path.resolve(rawPath)
  try {
    const stat = statSync(resolved)
    if (!stat.isDirectory()) return undefined
    try {
      return realpathSync.native(resolved)
    } catch {
      return realpathSync(resolved)
    }
  } catch {
    return undefined
  }
}

function detectFolderKind(canonicalPath: string): FolderRef['kind'] {
  return existsSync(path.join(canonicalPath, '.git')) ? 'repository' : 'folder'
}

function buildOpaqueFolderId(canonicalPath: string): string {
  const normalized = process.platform === 'win32' ? canonicalPath.toLowerCase() : canonicalPath
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 12)
  return `folder-${digest}`
}

export function registerIpcBridge(options: IpcBridgeOptions): () => void {
  const {
    coreManager,
    miniAppViewManager,
    getMainWindow,
    onLayoutModeChange,
    onPreferencesChange,
  } = options

  /** Maps opaque FolderRef.id -> canonical host path (kept strictly in Main process). */
  const resolvedFolders = new Map<string, string>()

  /** Main-process-only trusted credential & manual OAuth code manager. */
  const credentialManager = new MainCredentialManager({ getParentWindow: getMainWindow })

  /** Active SSE unsubscribers grouped by webContents.id -> subscriptionId -> close(). */
  const subscriptionsByContents = new Map<number, Map<string, () => void>>()
  /** Per-webContents lifecycle cleanup disposers (navigation / crash / destroy). */
  const lifecycleCleanupsByContents = new Map<number, () => void>()

  const assertTrustedSender = (event: IpcMainInvokeEvent | IpcMainEvent): void => {
    const win = getMainWindow()
    if (
      !win ||
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      throw new Error('Rejected IPC call from untrusted frame.')
    }
  }

  const registerResolvedFolder = (rawPath: string): FolderRef | undefined => {
    const canonical = canonicalizeDirectoryPath(rawPath)
    if (!canonical) return undefined
    try {
      assertSafeElectronDataDir(canonical)
    } catch {
      return undefined
    }
    const id = buildOpaqueFolderId(canonical)
    resolvedFolders.set(id, canonical)
    const name = path.basename(canonical) || canonical
    return {
      id,
      name,
      kind: detectFolderKind(canonical),
    }
  }

  const collectRegisterableFilePaths = (rawPaths: readonly string[]): string[] => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const rawPath of rawPaths) {
      const canonical = canonicalizeFilePath(rawPath)
      if (!canonical) continue
      // Never register internal Core dataDir files (such as ipc.json containing ownerToken).
      if (isSameOrSubpath(canonical, coreManager.dataDir)) continue
      const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical
      if (seen.has(key)) continue
      seen.add(key)
      out.push(canonical)
      if (out.length >= MAX_DROPPED_PATHS) break
    }
    return out
  }

  const registerAttachmentsInBatches = async (
    source: 'picker' | 'drop',
    validPaths: readonly string[],
  ): Promise<readonly AttachmentRef[]> => {
    const deduped = new Map<string, AttachmentRef>()
    for (let i = 0; i < validPaths.length; i += CORE_ATTACHMENT_REGISTER_BATCH_SIZE) {
      const batch = validPaths.slice(i, i + CORE_ATTACHMENT_REGISTER_BATCH_SIZE)
      const registered = await coreManager.registerAttachments({ source, paths: batch })
      for (const ref of registered) {
        deduped.set(ref.id, ref)
      }
    }
    return [...deduped.values()]
  }

  const redeemCustomProviderDraft = (
    draft: CliProviderDraft,
    providerId?: string,
  ): CoreProviderSecretDraft => {
    const { credentialEditId, ...spec } = draft
    if (!credentialEditId) {
      return spec
    }
    const apiKey = credentialManager.consumeCredentialEdit(credentialEditId, {
      kind: 'custom',
      ...(providerId ? { providerId } : {}),
      protocol: draft.protocol,
      baseUrl: draft.baseUrl,
    })
    return { ...spec, apiKey }
  }

  const cleanupSubscriptionsForContents = (contentsId: number): void => {
    const map = subscriptionsByContents.get(contentsId)
    if (!map) return
    subscriptionsByContents.delete(contentsId)
    for (const unsubscribe of map.values()) {
      unsubscribe()
    }
  }

  const ensureSubscriptionMapForContents = (
    sender: Electron.WebContents,
  ): Map<string, () => void> => {
    const contentsId = sender.id
    let contentsMap = subscriptionsByContents.get(contentsId)
    if (!contentsMap) {
      contentsMap = new Map<string, () => void>()
      subscriptionsByContents.set(contentsId, contentsMap)
    }
    if (!lifecycleCleanupsByContents.has(contentsId)) {
      const onDidStartNavigation = (
        navEvent: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
      ) => {
        if (navEvent.isMainFrame && !navEvent.isSameDocument) {
          cleanupSubscriptionsForContents(contentsId)
        }
      }
      const onRenderProcessGone = () => {
        cleanupSubscriptionsForContents(contentsId)
      }
      const onDestroyed = () => {
        cleanupSubscriptionsForContents(contentsId)
        lifecycleCleanupsByContents.delete(contentsId)
      }
      sender.on('did-start-navigation', onDidStartNavigation)
      sender.on('render-process-gone', onRenderProcessGone)
      sender.once('destroyed', onDestroyed)
      lifecycleCleanupsByContents.set(contentsId, () => {
        if (!sender.isDestroyed()) {
          sender.removeListener('did-start-navigation', onDidStartNavigation)
          sender.removeListener('render-process-gone', onRenderProcessGone)
          sender.removeListener('destroyed', onDestroyed)
        }
      })
    }
    return contentsMap
  }

  const invokeHandlers: Array<[string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown]> =
    [
      [
        IPC_CHANNELS.getSnapshot,
        (event) => {
          assertTrustedSender(event)
          return coreManager.getSnapshot()
        },
      ],
      [
        IPC_CHANNELS.wish,
        (event, input) => {
          assertTrustedSender(event)
          return coreManager.wish(assertWish(input))
        },
      ],
      [
        IPC_CHANNELS.turnOver,
        (event) => {
          assertTrustedSender(event)
          return coreManager.turnOver()
        },
      ],
      [
        IPC_CHANNELS.stopAll,
        (event) => {
          assertTrustedSender(event)
          return coreManager.stopAll()
        },
      ],
      [
        IPC_CHANNELS.replyPermission,
        (event, id, input) => {
          assertTrustedSender(event)
          const validId = assertNonEmptyString(id, 'permissionId')
          return coreManager.replyPermission(validId, input as PermissionResponse)
        },
      ],
      [
        IPC_CHANNELS.answerQuestions,
        (event, id, input) => {
          assertTrustedSender(event)
          const validId = assertNonEmptyString(id, 'questionId')
          return coreManager.answerQuestions(validId, input as QuestionResponse)
        },
      ],
      [
        IPC_CHANNELS.listTasks,
        (event) => {
          assertTrustedSender(event)
          return coreManager.listTasks()
        },
      ],
      [
        IPC_CHANNELS.listLibrary,
        (event) => {
          assertTrustedSender(event)
          return coreManager.listLibrary()
        },
      ],
      [
        IPC_CHANNELS.searchHistory,
        (event, q) => {
          assertTrustedSender(event)
          const query = typeof q === 'string' ? q : ''
          return coreManager.searchHistory(query)
        },
      ],
      [
        IPC_CHANNELS.markNoticeRead,
        (event, noticeId) => {
          assertTrustedSender(event)
          return coreManager.markNoticeRead(assertNonEmptyString(noticeId, 'noticeId'))
        },
      ],
      [
        IPC_CHANNELS.readMessages,
        (event, sessionId) => {
          assertTrustedSender(event)
          return coreManager.readMessages(assertNonEmptyString(sessionId, 'sessionId'))
        },
      ],
      [
        IPC_CHANNELS.listMiniApps,
        (event) => {
          assertTrustedSender(event)
          return coreManager.listMiniApps()
        },
      ],
      [
        IPC_CHANNELS.getMiniAppDetail,
        (event, appId): Promise<DetailState> => {
          assertTrustedSender(event)
          return coreManager.getMiniAppDetail(assertNonEmptyString(appId, 'appId'))
        },
      ],
      [
        IPC_CHANNELS.updateMiniAppPlugins,
        (event, appId, pluginIds) => {
          assertTrustedSender(event)
          return coreManager.updateMiniAppPlugins(
            assertNonEmptyString(appId, 'appId'),
            assertStringArray(pluginIds, 'pluginIds'),
          )
        },
      ],
      [
        IPC_CHANNELS.openMiniApp,
        async (event, appId): Promise<void> => {
          assertTrustedSender(event)
          const validAppId = assertNonEmptyString(appId, 'appId')
          // Launch coordinates, viewToken, and loopback credentials remain strictly in Main.
          if (miniAppViewManager) {
            await miniAppViewManager.openMiniApp(validAppId)
          } else {
            await coreManager.openMiniApp(validAppId)
          }
        },
      ],
      [
        IPC_CHANNELS.stopMiniApp,
        async (event, appId): Promise<void> => {
          assertTrustedSender(event)
          const validAppId = assertNonEmptyString(appId, 'appId')
          await miniAppViewManager?.closeMiniApp(validAppId)
          await coreManager.stopMiniApp(validAppId)
        },
      ],
      [
        IPC_CHANNELS.chatMiniApp,
        (event, appId, input) => {
          assertTrustedSender(event)
          return coreManager.chatMiniApp(assertNonEmptyString(appId, 'appId'), assertWish(input))
        },
      ],
      [
        IPC_CHANNELS.turnOverMiniApp,
        (event, appId, input) => {
          assertTrustedSender(event)
          return coreManager.turnOverMiniApp(
            assertNonEmptyString(appId, 'appId'),
            input as DetailTurnOver | undefined,
          )
        },
      ],
      [
        IPC_CHANNELS.chooseFolder,
        async (event): Promise<FolderRef | undefined> => {
          assertTrustedSender(event)
          const win = getMainWindow()
          const result = win
            ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
            : await dialog.showOpenDialog({ properties: ['openDirectory'] })
          if (result.canceled || result.filePaths.length === 0) return undefined
          return registerResolvedFolder(result.filePaths[0]!)
        },
      ],
      [
        IPC_CHANNELS.resolveDroppedFiles,
        (event, paths): readonly FolderRef[] => {
          assertTrustedSender(event)
          // Only invoked from sandboxed preload after verifying isTrusted native drop + webUtils.getPathForFile.
          const rawPaths = assertStringArray(paths, 'paths', MAX_DROPPED_PATHS)
          const deduped = new Map<string, FolderRef>()
          for (const rawPath of rawPaths) {
            const ref = registerResolvedFolder(rawPath)
            if (ref && !deduped.has(ref.id)) {
              deduped.set(ref.id, ref)
            }
          }
          return [...deduped.values()]
        },
      ],
      [
        IPC_CHANNELS.getSettings,
        (event) => {
          assertTrustedSender(event)
          return coreManager.getSettings()
        },
      ],
      [
        IPC_CHANNELS.updateSettings,
        async (event, rawChange): Promise<Settings> => {
          assertTrustedSender(event)
          if (!rawChange || typeof rawChange !== 'object') {
            throw new Error('Invalid settings change payload.')
          }
          const change = rawChange as SettingsChange
          if (change.kind === 'grant-folder') {
            const canonicalPath = resolvedFolders.get(change.folder?.id)
            if (!canonicalPath) {
              throw new Error(
                'Folder must be selected via chooseFolder or a native file drop before granting access.',
              )
            }
            return coreManager.grantFolder({
              folder: change.folder,
              path: canonicalPath,
              access: change.access,
            })
          }
          const updated = await coreManager.updateSettings(change)
          if (change.kind === 'revoke-folder') {
            resolvedFolders.delete(change.folderId)
          } else if (change.kind === 'preferences') {
            onPreferencesChange?.(updated.preferences)
          }
          return updated
        },
      ],
      [
        IPC_CHANNELS.realtimePickAttachments,
        async (event): Promise<readonly AttachmentRef[]> => {
          assertTrustedSender(event)
          const win = getMainWindow()
          const result = win
            ? await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] })
            : await dialog.showOpenDialog({ properties: ['openFile', 'multiSelections'] })
          if (result.canceled || result.filePaths.length === 0) return []
          const validPaths = collectRegisterableFilePaths(result.filePaths)
          if (validPaths.length === 0) return []
          return registerAttachmentsInBatches('picker', validPaths)
        },
      ],
      [
        IPC_CHANNELS.realtimeRegisterDroppedAttachments,
        async (event, paths): Promise<readonly AttachmentRef[]> => {
          assertTrustedSender(event)
          // Only invoked from sandboxed preload after consuming Chromium-trusted OS drop paths.
          const rawPaths = assertStringArray(paths, 'paths', MAX_DROPPED_PATHS)
          const validPaths = collectRegisterableFilePaths(rawPaths)
          if (validPaths.length === 0) return []
          return registerAttachmentsInBatches('drop', validPaths)
        },
      ],
      [
        IPC_CHANNELS.realtimeSend,
        (event, conversationId, input) => {
          assertTrustedSender(event)
          return coreManager.sendConversationMessage(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertSendConversationInput(input),
          )
        },
      ],
      [
        IPC_CHANNELS.realtimeListQueue,
        (event, conversationId) => {
          assertTrustedSender(event)
          return coreManager.listQueue(assertNonEmptyString(conversationId, 'conversationId'))
        },
      ],
      [
        IPC_CHANNELS.realtimeUpdateQueuedMessage,
        (event, conversationId, messageId, input) => {
          assertTrustedSender(event)
          return coreManager.updateQueuedMessage(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertNonEmptyString(messageId, 'messageId'),
            assertUpdateQueuedMessageInput(input),
          )
        },
      ],
      [
        IPC_CHANNELS.realtimeReorderQueuedMessages,
        (event, conversationId, input) => {
          assertTrustedSender(event)
          return coreManager.reorderQueuedMessages(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertReorderQueuedMessagesInput(input),
          )
        },
      ],
      [
        IPC_CHANNELS.realtimeDeleteQueuedMessage,
        (event, conversationId, messageId, input) => {
          assertTrustedSender(event)
          return coreManager.deleteQueuedMessage(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertNonEmptyString(messageId, 'messageId'),
            assertDeleteQueuedMessageInput(input),
          )
        },
      ],
      [
        IPC_CHANNELS.realtimeStopCurrent,
        (event, conversationId) => {
          assertTrustedSender(event)
          return coreManager.stopCurrent(assertNonEmptyString(conversationId, 'conversationId'))
        },
      ],
      [
        IPC_CHANNELS.realtimeStopTask,
        (event, taskId) => {
          assertTrustedSender(event)
          return coreManager.stopTask(assertNonEmptyString(taskId, 'taskId'))
        },
      ],
      [
        IPC_CHANNELS.realtimeCompactConversation,
        (event, conversationId, customInstructions) => {
          assertTrustedSender(event)
          if (customInstructions !== undefined && typeof customInstructions !== 'string') {
            throw new Error('Invalid customInstructions: expected string or undefined.')
          }
          return coreManager.compactConversation(
            assertNonEmptyString(conversationId, 'conversationId'),
            customInstructions,
          )
        },
      ],
      [
        IPC_CHANNELS.realtimePrepareTurnOver,
        (event, conversationId) => {
          assertTrustedSender(event)
          return coreManager.prepareTurnOver(assertNonEmptyString(conversationId, 'conversationId'))
        },
      ],
      [
        IPC_CHANNELS.realtimeTurnOver,
        (event, conversationId, input) => {
          assertTrustedSender(event)
          return coreManager.confirmTurnOver(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertConfirmTurnOverInput(input),
          )
        },
      ],
      [
        IPC_CHANNELS.cliAccountGetStatus,
        (event) => {
          assertTrustedSender(event)
          return coreManager.getCliAccountStatus()
        },
      ],
      [
        IPC_CHANNELS.cliAccountSetMiniMaxSource,
        (event, source) => {
          assertTrustedSender(event)
          return coreManager.setMiniMaxModelSource(assertMiniMaxModelSource(source))
        },
      ],
      [
        IPC_CHANNELS.cliAccountBeginCredentialEdit,
        (event, target) => {
          assertTrustedSender(event)
          return credentialManager.beginCredentialEdit(assertCredentialEditTarget(target))
        },
      ],
      [
        IPC_CHANNELS.cliAccountSetMiniMaxApiKey,
        (event, rawInput) => {
          assertTrustedSender(event)
          if (!rawInput || typeof rawInput !== 'object') {
            throw new Error('Invalid setMiniMaxApiKey input.')
          }
          const candidate = rawInput as Record<string, unknown>
          const credentialEditId = assertNonEmptyString(
            candidate.credentialEditId,
            'credentialEditId',
          )
          if (typeof candidate.saveAndUse !== 'boolean') {
            throw new Error('Invalid saveAndUse: expected boolean.')
          }
          const apiKey = credentialManager.consumeCredentialEdit(credentialEditId, {
            kind: 'minimax',
          })
          return coreManager.setMiniMaxApiKey({
            apiKey,
            saveAndUse: candidate.saveAndUse,
          })
        },
      ],
      [
        IPC_CHANNELS.cliAccountRemoveMiniMaxApiKey,
        (event) => {
          assertTrustedSender(event)
          return coreManager.removeMiniMaxApiKey()
        },
      ],
      [
        IPC_CHANNELS.cliAccountStartOAuth,
        async (event, rawInput): Promise<CliOAuthState> => {
          assertTrustedSender(event)
          const input = assertCliOAuthStartInput(rawInput)
          const started = await coreManager.startCliOAuth(input)
          if (started.state.state !== 'authorizing') {
            return started.state
          }
          const providerLabel = input.provider === 'minimax' ? 'MiniMax' : 'Codex'
          const completeUrl = started.launch?.verificationUrlComplete
          const baseUrl = started.launch?.verificationUrl
          const authUrl = completeUrl || baseUrl
          const userCode = started.launch?.userCode?.trim() || undefined

          if (!authUrl) {
            await coreManager
              .cancelCliOAuth({ provider: input.provider, attemptId: started.state.attemptId })
              .catch(() => undefined)
            return { state: 'failed', reason: '获取授权链接超时，请稍后重试。' }
          }

          if (started.state.interaction === 'browser') {
            try {
              await credentialManager.openExternalAuthorizationUrl(authUrl)
            } catch (err) {
              await coreManager
                .cancelCliOAuth({ provider: input.provider, attemptId: started.state.attemptId })
                .catch(() => undefined)
              return {
                state: 'failed',
                reason: err instanceof Error ? err.message : '无法打开浏览器授权页面',
              }
            }
            // If only a plain verificationUrl + separate userCode was provided, show the trusted
            // device confirmation window so the user can view/copy the userCode and confirm.
            if (!completeUrl && userCode) {
              let confirmed = false
              try {
                confirmed = await credentialManager.promptDeviceAuthorizationConfirmation({
                  providerLabel,
                  authorizationUrl: authUrl,
                  userCode,
                  autoOpenedBrowser: true,
                })
              } catch (err) {
                await coreManager
                  .cancelCliOAuth({ provider: input.provider, attemptId: started.state.attemptId })
                  .catch(() => undefined)
                return {
                  state: 'failed',
                  reason: err instanceof Error ? err.message : '打开授权确认窗口失败',
                }
              }
              if (!confirmed) {
                return coreManager.cancelCliOAuth({
                  provider: input.provider,
                  attemptId: started.state.attemptId,
                })
              }
              return coreManager.completeCliOAuth({
                provider: input.provider,
                attemptId: started.state.attemptId,
              })
            }
            return started.state
          }

          // Manual interaction: display safe URL + device userCode for user confirmation (no bogus code input).
          let confirmed = false
          try {
            confirmed = await credentialManager.promptDeviceAuthorizationConfirmation({
              providerLabel,
              authorizationUrl: authUrl,
              userCode,
              autoOpenedBrowser: false,
            })
          } catch (err) {
            await coreManager
              .cancelCliOAuth({ provider: input.provider, attemptId: started.state.attemptId })
              .catch(() => undefined)
            return {
              state: 'failed',
              reason: err instanceof Error ? err.message : '打开授权确认窗口失败',
            }
          }
          if (!confirmed) {
            return coreManager.cancelCliOAuth({
              provider: input.provider,
              attemptId: started.state.attemptId,
            })
          }
          return coreManager.completeCliOAuth({
            provider: input.provider,
            attemptId: started.state.attemptId,
          })
        },
      ],
      [
        IPC_CHANNELS.cliAccountCancelOAuth,
        (event, provider, attemptId) => {
          assertTrustedSender(event)
          return coreManager.cancelCliOAuth({
            provider: assertCliOAuthProvider(provider),
            attemptId: assertNonEmptyString(attemptId, 'attemptId'),
          })
        },
      ],
      [
        IPC_CHANNELS.cliAccountLogout,
        async (event, provider): Promise<CliOAuthState> => {
          assertTrustedSender(event)
          const res = await coreManager.logoutCliOAuth({
            provider: assertCliOAuthProvider(provider),
          })
          // Never forward Core's private logoutUrl to the Shell UI Renderer.
          return res.state
        },
      ],
      [
        IPC_CHANNELS.cliAccountListProviderPresets,
        (event) => {
          assertTrustedSender(event)
          return coreManager.listCliProviderPresets()
        },
      ],
      [
        IPC_CHANNELS.cliAccountListProviders,
        (event) => {
          assertTrustedSender(event)
          return coreManager.listCliProviders()
        },
      ],
      [
        IPC_CHANNELS.cliAccountCreateProvider,
        (event, rawDraft) => {
          assertTrustedSender(event)
          const draft = assertCliProviderDraft(rawDraft)
          return coreManager.createCliProvider(redeemCustomProviderDraft(draft))
        },
      ],
      [
        IPC_CHANNELS.cliAccountUpdateProvider,
        (event, id, rawUpdate) => {
          assertTrustedSender(event)
          const providerId = assertNonEmptyString(id, 'providerId')
          const update = assertCliProviderUpdate(rawUpdate)
          return coreManager.updateCliProvider(providerId, {
            expectedRevision: update.expectedRevision,
            provider: redeemCustomProviderDraft(update.provider, providerId),
          })
        },
      ],
      [
        IPC_CHANNELS.cliAccountDeleteProvider,
        (event, id, expectedRevision) => {
          assertTrustedSender(event)
          return coreManager.deleteCliProvider(assertNonEmptyString(id, 'providerId'), {
            expectedRevision: assertNonEmptyString(expectedRevision, 'expectedRevision'),
          })
        },
      ],
      [
        IPC_CHANNELS.cliAccountDiscoverProviderModels,
        (event, rawTarget, rawDraft) => {
          assertTrustedSender(event)
          const target = assertCliProviderCandidateTarget(rawTarget)
          const draft = assertCliProviderDraft(rawDraft)
          const providerId = target.kind === 'existing' ? target.providerId : undefined
          return coreManager.discoverCliProviderModels({
            target,
            provider: redeemCustomProviderDraft(draft, providerId),
          })
        },
      ],
      [
        IPC_CHANNELS.cliAccountSaveProviderCandidate,
        (event, candidateId, rawTarget, rawModelIds) => {
          assertTrustedSender(event)
          const validCandidateId = assertNonEmptyString(candidateId, 'candidateId')
          const target = assertCliProviderCandidateTarget(rawTarget)
          const modelIds = assertStringArray(rawModelIds, 'modelIds', MAX_PROVIDER_MODELS).map(
            (entry) => assertNonEmptyString(entry, 'modelIds[]'),
          )
          return coreManager.saveCliProviderCandidate(validCandidateId, { target, modelIds })
        },
      ],
      [
        IPC_CHANNELS.cliAccountTestProvider,
        (event, id, modelId) => {
          assertTrustedSender(event)
          const providerId = assertNonEmptyString(id, 'providerId')
          const validModelId =
            modelId !== undefined ? assertNonEmptyString(modelId, 'modelId') : undefined
          return coreManager.testCliProvider(
            providerId,
            validModelId ? { modelId: validModelId } : {},
          )
        },
      ],
      [
        IPC_CHANNELS.cliAccountListModels,
        (event, conversationId) => {
          assertTrustedSender(event)
          const validConversationId =
            conversationId !== undefined
              ? assertNonEmptyString(conversationId, 'conversationId')
              : undefined
          return coreManager.listCliModels(validConversationId)
        },
      ],
      [
        IPC_CHANNELS.cliAccountSelectModel,
        (event, rawSelection, conversationId) => {
          assertTrustedSender(event)
          const selection = assertCliModelSelection(rawSelection)
          const validConversationId =
            conversationId !== undefined
              ? assertNonEmptyString(conversationId, 'conversationId')
              : undefined
          return coreManager.selectCliModel({
            selection,
            ...(validConversationId ? { conversationId: validConversationId } : {}),
          })
        },
      ],
      [
        IPC_CHANNELS.cliAccountGetAdvisor,
        (event) => {
          assertTrustedSender(event)
          return coreManager.getCliAdvisor()
        },
      ],
      [
        IPC_CHANNELS.cliAccountSetAdvisorEnabled,
        (event, enabled) => {
          assertTrustedSender(event)
          if (typeof enabled !== 'boolean') {
            throw new Error('Invalid enabled: expected boolean.')
          }
          return coreManager.setCliAdvisorEnabled(enabled)
        },
      ],
      [
        IPC_CHANNELS.cliAccountSelectAdvisor,
        (event, rawModel) => {
          assertTrustedSender(event)
          return coreManager.selectCliAdvisor({
            model: assertCliModelSelection(rawModel, 'model'),
          })
        },
      ],
      [
        IPC_CHANNELS.cliSecurityGetPermissionMode,
        (event, conversationId) => {
          assertTrustedSender(event)
          const validConversationId =
            conversationId !== undefined
              ? assertNonEmptyString(conversationId, 'conversationId')
              : undefined
          return coreManager.getCliPermissionMode(validConversationId)
        },
      ],
      [
        IPC_CHANNELS.cliSecuritySetPermissionMode,
        (event, mode, conversationId) => {
          assertTrustedSender(event)
          const validMode = assertCliPermissionMode(mode)
          const validConversationId =
            conversationId !== undefined
              ? assertNonEmptyString(conversationId, 'conversationId')
              : undefined
          return coreManager.setCliPermissionMode({
            mode: validMode,
            ...(validConversationId ? { conversationId: validConversationId } : {}),
          })
        },
      ],
      [
        IPC_CHANNELS.cliSecurityGetPermissionOptions,
        (event, requestId) => {
          assertTrustedSender(event)
          return coreManager.getCliPermissionOptions(
            assertNonEmptyString(requestId, 'requestId'),
          )
        },
      ],
      [
        IPC_CHANNELS.cliSecurityReplyPermission,
        (event, requestId, decision) => {
          assertTrustedSender(event)
          return coreManager.replyCliPermission(
            assertNonEmptyString(requestId, 'requestId'),
            { decision: assertCliPermissionDecision(decision) },
          )
        },
      ],
      [
        IPC_CHANNELS.cliSecurityListRules,
        (event) => {
          assertTrustedSender(event)
          return coreManager.listCliPermissionRules()
        },
      ],
      [
        IPC_CHANNELS.cliSecurityChangeRule,
        (event, rawChange) => {
          assertTrustedSender(event)
          return coreManager.changeCliPermissionRule(assertCliPermissionRuleChange(rawChange))
        },
      ],
      [
        IPC_CHANNELS.cliSecurityGrantFolder,
        async (event, rawFolder, rawAccess): Promise<readonly FolderGrant[]> => {
          assertTrustedSender(event)
          const folder = assertFolderRef(rawFolder, 'folder')
          const access = assertFolderAccess(rawAccess, 'access')
          const canonicalPath = resolvedFolders.get(folder.id)
          if (!canonicalPath) {
            throw new Error(
              'Folder must be selected via chooseFolder or a native file drop before granting access.',
            )
          }
          const updated = await coreManager.grantFolder({
            folder,
            path: canonicalPath,
            access,
          })
          return updated.files.folders
        },
      ],
      [
        IPC_CHANNELS.cliSecurityRevokeFolder,
        async (event, rawFolderId): Promise<readonly FolderGrant[]> => {
          assertTrustedSender(event)
          const folderId = assertNonEmptyString(rawFolderId, 'folderId')
          const updated = await coreManager.updateSettings({
            kind: 'revoke-folder',
            folderId,
          })
          resolvedFolders.delete(folderId)
          return updated.files.folders
        },
      ],
      [
        IPC_CHANNELS.cliSecurityGetSandbox,
        (event) => {
          assertTrustedSender(event)
          return coreManager.getCliSandbox()
        },
      ],
      [
        IPC_CHANNELS.cliSecurityConfigureSandbox,
        (event, rawConfig) => {
          assertTrustedSender(event)
          return coreManager.configureCliSandbox(assertCliSandboxConfig(rawConfig))
        },
      ],
      [
        IPC_CHANNELS.cliChatSend,
        (event, conversationId, rawInput) => {
          assertTrustedSender(event)
          return coreManager.sendCliChat(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertCliChatSendInput(rawInput),
          )
        },
      ],
      [
        IPC_CHANNELS.cliChatGetPlan,
        (event, conversationId) => {
          assertTrustedSender(event)
          return coreManager.getCliPlan(assertNonEmptyString(conversationId, 'conversationId'))
        },
      ],
      [
        IPC_CHANNELS.cliChatGetGoal,
        (event, conversationId) => {
          assertTrustedSender(event)
          return coreManager.getCliGoal(assertNonEmptyString(conversationId, 'conversationId'))
        },
      ],
      [
        IPC_CHANNELS.cliChatCreateGoal,
        (event, conversationId, rawInput) => {
          assertTrustedSender(event)
          return coreManager.createCliGoal(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertCliGoalInput(rawInput),
          )
        },
      ],
      [
        IPC_CHANNELS.cliChatUpdateGoal,
        (event, conversationId, goalId, rawInput) => {
          assertTrustedSender(event)
          return coreManager.updateCliGoal(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertNonEmptyString(goalId, 'goalId'),
            assertCliGoalPatch(rawInput),
          )
        },
      ],
      [
        IPC_CHANNELS.cliChatDeleteGoal,
        (event, conversationId, goalId) => {
          assertTrustedSender(event)
          return coreManager.deleteCliGoal(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertNonEmptyString(goalId, 'goalId'),
          )
        },
      ],
      [
        IPC_CHANNELS.cliChatGetUsage,
        (event, conversationId) => {
          assertTrustedSender(event)
          return coreManager.getCliUsage(assertNonEmptyString(conversationId, 'conversationId'))
        },
      ],
      [
        IPC_CHANNELS.cliChatListSessions,
        (event, rawQuery) => {
          assertTrustedSender(event)
          return coreManager.listCliSessions(assertCliSessionListQuery(rawQuery))
        },
      ],
      [
        IPC_CHANNELS.cliChatGetSessionTree,
        (event, sessionId) => {
          assertTrustedSender(event)
          return coreManager.getCliSessionTree(assertNonEmptyString(sessionId, 'sessionId'))
        },
      ],
      [
        IPC_CHANNELS.cliChatReadSession,
        (event, sessionId) => {
          assertTrustedSender(event)
          return coreManager.readCliSession(assertNonEmptyString(sessionId, 'sessionId'))
        },
      ],
      [
        IPC_CHANNELS.cliChatUpdateSession,
        (event, sessionId, rawPatch) => {
          assertTrustedSender(event)
          return coreManager.updateCliSession(
            assertNonEmptyString(sessionId, 'sessionId'),
            assertCliSessionUpdatePatch(rawPatch),
          )
        },
      ],
      [
        IPC_CHANNELS.cliChatForkSession,
        (event, sessionId, rawInput) => {
          assertTrustedSender(event)
          return coreManager.forkCliSession(
            assertNonEmptyString(sessionId, 'sessionId'),
            assertCliSessionForkInput(rawInput),
          )
        },
      ],
      [
        IPC_CHANNELS.cliChatPreviewRewind,
        (event, sessionId, rawInput) => {
          assertTrustedSender(event)
          return coreManager.previewCliRewind(
            assertNonEmptyString(sessionId, 'sessionId'),
            assertCliSessionRewindInput(rawInput),
          )
        },
      ],
      [
        IPC_CHANNELS.cliChatRewindSession,
        (event, sessionId, previewId) => {
          assertTrustedSender(event)
          return coreManager.rewindCliSession(assertNonEmptyString(sessionId, 'sessionId'), {
            previewId: assertNonEmptyString(previewId, 'previewId'),
          })
        },
      ],
      [
        IPC_CHANNELS.cliChatEditMessage,
        (event, sessionId, messageId, text) => {
          assertTrustedSender(event)
          return coreManager.editCliMessage(
            assertNonEmptyString(sessionId, 'sessionId'),
            assertNonEmptyString(messageId, 'messageId'),
            { text: assertNonEmptyString(text, 'text') },
          )
        },
      ],
      [
        IPC_CHANNELS.cliChatAskBtw,
        (event, conversationId, rawInput) => {
          assertTrustedSender(event)
          return coreManager.askCliBtw(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertCliBtwInput(rawInput),
          )
        },
      ],
      [
        IPC_CHANNELS.cliChatGetBtw,
        (event, conversationId, btwId) => {
          assertTrustedSender(event)
          return coreManager.getCliBtw(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertNonEmptyString(btwId, 'btwId'),
          )
        },
      ],
      [
        IPC_CHANNELS.cliChatGetFlag,
        (event, flag) => {
          assertTrustedSender(event)
          return coreManager.getCliChatFlag(assertCliChatFlag(flag))
        },
      ],
      [
        IPC_CHANNELS.cliChatSetFlag,
        (event, flag, enabled) => {
          assertTrustedSender(event)
          if (typeof enabled !== 'boolean') {
            throw new Error('Invalid enabled: expected boolean.')
          }
          return coreManager.setCliChatFlag(assertCliChatFlag(flag), { enabled })
        },
      ],
      [
        IPC_CHANNELS.cliChatListCommands,
        (event, conversationId) => {
          assertTrustedSender(event)
          return coreManager.listCliCommands(
            assertNonEmptyString(conversationId, 'conversationId'),
          )
        },
      ],
      [
        IPC_CHANNELS.cliChatExecuteCommand,
        (event, conversationId, rawInput) => {
          assertTrustedSender(event)
          return coreManager.executeCliCommand(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertCliExecuteCommandInput(rawInput),
          )
        },
      ],
    ]

  for (const [channel, handler] of invokeHandlers) {
    ipcMain.handle(channel, handler)
  }

  const onSubscribe = (
    event: IpcMainEvent,
    payload: { subscriptionId?: unknown; afterCursor?: unknown },
  ) => {
    try {
      assertTrustedSender(event)
    } catch {
      return
    }
    const subscriptionId =
      typeof payload?.subscriptionId === 'string' && payload.subscriptionId.trim().length > 0
        ? payload.subscriptionId.trim()
        : undefined
    if (!subscriptionId) return

    const afterCursor =
      typeof payload?.afterCursor === 'string' && payload.afterCursor.trim().length > 0
        ? payload.afterCursor.trim()
        : undefined

    const sender = event.sender
    const contentsMap = ensureSubscriptionMapForContents(sender)

    // Replace existing subscription with the same ID if re-registered.
    contentsMap.get(subscriptionId)?.()

    const unsubscribe = coreManager.subscribeEvents(
      afterCursor ? { afterCursor } : {},
      (coreEvent: CoreEvent) => {
        if (sender.isDestroyed()) {
          unsubscribe()
          return
        }
        sender.send(IPC_CHANNELS.eventsData, { subscriptionId, event: coreEvent })
      },
    )
    contentsMap.set(subscriptionId, unsubscribe)
  }

  const onUnsubscribe = (event: IpcMainEvent, subscriptionId: unknown) => {
    try {
      assertTrustedSender(event)
    } catch {
      return
    }
    if (typeof subscriptionId !== 'string') return
    const contentsMap = subscriptionsByContents.get(event.sender.id)
    const unsubscribe = contentsMap?.get(subscriptionId)
    if (unsubscribe) {
      contentsMap?.delete(subscriptionId)
      unsubscribe()
    }
  }

  const onQueueSubscribe = (
    event: IpcMainEvent,
    payload: { subscriptionId?: unknown; conversationId?: unknown; afterCursor?: unknown },
  ) => {
    try {
      assertTrustedSender(event)
    } catch {
      return
    }
    const subscriptionId =
      typeof payload?.subscriptionId === 'string' && payload.subscriptionId.trim().length > 0
        ? payload.subscriptionId.trim()
        : undefined
    const conversationId =
      typeof payload?.conversationId === 'string' && payload.conversationId.trim().length > 0
        ? payload.conversationId.trim()
        : undefined
    if (!subscriptionId || !conversationId) return

    const afterCursor =
      typeof payload?.afterCursor === 'string' && payload.afterCursor.trim().length > 0
        ? payload.afterCursor.trim()
        : undefined

    const sender = event.sender
    const contentsMap = ensureSubscriptionMapForContents(sender)

    const key = `queue:${subscriptionId}`
    contentsMap.get(key)?.()

    const unsubscribe = coreManager.subscribeQueue(
      conversationId,
      afterCursor ? { afterCursor } : {},
      (queueEvent: ConversationQueueEvent) => {
        if (sender.isDestroyed()) {
          unsubscribe()
          return
        }
        sender.send(IPC_CHANNELS.realtimeQueueData, { subscriptionId, event: queueEvent })
      },
    )
    contentsMap.set(key, unsubscribe)
  }

  const onQueueUnsubscribe = (event: IpcMainEvent, subscriptionId: unknown) => {
    try {
      assertTrustedSender(event)
    } catch {
      return
    }
    if (typeof subscriptionId !== 'string') return
    const contentsMap = subscriptionsByContents.get(event.sender.id)
    const key = `queue:${subscriptionId}`
    const unsubscribe = contentsMap?.get(key)
    if (unsubscribe) {
      contentsMap?.delete(key)
      unsubscribe()
    }
  }

  const onLayoutMode = (event: IpcMainEvent, mode: unknown) => {
    try {
      assertTrustedSender(event)
    } catch {
      return
    }
    if (typeof mode === 'string' && VALID_LAYOUT_MODES.has(mode as ShellLayoutMode)) {
      onLayoutModeChange?.(mode as ShellLayoutMode)
    }
  }

  ipcMain.on(IPC_CHANNELS.eventsSubscribe, onSubscribe)
  ipcMain.on(IPC_CHANNELS.eventsUnsubscribe, onUnsubscribe)
  ipcMain.on(IPC_CHANNELS.realtimeQueueSubscribe, onQueueSubscribe)
  ipcMain.on(IPC_CHANNELS.realtimeQueueUnsubscribe, onQueueUnsubscribe)
  ipcMain.on(IPC_CHANNELS.shellLayoutMode, onLayoutMode)

  return () => {
    for (const [channel] of invokeHandlers) {
      ipcMain.removeHandler(channel)
    }
    ipcMain.removeListener(IPC_CHANNELS.eventsSubscribe, onSubscribe)
    ipcMain.removeListener(IPC_CHANNELS.eventsUnsubscribe, onUnsubscribe)
    ipcMain.removeListener(IPC_CHANNELS.realtimeQueueSubscribe, onQueueSubscribe)
    ipcMain.removeListener(IPC_CHANNELS.realtimeQueueUnsubscribe, onQueueUnsubscribe)
    ipcMain.removeListener(IPC_CHANNELS.shellLayoutMode, onLayoutMode)
    for (const contentsId of [...subscriptionsByContents.keys()]) {
      cleanupSubscriptionsForContents(contentsId)
    }
    for (const disposeLifecycle of lifecycleCleanupsByContents.values()) {
      disposeLifecycle()
    }
    lifecycleCleanupsByContents.clear()
    resolvedFolders.clear()
    credentialManager.dispose()
  }
}
