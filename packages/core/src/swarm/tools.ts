import type { SwarmMemberRole } from '@tiny-bunny/shared-contract';
import type {
  LocalRuntimeHostToolContributionContext,
  LocalRuntimeHostToolContributor,
  LocalRuntimeTool,
  LocalRuntimeToolResult,
} from '../runtime-host.js';
import { FORBIDDEN_IDENTITY_SPOOF_FIELDS } from './board.js';
import type { SwarmService } from './service.js';

export type SwarmToolCallerScope =
  | { readonly kind: 'bunny-main' }
  | {
      readonly kind: 'member';
      readonly swarmId: string;
      readonly memberId: string;
      readonly role: SwarmMemberRole;
    };

const START_ELIGIBLE_AGENT_NAMES: ReadonlySet<string> = new Set([
  'bunny',
  'mavis',
  'main',
]);

function jsonToolResult(
  toolName: string,
  payload: unknown,
  isError = false,
): LocalRuntimeToolResult {
  const text = JSON.stringify(payload, null, 2);
  return {
    tool_name: toolName,
    text,
    content: [{ type: 'text', text }],
    details:
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : {},
    ...(isError ? { isError: true } : {}),
  };
}

function checkIdentitySpoofFields(
  input: Record<string, unknown>,
  toolName: string,
): LocalRuntimeToolResult | undefined {
  for (const field of FORBIDDEN_IDENTITY_SPOOF_FIELDS) {
    if (Object.hasOwn(input, field) && input[field] !== undefined) {
      return jsonToolResult(
        toolName,
        {
          ok: false,
          code: 'IDENTITY_SPOOF_REJECTED',
          error: `Field "${field}" is forbidden. Sender identity is bound strictly to the authenticated session.`,
        },
        true,
      );
    }
  }
  return undefined;
}

const SWARM_TOOL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: [
        'profiles',
        'start',
        'status',
        'add',
        'post',
        'read',
        'model',
        'stop',
        'kill',
        'title',
        'finish',
      ],
      description:
        'Swarm control action. Call action="profiles" first to inspect healthy worker profiles and live concurrency headroom before spawning.',
    },
    swarm_id: {
      type: 'string',
      description:
        'Target Swarm ID (required from Bunny for status/add/post/read/model/stop/kill/title/finish; auto-scoped inside a Swarm Coordinator).',
    },
    mode: {
      type: 'string',
      enum: ['direct-worker', 'team'],
      description:
        'Swarm mode for action="start": "direct-worker" runs a single heterogeneous/external worker with zero coordinator overhead; "team" launches an independent Coordinator + shared Board.',
    },
    goal: {
      type: 'string',
      description: 'Swarm goal (required for action="start").',
    },
    title: {
      type: 'string',
      description:
        'Short human-readable Swarm title (for action="start" or action="title").',
    },
    workspace_path: {
      type: 'string',
      description: 'Optional workspace directory override for action="start".',
    },
    worker_name: {
      type: 'string',
      description:
        'Optional roster name for the single worker in mode="direct-worker" (default: "worker").',
    },
    name: {
      type: 'string',
      description:
        'Member roster name (lowercase [a-z0-9][a-z0-9_-]{0,23}) for action="add", or target member for model/stop/kill.',
    },
    member: {
      type: 'string',
      description:
        'Target member name or ID for action="model", "stop", or "kill".',
    },
    role: {
      type: 'string',
      enum: ['worker', 'verifier', 'readonly'],
      description: 'Member role for action="add" (default: "worker").',
    },
    brief: {
      type: 'string',
      description:
        'Public assignment brief stating ownership, exclusions, and done criteria (for action="add").',
    },
    profile: {
      type: 'string',
      description:
        'Enabled worker profile ID returned by action="profiles" (for action="start", "add", or "model").',
    },
    model: {
      type: 'string',
      description:
        'Qualified "<providerId>/<modelId>" (permitted only when routingPolicy.mode is "profiles-and-allowlist").',
    },
    reasoning_effort: {
      type: 'string',
      enum: ['minimal', 'low', 'medium', 'high', 'xhigh'],
      description:
        'Optional reasoning effort level (minimal, low, medium, high, xhigh; trimmed per backend support).',
    },
    variant: {
      type: 'string',
      description: 'Optional model variant token.',
    },
    access: {
      type: 'string',
      enum: ['read', 'read-write'],
      description:
        'Workspace access mode ("read" enforces strict fail-closed read-only permissions).',
    },
    workspace: {
      type: 'string',
      enum: ['inherit', 'share'],
      description:
        '"inherit" shares the root workspace; "share" creates an isolated external Git worktree. Team read-write members default to "share" inside Git repositories (falling back to "inherit" in non-Git directories).',
    },
    limits: {
      type: 'object',
      additionalProperties: false,
      description:
        'Optional per-swarm limit overrides for action="start" (maxTurns, maxMembers, maxStallNudges, maxBodyChars).',
      properties: {
        maxTurns: { type: 'integer', minimum: 1, maximum: 1000 },
        maxMembers: { type: 'integer', minimum: 1, maximum: 64 },
        maxStallNudges: { type: 'integer', minimum: 1, maximum: 100 },
        maxBodyChars: { type: 'integer', minimum: 128, maximum: 200000 },
      },
    },
    priority: {
      type: 'string',
      enum: ['low', 'normal', 'high', 'urgent'],
      description: 'Queue scheduling priority under concurrency pressure.',
    },
    tasks: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Per-worker slice targets for sharded spawning (<name>-1..<name>-k). Mutually exclusive with "n".',
    },
    n: {
      type: 'integer',
      minimum: 1,
      maximum: 32,
      description:
        'Number of homogeneous worker copies to spawn (<name>-1..<name>-n). Mutually exclusive with "tasks".',
    },
    text: {
      type: 'string',
      description:
        'Board message text for action="post". Include @mentions to wake teammates.',
    },
    mentions: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional explicit mention names for action="post".',
    },
    kind: {
      type: 'string',
      enum: ['post', 'decision'],
      description: 'Message kind for action="post" (default: "post").',
    },
    since: {
      type: 'integer',
      minimum: 0,
      description:
        'Return messages with seq strictly greater than this number (for action="read").',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      description: 'Maximum number of messages to return (for action="read").',
    },
    seqs: {
      type: 'array',
      items: { type: 'integer', minimum: 1 },
      description:
        'Exact message sequence numbers to fetch (for action="read").',
    },
    summary: {
      type: 'string',
      description: 'Final verified summary for action="finish".',
    },
  },
} as const;

