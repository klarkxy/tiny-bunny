import type { ChatMessage, Task } from '@tiny-bunny/shared-contract';

import { HttpError } from './validation.js';

export type SessionAccessCategory =
  | 'bunny-main'
  | 'miniapp-detail'
  | 'background-task'
  | 'background-child'
  | 'visible-cli'
  | 'denied';

export interface SessionAccessDecision {
  readonly category: SessionAccessCategory;
  readonly canRead: boolean;
  readonly canWrite: boolean;
  readonly canStop: boolean;
  readonly canApprove: boolean;
  /** Resolved primary task ID when category is `background-task` or `background-child`. */
  readonly taskId?: string;
  /** Resolved MiniApp ID when category is `miniapp-detail`. */
  readonly appId?: string;
  readonly denyStatus?: number;
  readonly denyCode?: string;
  readonly denyMessage?: string;
}

export interface SessionAccessContext {
  readonly bunnyMainSessionId?: string;
  readonly miniAppIds: ReadonlySet<string>;
  readonly miniAppSessionToAppId: ReadonlyMap<string, string>;
  readonly retiredMiniAppRuntimeSessions: ReadonlySet<string>;
  readonly tasksById: ReadonlyMap<string, Task>;
  readonly knownTaskSessionIds: ReadonlySet<string>;
  readonly childToTaskId: ReadonlyMap<string, string>;
  readonly isVisibleCliSession?: (targetId: string) => boolean;
}

/**
 * Evaluates independent Read, Write, Stop, and Approval policies for a session or conversation ID (#33):
 * - Bunny main & active MiniApp conversations are user-writable (MiniApps must remain directly interactive).
 * - Background task & child sessions are strictly read-only for Board inspection (direct writes -> 403 SESSION_READ_ONLY).
 * - Unknown, forged, Cron, or retired hidden sessions are denied on both read and write.
 */
