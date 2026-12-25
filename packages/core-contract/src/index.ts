/** Private Electron Main ↔ Core transport contract. Never import from Renderer. */
import type { ChatMessage, HistoryEntry, Wish } from '../../shared-contract/src/conversation.js'
import type { PermissionResponse, QuestionResponse } from '../../shared-contract/src/cards.js'
import type { CoreEvent, EventSubscription } from '../../shared-contract/src/events.js'
import type { Settings, SettingsChange } from '../../shared-contract/src/settings.js'
import type { DetailState, LibraryItem, MiniApp, Task } from '../../shared-contract/src/workspace.js'
import type { FolderRef } from '../../shared-contract/src/conversation.js'
import type { DetailTurnOver } from '../../shared-contract/src/bridge.js'

type Get<T, Q = never> = { response: T } & ([Q] extends [never] ? {} : { query: Q })
type Command<B = never, R = void> = { response: R } & ([B] extends [never] ? {} : { body: B })
type ById<T> = T & { params: { id: string } }

export interface CoreLaunchCoordinates {
  origin: string
  port: number
}
export interface CoreIpcDescriptor {
  schemaVersion: 1
  pid: number
  origin: string
  port: number
  ownerToken: string
}

/** Protocol-specific arguments/results are supplied by the trusted MiniApp adapter. */
export interface MiniAppCall<Args = unknown> {
  method: 'message.append' | `agent.${string}` | `window.${string}`
  args: Args
}

/** Manifest `surface.window` declaration aligned with MiniMax Code 3.1.2+. */
export interface MiniAppSurfaceWindowSpec {
  readonly width?: number
  readonly height?: number
  readonly minWidth?: number
  readonly minHeight?: number
  readonly resizable?: boolean
  readonly frame?: boolean
  readonly transparent?: boolean
  readonly alwaysOnTop?: boolean
  readonly skipTaskbar?: boolean
  readonly clickThrough?: boolean
}

export type MiniAppAgentAccessScope = 'session.run' | 'session.read'

export interface MiniAppLoopbackHeader {
  readonly name: string
  readonly value: string
}

/**
 * Main-process-only launch coordinates redeemed once from a `viewToken`.
 * NEVER forward this object or any of its credentials to the Shell UI Renderer.
 */
export interface MiniAppLaunchCoordinates {
  readonly appId: string
  readonly displayName: string
  readonly origin: string
  readonly port: number
  readonly surfacePath: string
  readonly generation: string
  readonly loopbackHeader: MiniAppLoopbackHeader
  readonly surfaceWindow?: MiniAppSurfaceWindowSpec
  readonly agentAccess?: readonly MiniAppAgentAccessScope[]
}

export interface MiniAppOpenResponse {
  readonly viewToken: string
}

export interface MiniAppLaunchRedeemInput {
  readonly viewToken: string
}

export type MiniAppBridgeErrorCode =
  | 'user_cancelled'
  | 'invalid_request'
  | 'text_too_large'
  | 'not_allowed'
  | 'target_unavailable'
  | 'not_permitted'
  | 'inline_mode'
  | 'busy'
  | 'result_unknown'

export interface MiniAppMessageAppendArgs {
  readonly text: string
  /** Set true ONLY after Electron Main obtains explicit per-call user confirmation. */
  readonly confirmed: boolean
}

export interface MiniAppMessageAppendResult {
  readonly appended: true
  readonly draftLength: number
}

export interface MiniAppWindowOptions {
  readonly width: number
  readonly height: number
  readonly minWidth: number
  readonly minHeight: number
  readonly x: number
  readonly y: number
  readonly visible: boolean
  readonly resizable: boolean
  readonly frame: boolean
  readonly transparent: boolean
  readonly alwaysOnTop: boolean
  readonly clickThrough: boolean
  readonly skipTaskbar: boolean
}

export type MiniAppWindowState =
  | { readonly mode: 'inline' }
  | { readonly mode: 'window'; readonly window: MiniAppWindowOptions }

export type MiniAppWindowPatch = Partial<{
  mode: 'inline' | 'window'
  width: number
  height: number
  x: number
  y: number
  visible: boolean
  resizable: boolean
  alwaysOnTop: boolean
  clickThrough: boolean
  skipTaskbar: boolean
}>

/** Main-process-only presenter & runtime lifecycle signal (never forwarded to Shell UI Renderer). */
export interface MiniAppPresenterSignal {
  readonly kind: 'open' | 'close' | 'generation.changed'
  readonly appId: string
  readonly sessionId?: string
  readonly viewToken?: string
  readonly generation?: string
  readonly at: string
}

export interface CoreApi<Call extends MiniAppCall = MiniAppCall, Result = unknown> {
  'GET /v1/events': { query: EventSubscription; event: CoreEvent }
  'GET /v1/snapshot': Get<CoreSnapshot>
  'POST /v1/wish': Command<Wish>
  'POST /v1/turn-over': Command
  'POST /v1/stop': Command
  'POST /v1/permissions/:id': ById<Command<PermissionResponse>>
  'POST /v1/questions/:id': ById<Command<QuestionResponse>>
  'GET /v1/tasks': Get<readonly Task[]>
  'GET /v1/library': Get<readonly LibraryItem[]>
  'GET /v1/history/search': Get<readonly HistoryEntry[], { q: string }>
  'GET /v1/sessions/:id/messages': ById<Get<readonly ChatMessage[]>>
  'POST /v1/miniapps/:id/chat': ById<Command<Wish>>
  'POST /v1/miniapps/:id/turn-over': ById<Command<DetailTurnOver>>
  'GET /v1/miniapps': Get<readonly MiniApp[]>
  'GET /v1/miniapps/:id/detail': ById<Get<DetailState>>
  'POST /v1/miniapps/:id/open': ById<Command<never, MiniAppOpenResponse>>
  'POST /v1/miniapps/:id/launch': ById<Command<MiniAppLaunchRedeemInput, MiniAppLaunchCoordinates>>
  'POST /v1/miniapps/:id/stop': ById<Command>
  'PUT /v1/miniapps/:id/plugins': ById<Command<{ pluginIds: readonly string[] }>>
  'POST /v1/miniapps/:id/bridge': ById<Command<Call, Result>>
  'GET /v1/miniapps/signals': { query: EventSubscription; event: MiniAppPresenterSignal }
  'GET /v1/settings': Get<Settings>
  'PUT /v1/settings': Command<SettingsChange, Settings>
  'POST /v1/folders/grants': Command<FolderGrantInput, Settings>
  'POST /v1/notices/:id/read': ById<Command>
}

export interface CoreSnapshot {
  state: import('../../shared-contract/src/workspace.js').ShellState
  cursor: import('../../shared-contract/src/events.js').Cursor
}
export interface FolderGrantInput {
  folder: FolderRef
  /** Canonical host-resolved path; Core persists it only in private settings storage. */
  path: string
  access: import('../../shared-contract/src/settings.js').FolderGrant['access']
}
