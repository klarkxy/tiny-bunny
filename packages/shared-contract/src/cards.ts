import type { Source, Timestamp } from './conversation.js';

export interface SwarmCardMeta {
  readonly swarmId: string;
  readonly memberId: string;
  readonly memberName: string;
}

interface RequestBase {
  id: string;
  at: Timestamp;
  source: Source;
  /** Human-readable who / what / why, even for a grouped request. */
  requester: string;
  target: string;
  action: string;
  reason?: string;
  /** Grouped by Core only; reply once to this card's id. */
  items?: readonly string[];
  /** Present when this decision card originated from a Swarm member. */
  swarmMeta?: SwarmCardMeta;
}
export type PermissionReply = 'allow-once' | 'deny';
export interface QuestionOption {
  id: string;
  label: string;
  description?: string;
}
export type Question = { id: string; prompt: string; required: boolean } & (
  | { kind: 'single' | 'multiple'; options: readonly QuestionOption[] }
  | { kind: 'text'; placeholder?: string }
);
export type Answer = { questionId: string } & (
  | { kind: 'single'; optionId: string }
  | { kind: 'multiple'; optionIds: readonly string[] }
  | { kind: 'text'; text: string }
);
export type PermissionResponse = { reply: PermissionReply };
export type QuestionResponse = { answers: readonly Answer[] };

type Resolution<T> =
  { state: 'pending' | 'expired' } | ({ state: 'answered' } & T);
export type PermissionCard = RequestBase & {
  kind: 'permission';
} & Resolution<PermissionResponse>;
export type QuestionCard = RequestBase & {
  kind: 'question';
  questions: readonly Question[];
} & Resolution<QuestionResponse>;
export type InlineCard = PermissionCard | QuestionCard;
export type DecisionCard = InlineCard;