export function evaluateSessionAccess(
  rawTargetId: string,
  context: SessionAccessContext,
): SessionAccessDecision {
  const trimmed = rawTargetId.trim();
  if (!trimmed) {
    return {
      category: 'denied',
      canRead: false,
      canWrite: false,
      canStop: false,
      canApprove: false,
      denyStatus: 400,
      denyCode: 'VALIDATION_ERROR',
      denyMessage: 'Session identifier must not be empty.',
    };
  }

  // 1. Primary Bunny conversation.
  if (
    trimmed === 'bunny' ||
    (context.bunnyMainSessionId && trimmed === context.bunnyMainSessionId)
  ) {
    return {
      category: 'bunny-main',
      canRead: true,
      canWrite: true,
      canStop: true,
      canApprove: true,
    };
  }

  // 2. Retired MiniApp hidden runtime sessions are always denied.
  if (context.retiredMiniAppRuntimeSessions.has(trimmed)) {
    return {
      category: 'denied',
      canRead: false,
      canWrite: false,
      canStop: false,
      canApprove: false,
      denyStatus: 404,
      denyCode: 'SESSION_NOT_FOUND',
      denyMessage: `Session "${trimmed}" is no longer active.`,
    };
  }

  // 3. Active MiniApp conversation (writable per 2026-12-29 positioning).
  if (trimmed.startsWith('miniapp:')) {
    const appId = trimmed.slice('miniapp:'.length).trim();
    // Guard against targeting a background task session via `miniapp:<taskId>` spoofing.
    if (
      appId &&
      (context.knownTaskSessionIds.has(appId) ||
        context.tasksById.has(appId) ||
        context.childToTaskId.has(appId)) &&
      !context.miniAppIds.has(appId)
    ) {
      return {
        category: 'background-task',
        canRead: false,
        canWrite: false,
        canStop: false,
        canApprove: true,
        taskId: context.childToTaskId.get(appId) ?? appId,
        denyStatus: 403,
        denyCode: 'SESSION_READ_ONLY',
        denyMessage: '后台任务会话为只读，不能通过小程序入口直接写入。',
      };
    }
    if (appId) {
      return {
        category: 'miniapp-detail',
        canRead: true,
        canWrite: true,
        canStop: true,
        canApprove: true,
        appId,
      };
    }
  }

  const matchedMiniAppId = context.miniAppSessionToAppId.get(trimmed);
  if (matchedMiniAppId) {
    return {
      category: 'miniapp-detail',
      canRead: true,
      canWrite: true,
      canStop: true,
      canApprove: true,
      appId: matchedMiniAppId,
    };
  }

  // 4. Primary background Assignment task session (Board read-only, independent stop & approve).
  const directTask = context.tasksById.get(trimmed);
  if (directTask || context.knownTaskSessionIds.has(trimmed)) {
    const isOpen =
      directTask !== undefined &&
      !directTask.stateUnknown &&
      (directTask.state === 'queued' ||
        directTask.state === 'running' ||
        directTask.state === 'waiting');
    return {
      category: 'background-task',
      canRead: true,
      canWrite: false,
      canStop: directTask?.canStop ?? isOpen,
      canApprove: true,
      taskId: directTask?.id ?? trimmed,
      denyStatus: 403,
      denyCode: 'SESSION_READ_ONLY',
      denyMessage:
        '后台任务会话仅支持看板只读查看，请通过主对话「告诉 Bunny」跟进。',
    };
  }

  // 5. Child subagent session under a primary Assignment (Board read-only; no direct write or direct stop).
  const parentTaskId = context.childToTaskId.get(trimmed);
  if (parentTaskId) {
    return {
      category: 'background-child',
      canRead: true,
      canWrite: false,
      canStop: false,
      canApprove: true,
      taskId: parentTaskId,
      denyStatus: 403,
      denyCode: 'SESSION_READ_ONLY',
      denyMessage: '后台子会话仅支持只读查看，不能直接发送消息或修改状态。',
    };
  }

  // 6. Visible CLI session handle (`session:<16hex>`).
  if (context.isVisibleCliSession?.(trimmed)) {
    return {
      category: 'visible-cli',
      canRead: true,
      canWrite: true,
      canStop: true,
      canApprove: true,
    };
  }

  // 7. Anything else (forged ID, arbitrary hidden runtime session, Cron target, etc.): fail closed.
  return {
    category: 'denied',
    canRead: false,
    canWrite: false,
    canStop: false,
    canApprove: false,
    denyStatus: 404,
    denyCode: 'SESSION_NOT_FOUND',
    denyMessage: `Session "${trimmed}" was not found or is not accessible.`,
  };
}

/**
 * Throws an `HttpError` (403 `SESSION_READ_ONLY` for background task/child sessions, 404/400 otherwise)
 * when the target session does not permit direct user writes.
 */
export function assertSessionWritable(
  rawTargetId: string,
  context: SessionAccessContext,
): SessionAccessDecision {
  const decision = evaluateSessionAccess(rawTargetId, context);
  if (!decision.canWrite) {
    throw new HttpError(
      decision.denyStatus ?? 403,
      decision.denyCode ?? 'SESSION_READ_ONLY',
      decision.denyMessage ?? '该会话为只读会话，不允许直接写入。',
    );
  }
  return decision;
}

const INTERNAL_RUNTIME_XML_TAGS = new Set([
  'task-report',
  'task-notification',
  'task_notification',
  'background-task-report',
  'wake',
  'mcode-state',
  'system-reminder',
  'assignment-report',
  'tool-reminder',
  'internal-context',
]);

const MAX_INTERNAL_TAG_NAME_LEN = 32;

function isTagNameChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 65 && code <= 90) || // A-Z
    (code >= 48 && code <= 57) || // 0-9
    code === 45 || // -
    code === 95 // _
  );
}

/**
 * Single-pass O(n) scanner stripping internal runtime XML control blocks without letting
 * unpaired `<` characters in prose either swallow later tags or trigger O(n^2) rescanning.
 */
