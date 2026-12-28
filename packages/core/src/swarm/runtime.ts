import { randomUUID } from 'node:crypto';

import type {
  SwarmMemberMessage,
  SwarmMemberToolCall,
} from '@tiny-bunny/shared-contract';
import type {
  TrustedAgentConversationForkInput,
  TrustedAgentConversationForkResult,
  TrustedAgentForkRoleMigration,
} from '@mavis/local-runtime-v2/cli-service';
import type { SessionStreamFrameView } from '@mavis/local-runtime-v2/cli-service';

import type { TinyBunnyRuntimeHost } from '../runtime-host.js';
import { HttpError } from '../server/validation.js';
import type { SwarmDeliveryRow, SwarmMemberRow, SwarmRow } from './store.js';
import type { SwarmSteerAttemptResult, SwarmTurnExecutionResult } from './scheduler.js';

export interface SwarmModelSpecInput {
  readonly model?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly variant?: string;
  readonly effort?: string;
}

export interface SwarmResolvedModelSpec {
  readonly providerId: string;
  readonly modelId: string;
  readonly qualified: string;
  readonly variant?: string;
  readonly effort?: string;
}

export interface SwarmOfflineTurnContext {
  readonly swarm: SwarmRow;
  readonly member: SwarmMemberRow;
  readonly turnId: string;
  readonly prompt: string;
  readonly signal: AbortSignal;
}

export type SwarmOfflineTurnExecutor = (
  ctx: SwarmOfflineTurnContext,
) => Promise<SwarmTurnExecutionResult>;

export interface SwarmRuntimeAdapterDeps {
  readonly getLiveRuntimeHost: () => TinyBunnyRuntimeHost | undefined;
  readonly ensureLiveRuntime: () => Promise<TinyBunnyRuntimeHost | undefined>;
  readonly isOfflineMode: () => boolean;
  readonly resolveRuntimeProviderId: (providerId: string) => string;
  readonly offlineTurnExecutor?: SwarmOfflineTurnExecutor;
}

export function parseSwarmModelSpec(
  input: SwarmModelSpecInput,
  resolveProviderId: (providerId: string) => string,
): SwarmResolvedModelSpec {
  let providerId = input.providerId?.trim() ?? '';
  let modelId = input.modelId?.trim() ?? '';

  if (input.model?.trim()) {
    const raw = input.model.trim();
    const slash = raw.indexOf('/');
    if (slash <= 0 || slash === raw.length - 1) {
      throw new HttpError(
        400,
        'INVALID_MODEL_SPEC',
        `Model "${raw}" must be formatted as "<providerId>/<modelId>".`,
      );
    }
    providerId = raw.slice(0, slash).trim();
    modelId = raw.slice(slash + 1).trim();
  }

  if (!providerId || !modelId) {
    throw new HttpError(
      400,
      'INVALID_MODEL_SPEC',
      'Model selection requires either qualified "model" ("<providerId>/<modelId>") or both "providerId" and "modelId".',
    );
  }

  const runtimeProviderId = resolveProviderId(providerId);
  return {
    providerId: runtimeProviderId,
    modelId,
    qualified: `${runtimeProviderId}/${modelId}`,
    ...(input.variant !== undefined ? { variant: input.variant } : {}),
    ...(input.effort?.trim() ? { effort: input.effort.trim() } : {}),
  };
}

function extractStreamUpdate(frame: SessionStreamFrameView): {
  readonly textDelta?: string;
  readonly finalText?: string;
  readonly error?: string;
  readonly done?: boolean;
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
          : 'Swarm runtime stream error';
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
        return { finalText: content };
      }
    }
  }

  return {};
}

function clipSummary(raw: unknown, maxLen = 280): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= maxLen ? trimmed : `${trimmed.slice(0, maxLen - 1)}…`;
}

