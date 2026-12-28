import type {
  LocalRuntimeHostToolContributionContext,
  LocalRuntimeHostToolContributor,
  LocalRuntimeTool,
  LocalRuntimeToolResult,
} from '@mavis/local-runtime-v2/process-local';

import { TINY_BUNNY_SWARM_AGENT_NAMES } from '../agents/roles.js';
import type { SwarmService } from './service.js';

const SWARM_AGENT_NAME_SET: ReadonlySet<string> = new Set(
  Object.values(TINY_BUNNY_SWARM_AGENT_NAMES),
);

const START_ELIGIBLE_AGENT_NAMES: ReadonlySet<string> = new Set(['bunny', 'mavis', 'main']);

const FORBIDDEN_IDENTITY_SPOOF_FIELDS = [
  'fromMemberId',
  'authorMemberId',
  'authorName',
  'author',
  'asMember',
  'spoofMemberId',
] as const;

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
    ...(isError ? { isError: true } : {}),
  };
}

function assertNoIdentitySpoofFields(
  input: Record<string, unknown>,
  toolName: string,
): LocalRuntimeToolResult | undefined {
  for (const field of FORBIDDEN_IDENTITY_SPOOF_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(input, field) && input[field] !== undefined) {
      return jsonToolResult(
        toolName,
        {
          ok: false,
          code: 'IDENTITY_SPOOF_REJECTED',
          error: `Field "${field}" is forbidden. Sender identity is bound strictly to the authenticated runtime session.`,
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
      enum: ['start', 'add', 'status', 'model', 'stop', 'kill', 'title', 'finish'],
      description: 'Swarm control action to perform.',
    },
    goal: {
      type: 'string',
      description: 'Goal of the Swarm (required for action="start").',
    },
    title: {
      type: 'string',
      description: 'Short human-readable Swarm title (for action="start" or action="title").',
    },
    coordinatorMode: {
      type: 'string',
      enum: ['fork', 'attach'],
      description:
        'Coordinator launch mode for action="start" (Bunny always forks into a hidden coordinator; ordinary sessions default to fork).',
    },
    workspacePath: {
      type: 'string',
      description: 'Optional workspace directory override for action="start".',
    },
    name: {
      type: 'string',
      description:
        'Member roster name (lowercase [a-z0-9][a-z0-9_-]{0,23}) for action="add", or target member name for model/stop/kill.',
    },
    member: {
      type: 'string',
      description: 'Target member name or ID for action="model", "stop", or "kill" (omit for self on action="model").',
    },
    brief: {
      type: 'string',
      description: 'Public assignment brief stating ownership, exclusions, and done criteria (for action="add").',
    },
    role: {
      type: 'string',
      enum: ['worker', 'readonly', 'swarm-worker', 'swarm-readonly'],
      description: 'Member role template for action="add" (default: "worker").',
    },
    fork: {
      type: 'string',
      description:
        'Optional member name (e.g. "coordinator") whose conversation history the new member forks from.',
    },
    workspace: {
      type: 'string',
      enum: ['inherit', 'share', 'branch'],
      description:
        'Workspace isolation mode for action="add": "inherit" shares parent directory; "share" creates an isolated Git worktree outside the repo.',
    },
    access: {
      type: 'string',
      enum: ['read', 'write'],
      description: 'Workspace access mode for action="add" ("readonly" role enforces "read").',
    },
    model: {
      type: 'string',
      description:
        'Qualified "<providerId>/<modelId>" model to pin on action="add" or switch to on action="model".',
    },
    providerId: {
      type: 'string',
      description: 'Provider ID for action="model" (alternative to qualified "model").',
    },
    modelId: {
      type: 'string',
      description: 'Model ID for action="model" (alternative to qualified "model").',
    },
    variant: {
      type: 'string',
      description: 'Optional model variant for action="model".',
    },
    effort: {
      type: 'string',
      description: 'Optional thinking effort level for action="model".',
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
    summary: {
      type: 'string',
      description: 'Final verified summary for action="finish".',
    },
    deliverables: {
      type: 'array',
      items: { type: 'string' },
      description: 'Verified deliverable paths or references for action="finish".',
    },
  },
} as const;

const BOARD_TOOL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['post', 'read'],
      description: 'Shared board operation: "post" to publish a message, "read" to read messages.',
    },
    text: {
      type: 'string',
      description: 'Message body for action="post". Include @mentions to wake specific teammates.',
    },
    mentions: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Optional explicit recipient roster names (merged with @mentions parsed from text). Only Coordinator may use "all".',
    },
    kind: {
      type: 'string',
      enum: ['post', 'decision'],
      description: 'Message kind for action="post" (default: "post").',
    },
    urgent: {
      type: 'boolean',
      description:
        'When true, attempts mid-turn steer if target is currently working; normal mentions queue in Core Inbox.',
    },
    after: {
      type: 'integer',
      minimum: 0,
      description: 'Return messages with seq strictly greater than this number (for action="read").',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      description: 'Maximum number of board messages to return (default: 20).',
    },
  },
} as const;

