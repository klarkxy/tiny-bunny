/** Private Electron Main ↔ Core Swarm HTTP transport contract. Never import from Renderer. */
import type {
  SwarmAddMemberInput,
  SwarmAddMemberResult,
  SwarmDetail,
  SwarmFinishInput,
  SwarmMember,
  SwarmMemberChatInput,
  SwarmMemberMessage,
  SwarmMemberModelInput,
  SwarmMemberModelResult,
  SwarmMessage,
  SwarmPostMessageInput,
  SwarmStartInput,
  SwarmSummary,
  SwarmWorkspaceCleanupInput,
  SwarmWorkspaceCleanupResult,
} from '../../shared-contract/src/swarm.js'

type Get<T, Q = never> = { response: T } & ([Q] extends [never] ? {} : { query: Q })
type Command<B = never, R = void> = { response: R } & ([B] extends [never] ? {} : { body: B })
type ById<T> = T & { params: { id: string } }
type ByMember<T> = T & { params: { id: string; memberId: string } }
type ByWorkspace<T> = T & { params: { id: string; workspaceId: string } }

export interface SwarmCoreApi {
  'GET /v1/swarms': Get<readonly SwarmSummary[]>
  'POST /v1/swarms': Command<SwarmStartInput, SwarmDetail>
  'GET /v1/swarms/:id': ById<Get<SwarmDetail>>
  'POST /v1/swarms/:id/messages': ById<Command<SwarmPostMessageInput, SwarmMessage>>
  'POST /v1/swarms/:id/members': ById<Command<SwarmAddMemberInput, SwarmAddMemberResult>>
  'GET /v1/swarms/:id/members/:memberId/messages': ByMember<Get<readonly SwarmMemberMessage[]>>
  'POST /v1/swarms/:id/members/:memberId/chat': ByMember<Command<SwarmMemberChatInput, SwarmMember>>
  'POST /v1/swarms/:id/members/:memberId/model': ByMember<
    Command<SwarmMemberModelInput, SwarmMemberModelResult>
  >
  'POST /v1/swarms/:id/members/:memberId/stop': ByMember<Command<never, SwarmMember>>
  'POST /v1/swarms/:id/members/:memberId/kill': ByMember<Command<never, SwarmDetail>>
  'POST /v1/swarms/:id/finish': ById<Command<SwarmFinishInput, SwarmDetail>>
  'POST /v1/swarms/:id/workspaces/:workspaceId/cleanup': ByWorkspace<
    Command<SwarmWorkspaceCleanupInput, SwarmWorkspaceCleanupResult>
  >
}