const SWARM_BOARD_TOOL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['read', 'post'],
      description:
        'Scoped board operation for team leaf members: "read" or "post".',
    },
    text: {
      type: 'string',
      description:
        'Message body for action="post". Use @mentions to wake peers or @coordinator.',
    },
    mentions: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Optional explicit recipient roster names for action="post" (cannot broadcast "all").',
    },
    kind: {
      type: 'string',
      enum: ['post', 'decision'],
      description: 'Message kind for action="post" (default: "post").',
    },
    since: {
      type: 'integer',
      minimum: 0,
      description:
        'Return messages with seq strictly greater than this number.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      description: 'Maximum number of messages to return.',
    },
    seqs: {
      type: 'array',
      items: { type: 'integer', minimum: 1 },
      description: 'Exact message sequence numbers to fetch.',
    },
  },
} as const;

export function createSwarmNativeTool(
  service: SwarmService,
  boundScope?: SwarmToolCallerScope,
): LocalRuntimeTool {
  return {
    def: {
      name: 'swarm',
      label: 'Swarm v2 Control',
      description:
        'Orchestrate Tiny Bunny Swarm v2 workers (`direct-worker` single-hop or `team` multi-agent with shared board). Always call action="profiles" first to inspect enabled profiles, cost tiers, and live concurrency headroom.',
      loading: 'default',
      ptcDirectOnly: true,
      schema: SWARM_TOOL_SCHEMA,
    },
    source: 'builtin',
    impl: {
      execute: async (ctx, input): Promise<LocalRuntimeToolResult> => {
        const spoofErr = checkIdentitySpoofFields(input, 'swarm');
        if (spoofErr) return spoofErr;
        try {
          const result = await service.executeSwarmTool(
            ctx.sessionId,
            input,
            boundScope,
          );
          return jsonToolResult('swarm', { ok: true, ...result }, false);
        } catch (error) {
          const code =
            error &&
            typeof error === 'object' &&
            typeof (error as { code?: unknown }).code === 'string'
              ? (error as { code: string }).code
              : 'SWARM_TOOL_ERROR';
          const message =
            error instanceof Error ? error.message : String(error);
          const details =
            error &&
            typeof error === 'object' &&
            (error as { details?: unknown }).details !== undefined
              ? { details: (error as { details?: unknown }).details }
              : {};
          return jsonToolResult(
            'swarm',
            { ok: false, code, error: message, ...details },
            true,
          );
        }
      },
    },
  };
}