function projectUpstreamMessages(
  rawMessages: readonly Record<string, unknown>[],
  sessionId: string,
): SwarmMemberMessage[] {
  const out: SwarmMemberMessage[] = [];
  for (let i = 0; i < rawMessages.length; i += 1) {
    const rec = rawMessages[i]!;
    const roleRaw = typeof rec.role === 'string' ? rec.role.toLowerCase() : '';
    const role: SwarmMemberMessage['role'] =
      roleRaw === 'user'
        ? 'user'
        : roleRaw === 'assistant'
          ? 'assistant'
          : roleRaw === 'tool' || roleRaw === 'toolresult'
            ? 'tool'
            : 'system';

    const id =
      typeof rec.msgId === 'string' && rec.msgId.trim()
        ? rec.msgId.trim()
        : typeof rec.id === 'string' && rec.id.trim()
          ? rec.id.trim()
          : `sm-${sessionId.slice(-8)}-${i}`;
    const ts =
      typeof rec.timestamp === 'number' && Number.isFinite(rec.timestamp) && rec.timestamp > 0
        ? new Date(rec.timestamp).toISOString()
        : new Date().toISOString();
    const text =
      typeof rec.msgContent === 'string'
        ? rec.msgContent
        : typeof rec.content === 'string'
          ? rec.content
          : '';

    const rawToolCalls = Array.isArray(rec.toolCalls)
      ? rec.toolCalls
      : Array.isArray(rec.tool_calls)
        ? rec.tool_calls
        : [];
    const toolCalls: SwarmMemberToolCall[] = [];
    for (let t = 0; t < rawToolCalls.length; t += 1) {
      const tc = rawToolCalls[t];
      if (!tc || typeof tc !== 'object') continue;
      const tcRec = tc as Record<string, unknown>;
      const tcName =
        typeof tcRec.name === 'string'
          ? tcRec.name
          : typeof (tcRec.function as Record<string, unknown> | undefined)?.name === 'string'
            ? String((tcRec.function as Record<string, unknown>).name)
            : 'tool';
      const tcId =
        typeof tcRec.id === 'string' && tcRec.id.trim() ? tcRec.id.trim() : `${id}-tc-${t}`;
      const inputSummary = clipSummary(
        tcRec.arguments ??
          tcRec.input ??
          (tcRec.function as Record<string, unknown> | undefined)?.arguments,
      );
      const outputSummary = clipSummary(tcRec.output ?? tcRec.result);
      const status: SwarmMemberToolCall['status'] =
        tcRec.isError === true || tcRec.status === 'error'
          ? 'error'
          : tcRec.status === 'running'
            ? 'running'
            : 'ok';
      toolCalls.push({
        id: tcId,
        name: tcName,
        ...(inputSummary ? { inputSummary } : {}),
        ...(outputSummary ? { outputSummary } : {}),
        status,
      });
    }

    if (!text.trim() && toolCalls.length === 0 && role !== 'tool') {
      continue;
    }

    out.push({
      id,
      at: ts,
      role,
      text,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    });
  }
  return out;
}

/**
 * Runtime integration boundary for Swarm sessions:
 * - Wraps U6 (`forkTrustedAgentConversation`), `createSession`, `sendMessage`, `steer`,
 *   `abortSession`, `getMessages`, and verified `selectModel` read-back.
 * - Provides deterministic offline fallback storage when `runtimeMode === 'offline'`.
 */
export class SwarmRuntimeAdapter {
  private readonly deps: SwarmRuntimeAdapterDeps;
  private readonly offlineSessions = new Map<
    string,
    {
      model?: string;
      messages: SwarmMemberMessage[];
    }
  >();

  constructor(deps: SwarmRuntimeAdapterDeps) {
    this.deps = deps;
  }

  private async resolveHost(): Promise<TinyBunnyRuntimeHost | undefined> {
    if (this.deps.isOfflineMode()) return undefined;
    return this.deps.getLiveRuntimeHost() ?? (await this.deps.ensureLiveRuntime());
  }