function stripInternalRuntimeXmlBlocks(raw: string): string {
  if (!raw.includes('<')) return raw.trim();
  const outParts: string[] = [];
  let idx = 0;
  const stack: string[] = [];
  const len = raw.length;

  while (idx < len) {
    const lt = raw.indexOf('<', idx);
    if (lt < 0) {
      if (stack.length === 0) outParts.push(raw.slice(idx));
      break;
    }
    if (stack.length === 0 && lt > idx) {
      outParts.push(raw.slice(idx, lt));
    }

    // Inspect ONLY the candidate tag prefix immediately after `<` (bounded O(1) work per `<`).
    let p = lt + 1;
    while (p < len && (raw.charCodeAt(p) === 32 || raw.charCodeAt(p) === 9)) {
      p += 1;
    }
    let isClosing = false;
    if (p < len && raw.charCodeAt(p) === 47) {
      isClosing = true;
      p += 1;
    }
    const nameStart = p;
    while (
      p < len &&
      p - nameStart <= MAX_INTERNAL_TAG_NAME_LEN &&
      isTagNameChar(raw.charCodeAt(p))
    ) {
      p += 1;
    }

    const nameLen = p - nameStart;
    const afterNameCode = p < len ? raw.charCodeAt(p) : -1;
    const validBoundaryAfterName =
      afterNameCode === 62 || // >
      afterNameCode === 47 || // /
      afterNameCode === 32 || // space
      afterNameCode === 9 || // tab
      afterNameCode === 10 || // \n
      afterNameCode === 13; // \r

    const rawName =
      nameLen > 0 &&
      nameLen <= MAX_INTERNAL_TAG_NAME_LEN &&
      validBoundaryAfterName
        ? raw.slice(nameStart, p).toLowerCase()
        : '';

    if (rawName && INTERNAL_RUNTIME_XML_TAGS.has(rawName)) {
      // Find matching `>` without crossing another `<` (prevents malformed opener swallowing later tags).
      let gt = -1;
      for (let scan = p; scan < len; scan += 1) {
        const ch = raw.charCodeAt(scan);
        if (ch === 62) {
          gt = scan;
          break;
        }
        if (ch === 60) {
          break;
        }
      }
      if (gt >= 0) {
        let trimEnd = gt - 1;
        while (
          trimEnd >= p &&
          (raw.charCodeAt(trimEnd) === 32 || raw.charCodeAt(trimEnd) === 9)
        ) {
          trimEnd -= 1;
        }
        const isSelfClosing =
          !isClosing && trimEnd >= p && raw.charCodeAt(trimEnd) === 47;
        if (isClosing) {
          for (let i = stack.length - 1; i >= 0; i -= 1) {
            if (stack[i] === rawName) {
              stack.length = i;
              break;
            }
          }
        } else if (!isSelfClosing) {
          stack.push(rawName);
        }
        idx = gt + 1;
        continue;
      }
    }

    // Not an internal control tag: emit `<` (when outside stripped block) and advance by 1 in O(1).
    if (stack.length === 0) {
      outParts.push('<');
    }
    idx = lt + 1;
  }

  return outParts
    .join('')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

function isLikelyBasicAuthBase64(token: string): boolean {
  if (token.length < 8 || token.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(token)) return false;
  try {
    const decoded = Buffer.from(token, 'base64').toString('utf8');
    // HTTP Basic credentials decode to `username:password` with printable ASCII characters.
    return /^[\x21-\x7e]+:[\x20-\x7e]*$/u.test(decoded);
  } catch {
    return false;
  }
}

const SENSITIVE_SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}\b/giu, '$1 [REDACTED]'],
  [
    /\b((?:Proxy-)?Authorization\s*:\s*Basic)\s+[A-Za-z0-9._~+/=-]{6,}/giu,
    '$1 [REDACTED]',
  ],
  [/\b(?:sk|pk|api|tok|eyJ)[A-Za-z0-9._-]{16,}\b/gu, '[REDACTED_SECRET]'],
  [
    /(["']?(?:api[_-]?key|ownerToken|access[_-]?token|refresh[_-]?token|authorization|secret)["']?\s*[:=]\s*["']?)(?:(?:Bearer|Basic)\s+)?([^"'\s,;}{]{6,})/giu,
    '$1[REDACTED]',
  ],
];

/**
 * Redacts host credentials, bearer tokens, and API keys before exposing read-only session summaries (#33).
 */
export function redactSensitiveText(
  text: string,
  extraSecrets: readonly string[] = [],
): string {
  let clean = text;
  for (const secret of extraSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 6 && clean.includes(trimmed)) {
      clean = clean.split(trimmed).join('[REDACTED]');
    }
  }
  for (const [pattern, replacement] of SENSITIVE_SECRET_PATTERNS) {
    clean = clean.replace(pattern, replacement);
  }
  // Redact standalone `Basic <base64(user:pass)>` without touching ordinary prose like "basic configuration".
  clean = clean.replace(
    /\b(Basic)\s+([A-Za-z0-9+/]{8,}={0,2})\b/giu,
    (full, scheme: string, candidate: string) =>
      isLikelyBasicAuthBase64(candidate) ? `${scheme} [REDACTED]` : full,
  );
  return clean;
}