export function createSwarmBoardTool(
  service: SwarmService,
  boundScope?: Extract<SwarmToolCallerScope, { kind: 'member' }>,
): LocalRuntimeTool {
  return {
    def: {
      name: 'swarm_board',
      label: 'Swarm Board',
      description:
        'Read or post messages on your team Swarm message board. Sender identity is strictly bound by Core.',
      loading: 'default',
      ptcDirectOnly: true,
      schema: SWARM_BOARD_TOOL_SCHEMA,
    },
    source: 'builtin',
    impl: {
      execute: async (ctx, input): Promise<LocalRuntimeToolResult> => {
        const spoofErr = checkIdentitySpoofFields(input, 'swarm_board');
        if (spoofErr) return spoofErr;
        try {
          const result = service.executeBoardTool(
            ctx.sessionId,
            input,
            boundScope,
          );
          return jsonToolResult('swarm_board', { ok: true, ...result }, false);
        } catch (error) {
          const code =
            error &&
            typeof error === 'object' &&
            typeof (error as { code?: unknown }).code === 'string'
              ? (error as { code: string }).code
              : 'SWARM_BOARD_ERROR';
          const message =
            error instanceof Error ? error.message : String(error);
          return jsonToolResult(
            'swarm_board',
            { ok: false, code, error: message },
            true,
          );
        }
      },
    },
  };
}

/**
 * U8 `hostToolContributor` for Swarm v2 (strictly fail-closed):
 * - If `SwarmStore` is closed or any lookup throws -> `[]`.
 * - Bunny / Main (`bunny`, `mavis`, `main`) ONLY when `context.sessionId === bunnyRootSessionId`
 *   -> `[swarm]` (`ptcDirectOnly: true`, bound to `'bunny-main'`).
 * - Active `team` Swarm Coordinator -> `[swarm]` (`ptcDirectOnly: true`, bound strictly to `{ kind: 'member', ... }`).
 * - Active `team` Leaf Member (`worker`, `verifier`, `readonly`) -> ONLY `[swarm_board]` (`read`/`post` only, bound strictly to `{ kind: 'member', ... }`; NEVER recursive `swarm`!).
 * - `direct-worker` members, killed/tombstoned member sessions, non-root `bunny` sessions, and non-Swarm subagents -> `[]`.
 */
export function createSwarmHostToolContributor(
  service: SwarmService,
): LocalRuntimeHostToolContributor {
  return (
    context: LocalRuntimeHostToolContributionContext,
  ): readonly LocalRuntimeTool[] => {
    if (service.store.isClosed()) {
      return [];
    }
    try {
      const member = service.findMemberByRuntimeSessionId(context.sessionId);
      if (member) {
        if (member.state === 'killed') {
          return [];
        }
        const swarm = service.store.getSwarm(member.swarmId);
        if (swarm?.status !== 'active') {
          return [];
        }
        if (swarm.mode === 'direct-worker') {
          return [];
        }
        const scope: Extract<SwarmToolCallerScope, { kind: 'member' }> = {
          kind: 'member',
          swarmId: member.swarmId,
          memberId: member.id,
          role: member.role,
        };
        if (member.role === 'coordinator') {
          return [createSwarmNativeTool(service, scope)];
        }
        // Team leaf workers receive scoped board read/post ONLY — never recursive `swarm` spawn.
        return [createSwarmBoardTool(service, scope)];
      }

      // Fail-closed: a tombstoned (deleted/revoked) Swarm member session MUST NEVER receive top-level Bunny tools.
      if (service.isTombstonedMemberSession(context.sessionId)) {
        return [];
      }

      const agentLower = context.agentName.trim().toLowerCase();
      if (!START_ELIGIBLE_AGENT_NAMES.has(agentLower)) {
        return [];
      }

      const bunnyRootSessionId = service.getBunnyRootSessionId()?.trim();
      if (!bunnyRootSessionId || context.sessionId !== bunnyRootSessionId) {
        return [];
      }

      return [createSwarmNativeTool(service, { kind: 'bunny-main' })];
    } catch {
      return [];
    }
  };
}
