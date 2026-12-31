/** Private Electron Main ↔ Core transport contract for Swarm v2 orchestration. */

import type {
  SwarmAddMemberInput,
  SwarmAddMemberResult,
  SwarmDecisionRecord,
  SwarmDecisionResolveInput,
  SwarmDeleteResult,
  SwarmFinishInput,
  SwarmMemberRecord,
  SwarmMessage,
  SwarmMessagesQuery,
  SwarmPostMessageInput,
  SwarmSnapshot,
  SwarmStartInput,
  SwarmSummary,
  SwarmSwitchModelInput,
} from '../../shared-contract/src/swarm.js';

export interface CoreSwarmDecisionsQuery {
  readonly pendingOnly?: boolean;
}

export interface CoreSwarmDeleteQuery {
  readonly force?: boolean;
}

export interface CoreSwarmApi {
  'GET /v1/swarms': { response: readonly SwarmSummary[] };
  'POST /v1/swarms': {
    body: SwarmStartInput;
    response: SwarmSnapshot;
  };
  'GET /v1/swarms/:id': {
    params: { id: string };
    response: SwarmSnapshot;
  };
  'GET /v1/swarms/:id/messages': {
    params: { id: string };
    query?: SwarmMessagesQuery;
    response: readonly SwarmMessage[];
  };
  'POST /v1/swarms/:id/messages': {
    params: { id: string };
    body: SwarmPostMessageInput;
    response: SwarmMessage;
  };
  'POST /v1/swarms/:id/stop': {
    params: { id: string };
    response: SwarmSnapshot;
  };
  'POST /v1/swarms/:id/finish': {
    params: { id: string };
    body?: SwarmFinishInput;
    response: SwarmSnapshot;
  };
  'DELETE /v1/swarms/:id': {
    params: { id: string };
    query?: CoreSwarmDeleteQuery;
    response: SwarmDeleteResult;
  };
  'GET /v1/swarms/:id/decisions': {
    params: { id: string };
    query?: CoreSwarmDecisionsQuery;
    response: readonly SwarmDecisionRecord[];
  };
  'POST /v1/swarms/:id/decisions/:decisionId': {
    params: { id: string; decisionId: string };
    body: SwarmDecisionResolveInput;
    response: SwarmDecisionRecord;
  };
  'POST /v1/swarms/:id/members': {
    params: { id: string };
    body: SwarmAddMemberInput;
    response: SwarmAddMemberResult;
  };
  'POST /v1/swarms/:id/members/:memberId/stop': {
    params: { id: string; memberId: string };
    response: SwarmMemberRecord;
  };
  'POST /v1/swarms/:id/members/:memberId/kill': {
    params: { id: string; memberId: string };
    response: SwarmSnapshot;
  };
  'POST /v1/swarms/:id/members/:memberId/model': {
    params: { id: string; memberId: string };
    body: SwarmSwitchModelInput;
    response: SwarmMemberRecord;
  };
}