export interface RawRuntimeMessageRecord {
  readonly msgId?: string;
  readonly msgType?: number;
  readonly role?: string;
  readonly msgContent?: string;
  readonly text?: string;
  readonly timestamp?: string | number;
  readonly isSystem?: boolean;
  readonly isInternal?: boolean;
  readonly kind?: string;
  readonly finishReason?: string;
  readonly rawJson?: string;
  readonly turnId?: string;
}

export interface ReadOnlyTerminalStatus {
  readonly state: Task['state'] | 'unknown';
  readonly label?: string;
  readonly updatedAt: string;
  readonly stateUnknown?: boolean;
  readonly subjectLabel?: string;
}

function isSystemErrorRawJsonRecord(rawJson: string | undefined): boolean {
  if (!rawJson?.includes('system_error')) return false;
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    return (
      parsed.msg_content_source === 'system_error' ||
      parsed.msgContentSource === 'system_error' ||
      parsed.kind === 'system_error' ||
      parsed.type === 'system_error'
    );
  } catch {
    return false;
  }
}

export function formatReadOnlyTerminalNotice(
  terminal: ReadOnlyTerminalStatus,
  extraSecrets?: readonly string[],
): string {
  const subject = terminal.subjectLabel || '该任务';
  if (terminal.stateUnknown || terminal.state === 'unknown') {
    return `${subject}当前原生状态未知，暂无最终答复。`;
  }
  if (terminal.state === 'failed') {
    return `${subject}未产出最终答复（执行失败：${redactSensitiveText(terminal.label || '未知原因', extraSecrets)}）。`;
  }
  return `${subject}已停止且未产出最终答复（${redactSensitiveText(terminal.label || '已停下', extraSecrets)}）。`;
}

/**
 * Projects raw runtime messages into a whitelisted, user-safe read-only list (#33):
 * - Excludes system/developer/tool/internal messages, non-empty `kind`, `finishReason === 'error'`,
 *   and `rawJson` `system_error` rows (aligned with Bunny main visibility).
 * - Strips internal runtime XML blocks (`<task-report>`, `<system-reminder>`, etc.).
 * - Redacts tokens & host credentials (case-insensitive Bearer/Basic, API keys, ownerToken).
 * - Appends a clear terminal reason notice if the latest round ended (failed/stopped/unknown)
 *   without a visible final assistant reply.
 */
