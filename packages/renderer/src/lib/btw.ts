import type {
  CliBtwResult,
  CliChatBridge,
  CliSlashCommand,
  ConversationId,
} from '@tiny-bunny/shared-contract';
import type { BtwCardState } from '../components/BtwCard';
import { normalizeCommandName } from '../SlashMenu';

export const LOCAL_BTW_COMMAND_ID = 'local:btw';

export const LOCAL_BTW_COMMAND: CliSlashCommand = {
  id: LOCAL_BTW_COMMAND_ID,
  name: 'btw',
  aliases: [],
  source: 'builtin',
  description: '顺手旁问一句，不打断或污染当前主对话',
  availability: 'available',
};

/**
 * Identifies the explicit local/builtin `/btw` command without matching dynamic
 * user skills such as `skill:btw`.
 */
export function isLocalBtwCommand(command: CliSlashCommand): boolean {
  if (command.id === LOCAL_BTW_COMMAND_ID) return true;
  return (
    command.source === 'builtin' && normalizeCommandName(command.name) === 'btw'
  );
}

/**
 * Returns true when selecting a slash command from the inline menu or global
 * command palette should prefill the composer draft (e.g. `/btw `, `/steer `,
 * `/plan `) rather than executing immediately with empty arguments.
 * Never matches a user's `skill:btw` command.
 */
export function shouldPrefillSlashCommand(command: CliSlashCommand): boolean {
  if (command.availability !== 'available') return false;
  if (isLocalBtwCommand(command)) return true;
  const normalized = normalizeCommandName(command.name);
  return (
    command.source === 'builtin' &&
    (normalized === 'steer' || normalized === 'plan')
  );
}

/**
 * Merges the renderer's local `/btw` entry into Core's slash catalog only when
 * the catalog does not already declare a `btw` command or alias (so a user's
 * `skill:btw` is preserved and never hijacked).
 */
export function mergeLocalSlashCommands(
  commands: readonly CliSlashCommand[],
  canAskBtw: boolean,
): readonly CliSlashCommand[] {
  if (!canAskBtw) return commands;
  const hasExistingBtw = commands.some(
    (cmd) =>
      normalizeCommandName(cmd.name) === 'btw' ||
      cmd.aliases.some((alias) => normalizeCommandName(alias) === 'btw'),
  );
  if (hasExistingBtw) return commands;
  return [...commands, LOCAL_BTW_COMMAND];
}

/**
 * Detects HTTP/IPC request timeouts where Core is likely still streaming the
 * original `/btw` turn in memory under the same `requestId`, making automatic
 * idempotent `askBtw` reconciliation safe.
 */
export function isBtwTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code =
    'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  if (code === 'ETIMEDOUT') return true;
  const name = err instanceof Error ? err.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /timed?\s*out|etimedout|aborted/iu.test(msg);
}

/**
 * Detects connection drops where Core may have crashed/restarted and lost
 * in-memory `requestId` deduplication; we must NOT auto-resend `askBtw`.
 */
export function isBtwConnectionDropError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code =
    'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  if (code === 'ECONNRESET' || code === 'EPIPE') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /econnreset|socket hang up|fetch failed/iu.test(msg);
}

/**
 * Detects timeouts or connection drops where the server-side outcome is
 * uncertain (used to preserve `requestId` for optional manual retry and to
 * allow transient retries on read-only `getBtw` polling).
 */
export function isAmbiguousBtwTransportError(err: unknown): boolean {
  return isBtwTimeoutError(err) || isBtwConnectionDropError(err);
}

export type BtwScopeTransition = 'unchanged' | 'bind-initial-segment' | 'reset';

/**
 * Distinguishes first-time segment hydration (`'' -> actualId` within the same
 * conversation when MiniApp details arrive) from a real conversation switch or
 * segment flip ("翻篇").
 */
