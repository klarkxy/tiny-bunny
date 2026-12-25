/** Main ↔ Core only. Not re-exported by the Renderer entry. SSOT §5 draft. */
import type { ChatMessage, HistoryEntry, Wish } from './conversation.js'
import type { PermissionResponse, QuestionResponse } from './cards.js'
import type { CoreEvent, EventSubscription } from './events.js'
import type { Settings, SettingsChange } from './settings.js'
import type { LibraryItem, MiniApp, Task } from './workspace.js'
import type { DetailTurnOver } from './bridge.js'

type Get<T, Q = never> = { response: T } & ([Q] extends [never] ? {} : { query: Q })
type Command<B = never, R = void> = { response: R } & ([B] extends [never] ? {} : { body: B })
type ById<T> = T & { params: { id: string } }

/** Protocol-specific arguments/results are supplied by the trusted MiniApp adapter. */
export interface MiniAppCall<Args = unknown> {
  method: 'message.append' | `agent.${string}` | `window.${string}`
  args: Args
}
export interface CoreApi<Call extends MiniAppCall = MiniAppCall, Result = unknown> {
  'GET /v1/events': { query: EventSubscription; event: CoreEvent }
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
  'POST /v1/miniapps/:id/open': ById<Command<never, { viewToken: string }>>
  'POST /v1/miniapps/:id/stop': ById<Command>
  'POST /v1/miniapps/:id/bridge': ById<Command<Call, Result>>
  'GET /v1/settings': Get<Settings>
  'PUT /v1/settings': Command<SettingsChange, Settings>
}