export function createSwarmTool(service: SwarmService): LocalRuntimeTool {
  return {
    def: {
      name: 'swarm',
      label: 'Swarm Control',
      description:
        'Manage a Tiny Bunny Swarm: start a Swarm from Bunny or a conversation, add/shard workers or helpers, inspect status, hot-switch member models, stop/kill members, rename title, or finish.',
      loading: 'default',
      ptcDirectOnly: true,
      schema: SWARM_TOOL_SCHEMA,
    },
    source: 'builtin',
    impl: {
      execute: async (ctx, input): Promise<LocalRuntimeToolResult> => {
        const spoofErr = assertNoIdentitySpoofFields(input, 'swarm');
        if (spoofErr) return spoofErr;
        try {
          const result = await service.executeSwarmTool(ctx.sessionId, input);
          return jsonToolResult('swarm', { ok: true, ...result }, false);
        } catch (error) {
          const code =
            error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
              ? (error as { code: string }).code
              : 'SWARM_TOOL_ERROR';
          const message = error instanceof Error ? error.message : String(error);
          return jsonToolResult('swarm', { ok: false, code, error: message }, true);
        }
      },
    },
  };
}

export function createBoardTool(service: SwarmService): LocalRuntimeTool {
  return {
    def: {
      name: 'board',
      label: 'Swarm Message Board',
      description:
        'Read or post messages on the shared Swarm message board. Sender identity is bound strictly to your runtime session; use @mentions to wake teammates who need to act next.',
      loading: 'default',
      ptcDirectOnly: true,
      schema: BOARD_TOOL_SCHEMA,
    },
    source: 'builtin',
    impl: {
      execute: async (ctx, input): Promise<LocalRuntimeToolResult> => {
        const spoofErr = assertNoIdentitySpoofFields(input, 'board');
        if (spoofErr) return spoofErr;
        try {
          const result = await service.executeBoardTool(ctx.sessionId, input);
          return jsonToolResult('board', { ok: true, ...result }, false);
        } catch (error) {
          const code =
            error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
              ? (error as { code: string }).code
              : 'BOARD_TOOL_ERROR';
          const message = error instanceof Error ? error.message : String(error);
          return jsonToolResult('board', { ok: false, code, error: message }, true);
        }
      },
    },
  };
}

/**
 * Builds the U7 `hostToolContributor` callback wired into `createLocalRuntimeHostV2`.
 * - Swarm members (and Swarm role capability captures) receive `[swarm, board]`.
 * - Bunny main session and eligible ordinary sessions receive `[swarm]` (for Turn-1 `action="start"`).
 * - Other agents (MiniApp details, planner, worker-lite, worker-full, killed members) receive `[]`.
 */
export function createSwarmHostToolContributor(
  service: SwarmService,
): LocalRuntimeHostToolContributor {
  const swarmTool = createSwarmTool(service);
  const boardTool = createBoardTool(service);

  return (context: LocalRuntimeHostToolContributionContext): readonly LocalRuntimeTool[] => {
    const activeMember = service.findActiveMemberByRuntimeSessionId(context.sessionId);
    if (activeMember) {
      return [swarmTool, boardTool];
    }

    const isSyntheticCapture =
      context.sessionId.startsWith('session-agent-capture:') ||
      context.turnId.startsWith('session-agent-capture:');
    if (isSyntheticCapture && SWARM_AGENT_NAME_SET.has(context.agentName)) {
      // Synthetic capability capture (`session-agent-capture:...`) for Swarm role registration.
      return [swarmTool, boardTool];
    }

    if (service.isSessionEligibleToStartSwarm(context.sessionId, context.agentName)) {
      return [swarmTool];
    }

    if (
      isSyntheticCapture &&
      START_ELIGIBLE_AGENT_NAMES.has(context.agentName)
    ) {
      return [swarmTool];
    }

    return [];
  };
}