  async createOrForkSession(input: {
    readonly agentName: string;
    readonly workspaceDir: string;
    readonly title: string;
    readonly model?: SwarmModelSpecInput;
    readonly forkFromSessionId?: string;
    readonly roleMigration?: TrustedAgentForkRoleMigration;
    readonly appendUserText?: string;
    readonly parentSessionId?: string;
    readonly purpose?: string;
  }): Promise<{
    readonly runtimeSessionId: string;
    readonly effectiveModel?: string;
    readonly forkResult?: TrustedAgentConversationForkResult;
  }> {
    const parsedModel = input.model
      ? parseSwarmModelSpec(input.model, this.deps.resolveRuntimeProviderId)
      : undefined;

    const host = await this.resolveHost();
    if (!host) {
      const offlineId = `offline-swarm-${randomUUID().slice(0, 12)}`;
      const messages: SwarmMemberMessage[] = [];
      if (input.forkFromSessionId) {
        const src = this.offlineSessions.get(input.forkFromSessionId);
        if (src) {
          messages.push(...src.messages.map((m) => ({ ...m })));
        }
      }
      if (input.appendUserText?.trim()) {
        messages.push({
          id: `sm-u-${randomUUID().slice(0, 8)}`,
          at: new Date().toISOString(),
          role: 'user',
          text: input.appendUserText.trim(),
        });
      }
      this.offlineSessions.set(offlineId, {
        ...(parsedModel ? { model: parsedModel.qualified } : {}),
        messages,
      });
      return {
        runtimeSessionId: offlineId,
        ...(parsedModel ? { effectiveModel: parsedModel.qualified } : {}),
      };
    }

    if (input.forkFromSessionId) {
      const forkReq: TrustedAgentConversationForkInput = {
        sourceSessionId: input.forkFromSessionId,
        target: {
          agentName: input.agentName,
          workspaceDir: input.workspaceDir,
          visibility: 'hidden',
          title: input.title,
          ...(parsedModel
            ? {
                model: {
                  providerId: parsedModel.providerId,
                  modelId: parsedModel.modelId,
                  ...(parsedModel.variant !== undefined ? { variant: parsedModel.variant } : {}),
                  ...(parsedModel.effort ? { thinking: { effort: parsedModel.effort } } : {}),
                },
              }
            : {}),
          ...(input.roleMigration ? { roleMigration: input.roleMigration } : {}),
          ...(input.appendUserText ? { appendUserText: input.appendUserText } : {}),
          ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
          ...(input.purpose ? { purpose: input.purpose } : {}),
        },
      };
      const forked = await host.cliService.forkTrustedAgentConversation(forkReq);
      const runtimeSessionId = forked.session.sessionId?.trim();
      if (!runtimeSessionId) {
        throw new HttpError(
          502,
          'SESSION_FORK_FAILED',
          `Runtime did not return a sessionId when forking Swarm agent "${input.agentName}".`,
        );
      }
      let effectiveModel = parsedModel?.qualified;
      if (parsedModel) {
        // Confirm model selection on the newly forked session when explicitly requested.
        const verified = await this.selectAndVerifySessionModel(runtimeSessionId, input.model!);
        effectiveModel = verified.effectiveModel;
      } else {
        effectiveModel = await this.readCurrentEffectiveModel(host, runtimeSessionId);
      }
      return {
        runtimeSessionId,
        ...(effectiveModel ? { effectiveModel } : {}),
        forkResult: forked,
      };
    }

    const created = await host.cliService.createSession({
      name: input.agentName,
      workspaceDir: input.workspaceDir,
      visibility: 'hidden',
      title: input.title,
    });
    const runtimeSessionId = created.sessionId?.trim();
    if (!runtimeSessionId) {
      throw new HttpError(
        502,
        'SESSION_CREATE_FAILED',
        `Runtime did not return a sessionId for Swarm agent "${input.agentName}".`,
      );
    }

    let effectiveModel: string | undefined;
    if (parsedModel) {
      const verified = await this.selectAndVerifySessionModel(runtimeSessionId, input.model!);
      effectiveModel = verified.effectiveModel;
    } else {
      effectiveModel = await this.readCurrentEffectiveModel(host, runtimeSessionId);
    }

    return {
      runtimeSessionId,
      ...(effectiveModel ? { effectiveModel } : {}),
    };
  }

  private async readCurrentEffectiveModel(
    host: TinyBunnyRuntimeHost,
    sessionId: string,
  ): Promise<string | undefined> {
    try {
      const catalog = await host.cliService.listModels({ sessionId });
      const selected = catalog.find(
        (item) => item && typeof item === 'object' && (item as Record<string, unknown>).selected === true,
      ) as Record<string, unknown> | undefined;
      if (
        selected &&
        typeof selected.providerId === 'string' &&
        typeof selected.modelId === 'string'
      ) {
        return `${selected.providerId}/${selected.modelId}`;
      }
    } catch {
      // Best-effort initial readback; explicit model switches strictly verify below.
    }
    return undefined;
  }

