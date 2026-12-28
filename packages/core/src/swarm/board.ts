import type { SwarmMemberRole, SwarmMessage } from '@tiny-bunny/shared-contract';

import { HttpError } from '../server/validation.js';

const MEMBER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/u;
const MENTION_TOKEN_PATTERN = /(?:^|[\s([{"'`])@([a-z0-9][a-z0-9_-]{0,23})\b/giu;
const RESERVED_WORKER_NAMES = new Set(['all', 'coordinator', 'user', 'system']);

export function validateSwarmMemberName(
  rawName: string,
  options: { readonly allowCoordinator?: boolean } = {},
): string {
  const name = rawName.trim().toLowerCase();
  if (!name || !MEMBER_NAME_PATTERN.test(name)) {
    throw new HttpError(
      400,
      'INVALID_MEMBER_NAME',
      `Invalid member name "${rawName}": must match /^[a-z0-9][a-z0-9_-]{0,23}$/.`,
    );
  }
  if (options.allowCoordinator && name === 'coordinator') {
    return name;
  }
  if (RESERVED_WORKER_NAMES.has(name) || name.startsWith('coordinator-')) {
    throw new HttpError(
      400,
      'RESERVED_MEMBER_NAME',
      `Member name "${rawName}" is reserved (cannot be all, coordinator, coordinator-*, user, or system).`,
    );
  }
  return name;
}

export function buildShardedMemberNames(baseName: string, count: number): readonly string[] {
  const normalizedBase = validateSwarmMemberName(baseName);
  if (!Number.isInteger(count) || count < 1 || count > 32) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Shard count must be an integer between 1 and 32.');
  }
  const names: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    const candidate = `${normalizedBase}-${i}`;
    if (candidate.length > 24) {
      throw new HttpError(
        400,
        'INVALID_MEMBER_NAME',
        `Sharded member name "${candidate}" exceeds 24 characters; use a shorter base name.`,
      );
    }
    names.push(validateSwarmMemberName(candidate));
  }
  return names;
}

/** Extracts normalized lowercase `@mentions` from free text, merged with an explicit mentions list. */
export function extractMentions(
  body: string,
  explicitMentions?: readonly string[],
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string) => {
    const cleaned = raw.trim().replace(/^@+/u, '').toLowerCase();
    if (!cleaned || !MEMBER_NAME_PATTERN.test(cleaned)) return;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  };
  for (const item of explicitMentions ?? []) {
    if (typeof item === 'string') push(item);
  }
  MENTION_TOKEN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_TOKEN_PATTERN.exec(body)) !== null) {
    if (match[1]) push(match[1]);
  }
  return out;
}

export interface MentionResolutionMember {
  readonly id: string;
  readonly name: string;
  readonly groupId?: string;
  readonly role: SwarmMemberRole;
  readonly state: 'waiting' | 'working' | 'stopped' | 'killed';
}

export function assertBroadcastAllowed(
  mentions: readonly string[],
  authorType: 'user' | 'system' | SwarmMemberRole,
): void {
  if (!mentions.includes('all')) return;
  if (authorType === 'user' || authorType === 'system' || authorType === 'swarm-coordinator') {
    return;
  }
  throw new HttpError(
    403,
    'BROADCAST_FORBIDDEN',
    'Only the Swarm Coordinator or User may broadcast @all on the board. Mention specific teammate(s) instead.',
  );
}

/**
 * Resolves normalized mention tokens (`all`, member names, or sharded `groupId` prefixes)
 * to unique non-killed target member IDs, excluding the author itself.
 */
export function resolveMentionRecipientIds(input: {
  readonly mentions: readonly string[];
  readonly members: readonly MentionResolutionMember[];
  readonly authorMemberId?: string;
}): readonly string[] {
  const recipients = new Set<string>();
  const liveMembers = input.members.filter(
    (m) => m.state !== 'killed' && m.id !== input.authorMemberId,
  );

  for (const token of input.mentions) {
    if (token === 'all') {
      for (const m of liveMembers) {
        recipients.add(m.id);
      }
      continue;
    }
    let matchedExact = false;
    for (const m of liveMembers) {
      if (m.name.toLowerCase() === token) {
        recipients.add(m.id);
        matchedExact = true;
      }
    }
    if (!matchedExact) {
      for (const m of liveMembers) {
        if (m.groupId && m.groupId.toLowerCase() === token) {
          recipients.add(m.id);
        }
      }
    }
  }

  return [...recipients];
}

export function formatInitialBriefPrompt(input: {
  readonly swarmTitle: string;
  readonly swarmGoal: string;
  readonly memberName: string;
  readonly role: SwarmMemberRole;
  readonly workspacePath: string;
  readonly workspaceKind: string;
  readonly brief: string;
  readonly briefSeq: number;
  readonly parentName?: string;
}): string {
  const replyTarget = input.parentName || 'coordinator';
  const lines = [
    `[Swarm Assignment — "${input.swarmTitle}"]`,
    `Your roster name: ${input.memberName} (role: ${input.role})`,
    `Workspace (${input.workspaceKind}): ${input.workspacePath}`,
    `Swarm goal: ${input.swarmGoal}`,
    '',
    `[Board #${input.briefSeq}] Brief:`,
    input.brief,
    '',
    input.role === 'swarm-coordinator'
      ? 'Use `swarm` to spawn/manage specialists and `board` to coordinate. Call `swarm(action="finish", summary="...", deliverables=[...])` once verified complete.'
      : `Execute your assigned scope cleanly and report back via board(action="post", mentions=["${replyTarget}"], text="[done] <concise summary + verification>"). Do not post empty acknowledgements.`,
  ];
  return lines.join('\n');
}

export function formatDeliveriesInboxPrompt(input: {
  readonly memberName: string;
  readonly messages: readonly SwarmMessage[];
}): string {
  const lines: string[] = [
    `[Swarm Board Updates for @${input.memberName}]`,
  ];
  for (const msg of input.messages) {
    lines.push(`[#${msg.seq}] ${msg.authorName} (${msg.kind}): ${msg.body}`);
  }
  lines.push(
    '',
    'Respond on the board via `board(action="post", mentions=["<name>"], text="...")` when you have actionable results, answers, or questions. Refer to earlier posts by #<seq>.',
  );
  return lines.join('\n');
}