export function classifyBtwScopeTransition(
  prev: { readonly conversationKey: string; readonly segmentId: string },
  next: { readonly conversationKey: string; readonly segmentId: string },
): BtwScopeTransition {
  if (prev.conversationKey !== next.conversationKey) return 'reset';
  if (prev.segmentId === next.segmentId) return 'unchanged';
  if (prev.segmentId === '' && next.segmentId !== '') {
    return 'bind-initial-segment';
  }
  return 'reset';
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export interface ExecuteBtwOptions {
  readonly cliChat: Pick<CliChatBridge, 'askBtw' | 'getBtw'>;
  readonly conversationId: ConversationId;
  readonly question: string;
  readonly requestId: string;
  readonly isCurrent: () => boolean;
  readonly onUpdate: (card: BtwCardState | null) => void;
  readonly onRestoreDraft: () => void;
  readonly onNotify: (message: string) => void;
  readonly onKeepRetryRequestId?: (requestId: string) => void;
  readonly onClearRetryRequestId?: () => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly pollIntervalMs?: number;
  readonly maxPollAttempts?: number;
  readonly maxReconcileAttempts?: number;
}

/**
 * Runs a `/btw` side question with:
 * - Strict staleness gating across conversation switches, segment flips, and dismissals.
 * - Automatic idempotent recovery on >30s HTTP timeouts by re-calling `askBtw` with
 *   the exact same `requestId` (returning Core's running/finished record without spawning
 *   a duplicate LLM turn) and transitioning to `getBtw` polling.
 * - Retry `requestId` retention if all transport reconciliation probes fail, so manual
 *   retries also remain idempotent.
 */
export async function executeBtwFlow({
  cliChat,
  conversationId,
  question,
  requestId,
  isCurrent,
  onUpdate,
  onRestoreDraft,
  onNotify,
  onKeepRetryRequestId,
  onClearRetryRequestId,
  sleep = defaultSleep,
  pollIntervalMs = 600,
  maxPollAttempts = 180,
  maxReconcileAttempts = 3,
}: ExecuteBtwOptions): Promise<void> {
  if (!isCurrent()) return;

  onUpdate({
    id: `pending:${requestId}`,
    clientKey: requestId,
    question,
    state: 'running',
  });

  const acquireInitial = async (): Promise<CliBtwResult | null> => {
    try {
      return await cliChat.askBtw(conversationId, {
        text: question,
        requestId,
      });
    } catch (initialErr) {
      if (!isCurrent()) return null;
      // Only auto-reconcile on HTTP/IPC timeout; connection drops may mean Core
      // restarted and lost in-memory requestId dedupe, so never auto-resend.
      if (!isBtwTimeoutError(initialErr)) {
        throw initialErr;
      }
      onKeepRetryRequestId?.(requestId);
      let lastErr: unknown = initialErr;
      for (let attempt = 1; attempt <= maxReconcileAttempts; attempt++) {
        await sleep(attempt === 1 ? 250 : 600 * attempt);
        if (!isCurrent()) return null;
        try {
          return await cliChat.askBtw(conversationId, {
            text: question,
            requestId,
          });
        } catch (reconcileErr) {
          if (!isCurrent()) return null;
          lastErr = reconcileErr;
          if (!isBtwTimeoutError(reconcileErr)) {
            throw reconcileErr;
          }
        }
      }
      throw lastErr;
    }
  };

  let initial: CliBtwResult | null;
  try {
    initial = await acquireInitial();
  } catch (err) {
    if (!isCurrent()) return;
    if (isAmbiguousBtwTransportError(err)) {
      onKeepRetryRequestId?.(requestId);
    } else {
      onClearRetryRequestId?.();
    }
    onUpdate(null);
    onRestoreDraft();
    if (isBtwConnectionDropError(err)) {
      onNotify('连接中断，暂无法确认旁问是否已提交，可按需手动重试');
    } else {
      onNotify(err instanceof Error ? err.message : '发起旁问失败');
    }
    return;
  }

  if (!initial || !isCurrent()) return;

  onUpdate({
    id: initial.id,
    clientKey: requestId,
    question,
    state: initial.state,
    ...(initial.text !== undefined ? { text: initial.text } : {}),
  });

  if (initial.state !== 'accepted' && initial.state !== 'running') {
    onClearRetryRequestId?.();
    return;
  }

  // Keep requestId until a terminal server state is confirmed so manual retries
  // after polling interruption/timeout remain idempotent.
  onKeepRetryRequestId?.(requestId);

  let currentState: CliBtwResult['state'] = initial.state;
  let attempts = 0;
  let consecutivePollErrors = 0;

  while (
    isCurrent() &&
    (currentState === 'accepted' || currentState === 'running') &&
    attempts < maxPollAttempts
  ) {
    attempts += 1;
    await sleep(pollIntervalMs);
    if (!isCurrent()) return;
    try {
      const next = await cliChat.getBtw(conversationId, initial.id);
      if (!isCurrent()) return;
      consecutivePollErrors = 0;
      currentState = next.state;
      onUpdate({
        id: next.id,
        clientKey: requestId,
        question,
        state: next.state,
        ...(next.text !== undefined ? { text: next.text } : {}),
      });
      if (currentState !== 'accepted' && currentState !== 'running') {
        onClearRetryRequestId?.();
        return;
      }
    } catch (pollErr) {
      if (!isCurrent()) return;
      consecutivePollErrors += 1;
      if (
        !isAmbiguousBtwTransportError(pollErr) ||
        consecutivePollErrors >= 3
      ) {
        onUpdate({
          id: initial.id,
          clientKey: requestId,
          question,
          state: 'failed',
          text:
            pollErr instanceof Error && pollErr.message.trim()
              ? pollErr.message.trim()
              : '获取旁问结果失败',
        });
        return;
      }
    }
  }

  if (
    isCurrent() &&
    (currentState === 'accepted' || currentState === 'running')
  ) {
    onUpdate({
      id: initial.id,
      clientKey: requestId,
      question,
      state: 'failed',
      text: '旁问等待超时，请稍后重试',
    });
  }
}