export function projectReadOnlySessionMessages(input: {
  readonly sessionId: string;
  readonly rawMessages: readonly RawRuntimeMessageRecord[];
  readonly task?: Task;
  readonly terminalStatus?: ReadOnlyTerminalStatus;
  readonly extraSecrets?: readonly string[];
  readonly limit?: number;
}): readonly ChatMessage[] {
  const projected: ChatMessage[] = [];
  let hasAssistantReplyInLatestRound = false;
  let lastTurnId: string | undefined;

  for (let idx = 0; idx < input.rawMessages.length; idx += 1) {
    const raw = input.rawMessages[idx];
    if (
      !raw ||
      raw.isSystem === true ||
      raw.isInternal === true ||
      raw.msgType === 3
    )
      continue;
    const role = (raw.role ?? '').trim().toLowerCase();
    if (role !== 'user' && role !== 'assistant') continue;
    if (typeof raw.kind === 'string' && raw.kind.trim().length > 0) continue;
    if (role === 'assistant') {
      if (raw.finishReason === 'error') continue;
      if (isSystemErrorRawJsonRecord(raw.rawJson)) continue;
    }

    const rawText =
      typeof raw.msgContent === 'string'
        ? raw.msgContent
        : typeof raw.text === 'string'
          ? raw.text
          : '';
    const cleaned = redactSensitiveText(
      stripInternalRuntimeXmlBlocks(rawText),
      input.extraSecrets,
    );
    if (!cleaned) continue;

    const at =
      typeof raw.timestamp === 'number' &&
      Number.isFinite(raw.timestamp) &&
      raw.timestamp > 0
        ? new Date(
            raw.timestamp < 1_000_000_000_000
              ? raw.timestamp * 1_000
              : raw.timestamp,
          ).toISOString()
        : typeof raw.timestamp === 'string' && raw.timestamp.trim()
          ? raw.timestamp.trim()
          : new Date().toISOString();
    const id = raw.msgId?.trim()
      ? `rt-${raw.msgId.trim()}`
      : `rt-${input.sessionId}-${idx}`;
    const turnId =
      typeof raw.turnId === 'string' && raw.turnId.trim()
        ? raw.turnId.trim()
        : undefined;

    if (role === 'user') {
      // Every new user instruction starts a fresh round whose own final reply must be evaluated
      // independently so prior successful rounds cannot mask a later failed append round.
      hasAssistantReplyInLatestRound = false;
      lastTurnId = turnId;
      projected.push({
        id,
        at,
        kind: 'user',
        text: cleaned,
        attachments: [],
        folders: [],
      });
    } else {
      if (turnId && lastTurnId && turnId !== lastTurnId) {
        lastTurnId = turnId;
      }
      hasAssistantReplyInLatestRound = true;
      projected.push({
        id,
        at,
        kind: 'assistant',
        phase: 'final',
        text: cleaned,
        artifacts: [],
      });
    }
  }

  // If the latest round of a background task or child session ended without a visible final reply,
  // surface its terminal reason explicitly so the user sees known instructions and why it stopped/failed (#33).
  const terminal: ReadOnlyTerminalStatus | undefined =
    input.terminalStatus ??
    (input.task
      ? {
          state: input.task.state,
          label: input.task.label,
          updatedAt: input.task.updatedAt,
          ...(input.task.stateUnknown ? { stateUnknown: true } : {}),
          subjectLabel: '该任务',
        }
      : undefined);

  if (
    terminal &&
    !hasAssistantReplyInLatestRound &&
    (terminal.state === 'failed' ||
      terminal.state === 'stopped' ||
      terminal.state === 'unknown' ||
      terminal.stateUnknown)
  ) {
    projected.push({
      id: `rt-end-${input.sessionId}`,
      at: terminal.updatedAt,
      kind: 'notice',
      tone: terminal.state === 'failed' ? 'error' : 'info',
      text: formatReadOnlyTerminalNotice(terminal, input.extraSecrets),
    });
  }

  if (
    typeof input.limit === 'number' &&
    Number.isFinite(input.limit) &&
    input.limit > 0
  ) {
    const cap = Math.floor(input.limit);
    if (projected.length > cap) {
      return projected.slice(-cap);
    }
  }

  return projected;
}