  /**
   * Hot-switches a member's model via `cliService.selectModel` and ALWAYS verifies the
   * effective model by reading back `cliService.listModels({ sessionId })`.
   * NEVER swallows errors — returns explicit `HttpError` if selection or read-back fails.
   */
  async selectAndVerifySessionModel(
    runtimeSessionId: string,
    spec: SwarmModelSpecInput,
  ): Promise<{ readonly effectiveModel: string; readonly providerId: string; readonly modelId: string }> {
    const parsed = parseSwarmModelSpec(spec, this.deps.resolveRuntimeProviderId);
    const host = await this.resolveHost();

    if (!host) {
      const session = this.offlineSessions.get(runtimeSessionId) ?? { messages: [] };
      session.model = parsed.qualified;
      this.offlineSessions.set(runtimeSessionId, session);
      return {
        effectiveModel: parsed.qualified,
        providerId: parsed.providerId,
        modelId: parsed.modelId,
      };
    }

    let selectedOk: boolean;
    try {
      selectedOk = await host.cliService.selectModel({
        providerId: parsed.providerId,
        modelId: parsed.modelId,
        ...(parsed.variant !== undefined ? { variant: parsed.variant } : {}),
        ...(parsed.effort ? { thinking: { effort: parsed.effort } } : {}),
        sessionId: runtimeSessionId,
      } as Parameters<typeof host.cliService.selectModel>[0]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new HttpError(
        400,
        'MODEL_SELECT_FAILED',
        `Failed to switch session "${runtimeSessionId}" to model "${parsed.qualified}": ${message}`,
      );
    }

    if (!selectedOk) {
      throw new HttpError(
        400,
        'MODEL_SELECT_FAILED',
        `Runtime rejected model switch to "${parsed.qualified}" for session "${runtimeSessionId}".`,
      );
    }

    let catalog: readonly unknown[];
    try {
      catalog = await host.cliService.listModels({ sessionId: runtimeSessionId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new HttpError(
        502,
        'MODEL_READBACK_FAILED',
        `Model "${parsed.qualified}" was requested, but reading back effective model failed: ${message}`,
      );
    }

    const selectedEntry = catalog.find(
      (item) => item && typeof item === 'object' && (item as Record<string, unknown>).selected === true,
    ) as Record<string, unknown> | undefined;

    if (
      !selectedEntry ||
      typeof selectedEntry.providerId !== 'string' ||
      typeof selectedEntry.modelId !== 'string'
    ) {
      throw new HttpError(
        502,
        'MODEL_SELECT_UNCONFIRMED',
        `Runtime did not confirm any active model after switching to "${parsed.qualified}".`,
      );
    }

    const effectiveProviderId = selectedEntry.providerId.trim();
    const effectiveModelId = selectedEntry.modelId.trim();
    const effectiveModel = `${effectiveProviderId}/${effectiveModelId}`;

    if (effectiveProviderId !== parsed.providerId || effectiveModelId !== parsed.modelId) {
      throw new HttpError(
        409,
        'MODEL_SELECT_MISMATCH',
        `Requested model "${parsed.qualified}", but runtime effective model remained "${effectiveModel}".`,
      );
    }

    return {
      effectiveModel,
      providerId: effectiveProviderId,
      modelId: effectiveModelId,
    };
  }

  /** Waits until an in-flight turn on `sessionId` finishes so U6 forks at a clean settled boundary. */
  async waitForSessionSettled(
    sessionId: string,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<void> {
    const host = this.deps.getLiveRuntimeHost();
    if (!host) return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !signal?.aborted) {
      let active: unknown;
      try {
        active = await host.cliService.getActiveTurn(sessionId);
      } catch {
        return;
      }
      if (!active) return;
      await new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, 40);
        timer.unref?.();
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }

  async hasActiveTurn(sessionId: string): Promise<boolean> {
    const host = this.deps.getLiveRuntimeHost();
    if (!host) return false;
    try {
      return Boolean(await host.cliService.getActiveTurn(sessionId));
    } catch {
      return false;
    }
  }

  async runMemberTurn(input: {
    readonly swarm: SwarmRow;
    readonly member: SwarmMemberRow;
    readonly turnId: string;
    readonly prompt: string;
    readonly signal: AbortSignal;
  }): Promise<SwarmTurnExecutionResult> {
    if (input.signal.aborted) {
      return { ok: false, aborted: true };
    }

    const host = await this.resolveHost();
    if (!host) {
      const sessionId = input.member.runtimeSessionId ?? `offline-${input.member.id}`;
      const bucket = this.offlineSessions.get(sessionId) ?? { messages: [] };
      bucket.messages.push({
        id: `sm-u-${randomUUID().slice(0, 8)}`,
        at: new Date().toISOString(),
        role: 'user',
        text: input.prompt,
      });
      this.offlineSessions.set(sessionId, bucket);

      if (this.deps.offlineTurnExecutor) {
        const res = await this.deps.offlineTurnExecutor({
          swarm: input.swarm,
          member: input.member,
          turnId: input.turnId,
          prompt: input.prompt,
          signal: input.signal,
        });
        if (res.assistantText) {
          bucket.messages.push({
            id: `sm-a-${randomUUID().slice(0, 8)}`,
            at: new Date().toISOString(),
            role: 'assistant',
            text: res.assistantText,
          });
        }
        return res;
      }

      const reply = `[offline:${input.member.name}] Processed turn ${input.turnId}.`;
      bucket.messages.push({
        id: `sm-a-${randomUUID().slice(0, 8)}`,
        at: new Date().toISOString(),
        role: 'assistant',
        text: reply,
      });
      return { ok: true, assistantText: reply };
    }

    const sessionId = input.member.runtimeSessionId;
    if (!sessionId) {
      return {
        ok: false,
        error: `Swarm member "${input.member.name}" has no bound runtime session.`,
      };
    }

    const opened = await host.cliService.sendMessage({
      id: sessionId,
      content: input.prompt,
      turnId: input.turnId,
    });
    if (!opened.ok) {
      return {
        ok: false,
        error: `${opened.body.key}: ${opened.body.message}`,
      };
    }

    let streamedText = '';
    let finalText = '';
    const source = opened.source;
    const iterator: AsyncIterator<SessionStreamFrameView> | Iterator<SessionStreamFrameView> =
      Symbol.asyncIterator in source
        ? source[Symbol.asyncIterator]()
        : source[Symbol.iterator]();
    let resolveAbort: (() => void) | undefined;
    const abortPromise = new Promise<'aborted'>((resolve) => {
      if (input.signal.aborted) {
        resolve('aborted');
        return;
      }
      resolveAbort = () => resolve('aborted');
      input.signal.addEventListener('abort', resolveAbort, { once: true });
    });
    const onAbortCloseStream = () => {
      void Promise.resolve(iterator.return?.()).catch(() => undefined);
    };
    input.signal.addEventListener('abort', onAbortCloseStream, { once: true });

    try {
      while (true) {
        if (input.signal.aborted) {
          return { ok: false, aborted: true };
        }
        const step = await Promise.race([Promise.resolve(iterator.next()), abortPromise]);
        if (step === 'aborted' || input.signal.aborted) {
          return { ok: false, aborted: true };
        }
        if (step.done) break;
        const update = extractStreamUpdate(step.value);
        if (update.error) {
          return { ok: false, error: update.error };
        }
        if (update.textDelta) {
          streamedText += update.textDelta;
        }
        if (update.finalText) {
          finalText = update.finalText;
        }
        if (update.done) break;
      }
    } catch (error) {
      if (input.signal.aborted) {
        return { ok: false, aborted: true };
      }
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (resolveAbort) {
        input.signal.removeEventListener('abort', resolveAbort);
      }
      input.signal.removeEventListener('abort', onAbortCloseStream);
      if (input.signal.aborted) {
        void Promise.resolve(iterator.return?.()).catch(() => undefined);
      }
    }

    if (input.signal.aborted) {
      return { ok: false, aborted: true };
    }

    return {
      ok: true,
      assistantText: (finalText || streamedText).trim(),
    };
  }

  async trySteerMemberTurn(input: {
    readonly member: SwarmMemberRow;
    readonly delivery: SwarmDeliveryRow;
    readonly text: string;
  }): Promise<SwarmSteerAttemptResult> {
    const host = this.deps.getLiveRuntimeHost();
    if (!host || !input.member.runtimeSessionId) {
      return { steered: false };
    }
    try {
      const receipt = await host.cliService.steer({
        sessionId: input.member.runtimeSessionId,
        source: 'api',
        message: { content: input.text },
        producerId: 'tiny-bunny-swarm',
        idempotencyKey: input.delivery.id,
        raceFallback: 'queue',
      });
      if (receipt.mode === 'queued') {
        // Core `deliveries` Inbox is the sole logical queue truth; remove any race-fallback copy.
        await host.cliService
          .deleteQueueItem({
            id: input.member.runtimeSessionId,
            itemId: receipt.queue.itemId,
          })
          .catch(() => undefined);
        return { steered: false };
      }
      return { steered: true };
    } catch {
      return { steered: false };
    }
  }

  async abortSession(runtimeSessionId: string): Promise<void> {
    const host = this.deps.getLiveRuntimeHost();
    if (!host) return;
    await host.cliService.abortSession({ id: runtimeSessionId });
  }

  async readMemberMessages(runtimeSessionId: string | undefined): Promise<readonly SwarmMemberMessage[]> {
    if (!runtimeSessionId) return [];
    const host = await this.resolveHost();
    if (!host) {
      return [...(this.offlineSessions.get(runtimeSessionId)?.messages ?? [])];
    }
    try {
      const res = await host.cliService.getMessages({ id: runtimeSessionId, limit: 200 });
      if (!Array.isArray(res.messages)) return [];
      return projectUpstreamMessages(
        res.messages as unknown as readonly Record<string, unknown>[],
        runtimeSessionId,
      );
    } catch {
      return [];
    }
  }
}
