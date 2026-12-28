import type {
  ChatMessage,
  CliBridgesBridge,
  CliBtwResult,
  CliChatBridge,
  CliChatFlag,
  CliChatFlagState,
  CliDiffFile,
  CliGoal,
  CliPlanState,
  CliReviewRequest,
  CliRewindPreview,
  CliSession,
  CliSessionDiff,
  CliSessionTree,
  CliTurnDiff,
  CliUsageSummary,
  ConversationId,
} from '@tiny-bunny/shared-contract';
import {
  Archive,
  BarChart3,
  Compass,
  Copy,
  Download,
  FileDiff,
  GitBranch,
  History,
  MessageCircleQuestion,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Search,
  Send,
  Sparkles,
  Target,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

const DIFF_KIND_LABELS: Record<CliDiffFile['kind'], string> = {
  added: '新增',
  modified: '修改',
  deleted: '删除',
  renamed: '重命名',
  unknown: '变更',
};

const TURN_DIFF_ERROR_LABELS: Record<
  'conflict' | 'not-found' | 'unavailable' | 'failed',
  string
> = {
  conflict: '工作区文件已发生冲突改动，无法直接应用该变更操作。',
  'not-found': '未找到对应的变更记录，请刷新后重试。',
  unavailable: '当前会话暂不支持变更撤销或重做。',
  failed: '执行变更操作失败，原文件状态已保留。',
};

export type CliChatDrawerTab = 'usage' | 'sessions' | 'workflow';

const BTW_STATE_LABELS: Record<CliBtwResult['state'], string> = {
  accepted: '已受理',
  running: '思考中…',
  finished: '已完成',
  cancelled: '已取消',
  failed: '未完成',
};

const GOAL_STATE_LABELS: Record<CliGoal['state'], string> = {
  active: '进行中',
  paused: '已暂停',
  completed: '已完成',
  'budget-exhausted': '已达预算上限',
};

const REWIND_FILE_LABELS: Record<'ready' | 'conflict' | 'unavailable', string> =
  {
    ready: '可回退',
    conflict: '存在冲突',
    unavailable: '不可回退',
  };

const REWIND_REJECT_REASONS: Record<
  'stale' | 'conflict' | 'unsupported',
  string
> = {
  stale: '回退预览已过期或会话已变化，未执行回退，请重新预览确认。',
  conflict: '部分文件存在改动冲突，未执行回退，请先处理冲突后再试。',
  unsupported: '当前会话不支持此回退操作，原对话与文件均已保留。',
};

function formatCount(n: number): string {
  return Number.isFinite(n) ? n.toLocaleString('zh-CN') : '0';
}

/** Never fabricate $0 when costUsd is omitted. */
function formatCostUsd(costUsd?: number): string {
  if (typeof costUsd !== 'number' || !Number.isFinite(costUsd)) return '未知';
  if (costUsd === 0) return '$0.0000';
  return costUsd < 0.0001 ? '< $0.0001' : `$${costUsd.toFixed(4)}`;
}

function formatChatMessageText(msg: ChatMessage): string {
  switch (msg.kind) {
    case 'user':
    case 'assistant':
    case 'notice':
      return msg.text;
    case 'turn-over':
      return '—— 已翻到新的一页 ——';
    case 'progress':
      return '（后台任务进度记录）';
    case 'request':
      return '（交互确认卡片）';
  }
}

function formatSessionMarkdown(
  title: string,
  messages: readonly ChatMessage[],
): string {
  const lines: string[] = [`# ${title || '会话记录'}`, ''];
  for (const msg of messages) {
    if (msg.kind === 'user') {
      lines.push('## 我', '', msg.text, '');
    } else if (msg.kind === 'assistant') {
      lines.push('## Bunny', '', msg.text, '');
    } else if (msg.kind === 'notice') {
      lines.push(`> ${msg.text}`, '');
    } else if (msg.kind === 'turn-over') {
      lines.push('---', '');
    }
  }
  return lines.join('\n').trim() + '\n';
}

function nextClientRequestId(prefix: string): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function downloadMarkdown(filename: string, content: string): void {
  const safeName = filename.replace(/[\\/:*?"<>|]+/gu, '-').trim() || 'session';
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${safeName}.md`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* -------------------------------------------------------------------------- */
/*  1. Feature flags in Settings (ptc + promptSuggestion)                     */
/* -------------------------------------------------------------------------- */

export interface CliChatFlagsSectionProps {
  readonly cliChat: CliChatBridge;
  readonly visible: boolean;
  readonly onNotify?: (message: string) => void;
}

export function CliChatFlagsSection({
  cliChat,
  visible,
  onNotify,
}: CliChatFlagsSectionProps) {
  const [ptc, setPtc] = useState<CliChatFlagState | null>(null);
  const [promptSuggestion, setPromptSuggestion] =
    useState<CliChatFlagState | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyFlag, setBusyFlag] = useState<CliChatFlag | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadSeqRef = useRef(0);
  const mutationSeqRef = useRef<Record<CliChatFlag, number>>({
    ptc: 0,
    promptSuggestion: 0,
  });

  const loadFlags = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const startPtc = mutationSeqRef.current.ptc;
    const startSuggest = mutationSeqRef.current.promptSuggestion;
    setLoading(true);
    setError(null);
    try {
      const [nextPtc, nextSuggest] = await Promise.all([
        cliChat.getFlag('ptc'),
        cliChat.getFlag('promptSuggestion'),
      ]);
      if (seq !== loadSeqRef.current) return;
      if (mutationSeqRef.current.ptc === startPtc) setPtc(nextPtc);
      if (mutationSeqRef.current.promptSuggestion === startSuggest) {
        setPromptSuggestion(nextSuggest);
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : '读取对话功能开关失败');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [cliChat]);

  useEffect(() => {
    if (!visible) return;
    void loadFlags();
  }, [visible, loadFlags]);

  async function toggleFlag(flag: CliChatFlag, enabled: boolean) {
    if (busyFlag) return;
    const mutationSeq = ++mutationSeqRef.current[flag];
    setBusyFlag(flag);
    setError(null);
    try {
      const updated = await cliChat.setFlag(flag, enabled);
      if (mutationSeqRef.current[flag] === mutationSeq) {
        if (flag === 'ptc') setPtc(updated);
        else setPromptSuggestion(updated);
      }
      if (flag === 'ptc') {
        onNotify?.(
          updated.configured
            ? '已开启多工具编排加速（新段或压缩后生效）'
            : '已关闭多工具编排加速（新段或压缩后生效）',
        );
      } else {
        onNotify?.(
          updated.configured
            ? '已开启输入建议（立即生效）'
            : '已关闭输入建议（立即生效）',
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '保存开关失败';
      setError(msg);
      onNotify?.(msg);
    } finally {
      setBusyFlag(null);
    }
  }

  return (
    <div className="account-center">
      <div className="setting-action" style={{ marginTop: 0 }}>
        <h3>对话增强开关</h3>
        <button
          type="button"
          className="mini-btn ml-auto"
          disabled={loading}
          onClick={() => void loadFlags()}
        >
          <RefreshCw size={13} />
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      {error && (
        <div className="account-banner" role="alert" data-tone="error">
          <span>{error}</span>
        </div>
      )}

      <div className="account-card">
        <label className="setting-action" style={{ marginTop: 0 }}>
          <span>
            多工具编排加速
            <small className="chat-flag-tag">
              {ptc?.applies === 'now' ? '立即生效' : '新段或压缩后生效'}
            </small>
          </span>
          <input
            type="checkbox"
            className="ml-auto"
            checked={Boolean(ptc?.configured)}
            disabled={!ptc || busyFlag !== null}
            onChange={(e) => void toggleFlag('ptc', e.target.checked)}
          />
        </label>
        <p className="account-hint">
          复杂任务中合并批处理工具调用以减少往返等待。
          {ptc && ptc.configured !== ptc.effective
            ? `已设为${ptc.configured ? '开启' : '关闭'}，将在下次翻篇或压缩后生效。`
            : ''}
        </p>

        <div className="account-divider" />

        <label className="setting-action" style={{ marginTop: 0 }}>
          <span>
            智能输入建议
            <small className="chat-flag-tag">
              {promptSuggestion?.applies === 'next-context'
                ? '新段或压缩后生效'
                : '立即生效'}
            </small>
          </span>
          <input
            type="checkbox"
            className="ml-auto"
            checked={Boolean(promptSuggestion?.configured)}
            disabled={!promptSuggestion || busyFlag !== null}
            onChange={(e) =>
              void toggleFlag('promptSuggestion', e.target.checked)
            }
          />
        </label>
        <p className="account-hint">在回复完成后提示下一步可继续追问的方向。</p>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  2. Lightweight floating /btw card (never pollutes main feed)              */
/* -------------------------------------------------------------------------- */

export interface BtwCardProps {
  readonly question: string;
  readonly result: CliBtwResult;
  readonly onClose: () => void;
}

export function BtwCard({ question, result, onClose }: BtwCardProps) {
  return (
    <section className="btw-card" aria-label="旁问回复">
      <div className="btw-card-head">
        <MessageCircleQuestion size={14} />
        <strong>旁问</strong>
        <small className="btw-state" data-state={result.state}>
          {BTW_STATE_LABELS[result.state]}
        </small>
        <button
          type="button"
          className="icon-xs ml-auto"
          aria-label="关闭旁问"
          onClick={onClose}
        >
          <X size={13} />
        </button>
      </div>
      <p className="btw-question">{question}</p>
      {result.text ? (
        <div className="btw-answer">{result.text}</div>
      ) : result.state === 'accepted' || result.state === 'running' ? (
        <p className="account-hint">
          正在后台独立回答，不会打断当前任务或写入主对话…
        </p>
      ) : result.state === 'failed' ? (
        <p className="account-hint">
          旁问未能完成，主对话未受影响，可稍后重试。
        </p>
      ) : null}
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/*  3. Main P1-C Drawer (Usage / Sessions / Goal+Plan+Review+Btw)             */
/* -------------------------------------------------------------------------- */

interface SessionTreeNodeProps {
  readonly node: CliSessionTree;
  readonly depth: number;
  readonly selectedId?: string;
  readonly onSelect: (session: CliSession) => void;
}

function SessionTreeNode({
  node,
  depth,
  selectedId,
  onSelect,
}: SessionTreeNodeProps) {
  const active = node.session.id === selectedId;
  return (
    <div
      className="session-tree-node"
      style={{ paddingLeft: depth > 0 ? 12 : 0 }}
    >
      <button
        type="button"
        className="session-tree-btn"
        aria-pressed={active}
        onClick={() => onSelect(node.session)}
      >
        <GitBranch size={12} />
        <span className="truncate">{node.session.title || '未命名会话'}</span>
        {node.session.archived && (
          <small className="provider-badge">已归档</small>
        )}
      </button>
      {node.children.length > 0 && (
        <div className="session-tree-children">
          {node.children.map((child) => (
            <SessionTreeNode
              key={child.session.id}
              node={child}
              depth={depth + 1}
              selectedId={selectedId}
              onSelect={onSelect}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export interface CliChatDrawerProps {
  readonly tab: CliChatDrawerTab;
  readonly onTabChange: (tab: CliChatDrawerTab) => void;
  readonly onClose: () => void;
  readonly conversationId: ConversationId;
  readonly cliChat?: CliChatBridge;
  readonly cliBridges?: CliBridgesBridge;
  readonly onNotify?: (message: string) => void;
  readonly onAskBtw?: (text: string) => Promise<void> | void;
  readonly onConversationMutated?: () => void;
}

export function CliChatDrawer({
  tab,
  onTabChange,
  onClose,
  conversationId,
  cliChat,
  cliBridges,
  onNotify,
  onAskBtw,
  onConversationMutated,
}: CliChatDrawerProps) {
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  // --- Usage state ---
  const [usage, setUsage] = useState<CliUsageSummary | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const usageSeqRef = useRef(0);

  // --- Workflow (Goal + Plan + Review + Btw) state ---
  const [planState, setPlanState] = useState<CliPlanState | null>(null);
  const [goalEnabled, setGoalEnabled] = useState(true);
  const [goal, setGoal] = useState<CliGoal | undefined>(undefined);
  const [workflowLoading, setWorkflowLoading] = useState(false);
  const [workflowBusy, setWorkflowBusy] = useState(false);
  const [goalObjective, setGoalObjective] = useState('');
  const [goalBudgetText, setGoalBudgetText] = useState('');
  const [editingGoal, setEditingGoal] = useState(false);
  const [planNote, setPlanNote] = useState('');
  const [reviewKind, setReviewKind] =
    useState<CliReviewRequest['kind']>('uncommitted');
  const [reviewIncludeUntracked, setReviewIncludeUntracked] = useState(true);
  const [reviewRef, setReviewRef] = useState('main');
  const [reviewInstructions, setReviewInstructions] = useState('');
  const [btwDraft, setBtwDraft] = useState('');
  const workflowSeqRef = useRef(0);

  // --- Sessions state ---
  const [sessionQuery, setSessionQuery] = useState('');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [sessions, setSessions] = useState<readonly CliSession[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [selectedSession, setSelectedSession] = useState<CliSession | null>(
    null,
  );
  const [loadedDetailSessionId, setLoadedDetailSessionId] = useState<
    string | null
  >(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [sessionTree, setSessionTree] = useState<CliSessionTree | null>(null);
  const [sessionMessages, setSessionMessages] = useState<
    readonly ChatMessage[]
  >([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(
    null,
  );
  const [renameTitle, setRenameTitle] = useState('');
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editingMsgText, setEditingMsgText] = useState('');
  const [forkIsolateWorktree, setForkIsolateWorktree] = useState(false);
  const [rewindTargetMsgId, setRewindTargetMsgId] = useState<string | null>(
    null,
  );
  const [rewindIncludeFiles, setRewindIncludeFiles] = useState(false);
  const [rewindPreview, setRewindPreview] = useState<CliRewindPreview | null>(
    null,
  );
  const [sessionDiff, setSessionDiff] = useState<CliSessionDiff | null>(null);
  const [sessionDiffStaleError, setSessionDiffStaleError] = useState<
    string | null
  >(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [turnDiffMsgId, setTurnDiffMsgId] = useState<string | null>(null);
  const [turnDiff, setTurnDiff] = useState<CliTurnDiff | null>(null);
  const [turnDiffStaleMessage, setTurnDiffStaleMessage] = useState<
    string | null
  >(null);
  const [turnDiffBusy, setTurnDiffBusy] = useState(false);
  const sessionDiffSeqRef = useRef(0);
  const turnDiffSeqRef = useRef(0);
  const sessionsSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const selectedSessionIdRef = useRef<string | undefined>(selectedSession?.id);
  selectedSessionIdRef.current = selectedSession?.id;
  const turnDiffMsgIdRef = useRef<string | null>(turnDiffMsgId);
  turnDiffMsgIdRef.current = turnDiffMsgId;
  const sessionDiffOpenRef = useRef(false);
  sessionDiffOpenRef.current =
    sessionDiff !== null || sessionDiffStaleError !== null;
  const diffLoadingRef = useRef(false);
  diffLoadingRef.current = diffLoading;
  const sessionQueryRef = useRef(sessionQuery);
  sessionQueryRef.current = sessionQuery;
  const includeArchivedRef = useRef(includeArchived);
  includeArchivedRef.current = includeArchived;

  const report = useCallback(
    (ok: boolean, text: string) => {
      setBanner({ ok, text });
      onNotify?.(text);
    },
    [onNotify],
  );

  const loadUsage = useCallback(async () => {
    if (!cliChat) {
      setUsage({
        totals: { inputTokens: 0, outputTokens: 0 },
        byModel: [],
      });
      return;
    }
    const seq = ++usageSeqRef.current;
    setUsageLoading(true);
    try {
      const next = await cliChat.getUsage(conversationId);
      if (seq !== usageSeqRef.current) return;
      setUsage(next);
    } catch (err) {
      if (seq !== usageSeqRef.current) return;
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : '读取用量失败',
      });
    } finally {
      if (seq === usageSeqRef.current) setUsageLoading(false);
    }
  }, [cliChat, conversationId]);

  const loadWorkflow = useCallback(async () => {
    if (!cliChat) {
      setPlanState({ available: true, active: false });
      setGoalEnabled(true);
      setGoal(undefined);
      return;
    }
    const seq = ++workflowSeqRef.current;
    setWorkflowLoading(true);
    try {
      const [nextPlan, nextGoal] = await Promise.all([
        cliChat.getPlan(conversationId),
        cliChat.getGoal(conversationId),
      ]);
      if (seq !== workflowSeqRef.current) return;
      setPlanState(nextPlan);
      setGoalEnabled(nextGoal.enabled);
      setGoal(nextGoal.goal);
    } catch (err) {
      if (seq !== workflowSeqRef.current) return;
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : '读取计划与目标状态失败',
      });
    } finally {
      if (seq === workflowSeqRef.current) setWorkflowLoading(false);
    }
  }, [cliChat, conversationId]);

  const loadSessions = useCallback(
    async (options?: {
      readonly appendCursor?: string;
      readonly q?: string;
      readonly archived?: boolean;
    }) => {
      if (!cliChat) {
        setSessions([]);
        setNextCursor(undefined);
        return;
      }
      const seq = ++sessionsSeqRef.current;
      setSessionsLoading(true);
      try {
        const res = await cliChat.listSessions({
          q: options?.q ?? sessionQueryRef.current,
          includeArchived: options?.archived ?? includeArchivedRef.current,
          ...(options?.appendCursor ? { cursor: options.appendCursor } : {}),
        });
        if (seq !== sessionsSeqRef.current) return;
        setSessions((prev) =>
          options?.appendCursor ? [...prev, ...res.sessions] : res.sessions,
        );
        setNextCursor(res.nextCursor);
      } catch (err) {
        if (seq !== sessionsSeqRef.current) return;
        setBanner({
          ok: false,
          text: err instanceof Error ? err.message : '读取会话列表失败',
        });
      } finally {
        if (seq === sessionsSeqRef.current) setSessionsLoading(false);
      }
    },
    [cliChat],
  );

  const openSessionDetail = useCallback(
    async (session: CliSession) => {
      const seq = ++detailSeqRef.current;
      setSelectedSession(session);
      setLoadedDetailSessionId(null);
      setDetailError(null);
      setSessionTree(null);
      setSessionMessages([]);
      setEditingMsgId(null);
      setEditingMsgText('');
      setRewindTargetMsgId(null);
      setRewindPreview(null);
      setSessionDiff(null);
      setSessionDiffStaleError(null);
      setDiffLoading(false);
      setTurnDiffMsgId(null);
      setTurnDiff(null);
      setTurnDiffStaleMessage(null);
      setTurnDiffBusy(false);
      sessionDiffSeqRef.current += 1;
      turnDiffSeqRef.current += 1;
      if (!cliChat) {
        setSessionTree({ session, children: [] });
        setSessionMessages([]);
        setLoadedDetailSessionId(session.id);
        return;
      }
      setDetailLoading(true);
      try {
        const [tree, msgs] = await Promise.all([
          cliChat.getSessionTree(session.id),
          cliChat.readSession(session.id),
        ]);
        if (seq !== detailSeqRef.current) return;
        setSessionTree(tree);
        setSessionMessages(msgs);
        setLoadedDetailSessionId(session.id);
        setDetailError(null);
      } catch (err) {
        if (seq !== detailSeqRef.current) return;
        const msg = err instanceof Error ? err.message : '读取会话详情失败';
        setLoadedDetailSessionId(null);
        setDetailError(msg);
        setBanner({ ok: false, text: msg });
      } finally {
        if (seq === detailSeqRef.current) setDetailLoading(false);
      }
    },
    [cliChat],
  );

  useEffect(() => {
    setBanner(null);
    if (tab === 'usage') void loadUsage();
    else if (tab === 'workflow') void loadWorkflow();
    else if (tab === 'sessions') void loadSessions();
  }, [tab, loadUsage, loadWorkflow, loadSessions]);

  // --- Goal handlers ---
  function parseOptionalBudget(raw: string): {
    valid: boolean;
    value?: number;
  } {
    const trimmed = raw.trim();
    if (!trimmed) return { valid: true, value: undefined };
    const num = Number(trimmed);
    if (!Number.isInteger(num) || num <= 0) return { valid: false };
    return { valid: true, value: num };
  }

  async function handleSaveGoal() {
    if (!cliChat || workflowBusy) return;
    const objective = goalObjective.trim();
    if (!objective) {
      report(false, '请先填写目标说明');
      return;
    }
    const budget = parseOptionalBudget(goalBudgetText);
    if (!budget.valid) {
      report(false, '用量上限请填写正整数，或留空表示不限制');
      return;
    }
    setWorkflowBusy(true);
    try {
      if (goal && editingGoal) {
        const updated = await cliChat.updateGoal(conversationId, goal.id, {
          objective,
          tokenBudget: budget.value ?? null,
        });
        setGoal(updated);
        setEditingGoal(false);
        report(true, '对话目标已更新');
      } else {
        const created = await cliChat.createGoal(conversationId, {
          objective,
          ...(budget.value !== undefined ? { tokenBudget: budget.value } : {}),
        });
        setGoal(created);
        setGoalObjective('');
        setGoalBudgetText('');
        report(true, '已设置当前对话目标');
      }
    } catch (err) {
      report(false, err instanceof Error ? err.message : '保存对话目标失败');
    } finally {
      setWorkflowBusy(false);
    }
  }

  async function handleToggleGoalPause() {
    if (!cliChat || !goal || workflowBusy) return;
    const nextState = goal.state === 'paused' ? 'active' : 'paused';
    setWorkflowBusy(true);
    try {
      const updated = await cliChat.updateGoal(conversationId, goal.id, {
        state: nextState,
      });
      setGoal(updated);
      report(
        true,
        nextState === 'paused' ? '已暂停目标追踪' : '已恢复目标追踪',
      );
    } catch (err) {
      report(false, err instanceof Error ? err.message : '切换目标状态失败');
    } finally {
      setWorkflowBusy(false);
    }
  }

  async function handleDeleteGoal() {
    if (!cliChat || !goal || workflowBusy) return;
    setWorkflowBusy(true);
    try {
      await cliChat.deleteGoal(conversationId, goal.id);
      setGoal(undefined);
      setEditingGoal(false);
      report(true, '已清除当前对话目标');
    } catch (err) {
      report(false, err instanceof Error ? err.message : '清除目标失败');
    } finally {
      setWorkflowBusy(false);
    }
  }

  // --- Plan & Review typed sends ---
  async function handleSendPlanIntent(kind: 'plan-entry' | 'plan-exit') {
    if (!cliChat || workflowBusy) return;
    const text =
      planNote.trim() ||
      (kind === 'plan-entry'
        ? '请先为当前需求制定一份清晰的实现计划。'
        : '计划已确认，可以退出计划模式并开始执行。');
    setWorkflowBusy(true);
    try {
      await cliChat.send(conversationId, {
        text,
        attachments: [],
        folders: [],
        requestId: nextClientRequestId('plan'),
        clientIntent: { kind },
      });
      setPlanNote('');
      onConversationMutated?.();
      await loadWorkflow();
      report(
        true,
        kind === 'plan-entry' ? '已发起计划模式' : '已请求退出计划模式',
      );
    } catch (err) {
      report(
        false,
        err instanceof Error ? err.message : '发送计划模式请求失败',
      );
    } finally {
      setWorkflowBusy(false);
    }
  }

  async function handleSendReview() {
    if (!cliChat || workflowBusy) return;
    let reviewRequest: CliReviewRequest;
    let defaultText: string;
    if (reviewKind === 'uncommitted') {
      reviewRequest = {
        kind: 'uncommitted',
        includeUntracked: reviewIncludeUntracked,
      };
      defaultText = '请评审当前工作区未提交的改动。';
    } else if (reviewKind === 'base') {
      const ref = reviewRef.trim();
      if (!ref) {
        report(false, '请填写要对比的基线分支或引用名称');
        return;
      }
      reviewRequest = { kind: 'base', ref };
      defaultText = `请对比基线 ${ref} 评审当前改动。`;
    } else if (reviewKind === 'commit') {
      const ref = reviewRef.trim();
      if (!ref) {
        report(false, '请填写要评审的提交号');
        return;
      }
      reviewRequest = { kind: 'commit', ref };
      defaultText = `请评审提交 ${ref} 的改动。`;
    } else {
      const instructions = reviewInstructions.trim();
      if (!instructions) {
        report(false, '请填写本次评审的具体关注点');
        return;
      }
      reviewRequest = { kind: 'custom', instructions };
      defaultText = instructions;
    }

    setWorkflowBusy(true);
    try {
      await cliChat.send(conversationId, {
        text: defaultText,
        attachments: [],
        folders: [],
        requestId: nextClientRequestId('review'),
        reviewRequest,
      });
      onConversationMutated?.();
      report(true, '已发起代码评审');
    } catch (err) {
      report(false, err instanceof Error ? err.message : '发起代码评审失败');
    } finally {
      setWorkflowBusy(false);
    }
  }

  async function handleSubmitBtw() {
    const trimmed = btwDraft.trim();
    if (!trimmed || !onAskBtw) return;
    setBtwDraft('');
    await onAskBtw(trimmed);
  }

  // --- Session CRUD / Fork / Edit / Two-step Rewind ---
  async function handleRenameSession(session: CliSession) {
    if (!cliChat || sessionBusy) return;
    const nextTitle = renameTitle.trim();
    if (!nextTitle) {
      report(false, '请输入新的会话标题');
      return;
    }
    setSessionBusy(true);
    try {
      const updated = await cliChat.updateSession(session.id, {
        title: nextTitle,
      });
      setSessions((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      setSelectedSession((curr) => (curr?.id === updated.id ? updated : curr));
      setRenamingSessionId(null);
      setRenameTitle('');
      report(true, '会话标题已更新');
    } catch (err) {
      report(false, err instanceof Error ? err.message : '重命名会话失败');
    } finally {
      setSessionBusy(false);
    }
  }

  async function handleToggleArchive(session: CliSession) {
    if (!cliChat || sessionBusy) return;
    setSessionBusy(true);
    try {
      const updated = await cliChat.updateSession(session.id, {
        archived: !session.archived,
      });
      if (!includeArchivedRef.current && updated.archived) {
        setSessions((prev) => prev.filter((item) => item.id !== updated.id));
      } else {
        setSessions((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
      }
      setSelectedSession((curr) => (curr?.id === updated.id ? updated : curr));
      report(true, updated.archived ? '会话已归档' : '已取消归档');
    } catch (err) {
      report(false, err instanceof Error ? err.message : '更新归档状态失败');
    } finally {
      setSessionBusy(false);
    }
  }

  async function handleForkSession(session: CliSession, messageId?: string) {
    if (!cliChat || sessionBusy) return;
    const startDetailSeq = detailSeqRef.current;
    setSessionBusy(true);
    try {
      const forked = await cliChat.forkSession(session.id, {
        ...(messageId ? { messageId } : {}),
        isolateWorktree: forkIsolateWorktree,
      });
      await loadSessions();
      if (detailSeqRef.current === startDetailSeq) {
        await openSessionDetail(forked);
      }
      report(true, `已创建分叉会话「${forked.title}」`);
    } catch (err) {
      report(false, err instanceof Error ? err.message : '创建会话分叉失败');
    } finally {
      setSessionBusy(false);
    }
  }

  const detailReady = Boolean(
    selectedSession &&
      !detailLoading &&
      !detailError &&
      loadedDetailSessionId === selectedSession.id,
  );

  async function handleSaveMessageEdit(messageId: string) {
    if (!cliChat || !selectedSession || !detailReady || sessionBusy) return;
    const targetSession = selectedSession;
    const nextText = editingMsgText.trim();
    if (!nextText) {
      report(false, '消息内容不能为空');
      return;
    }
    setSessionBusy(true);
    try {
      await cliChat.editMessage(targetSession.id, messageId, nextText);
      setEditingMsgId(null);
      setEditingMsgText('');
      if (selectedSessionIdRef.current === targetSession.id) {
        await openSessionDetail(targetSession);
      }
      onConversationMutated?.();
      report(true, '已更新该条消息');
    } catch (err) {
      report(false, err instanceof Error ? err.message : '编辑消息失败');
    } finally {
      setSessionBusy(false);
    }
  }

  async function handlePreviewRewind(messageId: string) {
    if (!cliChat || !selectedSession || !detailReady || sessionBusy) return;
    const targetSessionId = selectedSession.id;
    setSessionBusy(true);
    setRewindPreview(null);
    try {
      const preview = await cliChat.previewRewind(targetSessionId, {
        messageId,
        includeFileChanges: rewindIncludeFiles,
      });
      if (selectedSessionIdRef.current === targetSessionId) {
        setRewindPreview(preview);
      }
    } catch (err) {
      report(false, err instanceof Error ? err.message : '生成回退预览失败');
    } finally {
      setSessionBusy(false);
    }
  }

  async function handleConfirmRewind() {
    if (
      !cliChat ||
      !selectedSession ||
      !detailReady ||
      !rewindPreview ||
      sessionBusy
    )
      return;
    const targetSession = selectedSession;
    setSessionBusy(true);
    try {
      const res = await cliChat.rewindSession(
        targetSession.id,
        rewindPreview.previewId,
      );
      if (res.status === 'applied') {
        setRewindTargetMsgId(null);
        setRewindPreview(null);
        if (selectedSessionIdRef.current === targetSession.id) {
          await openSessionDetail(targetSession);
        }
        onConversationMutated?.();
        report(true, '已按预览完成会话回退');
      } else {
        setRewindPreview(null);
        report(false, REWIND_REJECT_REASONS[res.reason]);
      }
    } catch (err) {
      setRewindPreview(null);
      report(
        false,
        err instanceof Error ? err.message : '执行回退失败，原内容已保留',
      );
    } finally {
      setSessionBusy(false);
    }
  }

  async function handleCopyMarkdown() {
    if (!selectedSession || !detailReady) return;
    const md = formatSessionMarkdown(selectedSession.title, sessionMessages);
    try {
      await navigator.clipboard.writeText(md);
      report(true, '已复制会话 Markdown 到剪贴板');
    } catch {
      report(false, '复制失败，请尝试导出文件');
    }
  }

  function handleExportMarkdown() {
    if (!selectedSession || !detailReady) return;
    const md = formatSessionMarkdown(selectedSession.title, sessionMessages);
    downloadMarkdown(selectedSession.title || selectedSession.id, md);
    report(true, '已导出 Markdown 文件');
  }

  async function handleInspectSessionDiff() {
    if (
      !cliBridges ||
      !selectedSession ||
      !detailReady ||
      diffLoading ||
      turnDiffBusy
    )
      return;
    const targetDetailSeq = detailSeqRef.current;
    const targetSessionId = selectedSession.id;
    const seq = ++sessionDiffSeqRef.current;
    setDiffLoading(true);
    setSessionDiffStaleError(null);
    try {
      const diff = await cliBridges.getSessionDiff(targetSessionId);
      if (
        seq !== sessionDiffSeqRef.current ||
        detailSeqRef.current !== targetDetailSeq ||
        selectedSessionIdRef.current !== targetSessionId
      ) {
        return;
      }
      setSessionDiff(diff);
      setSessionDiffStaleError(null);
    } catch (err) {
      if (
        seq !== sessionDiffSeqRef.current ||
        detailSeqRef.current !== targetDetailSeq
      )
        return;
      const msg = err instanceof Error ? err.message : '读取会话变更对比失败';
      setSessionDiff(null);
      setSessionDiffStaleError(msg);
      report(false, msg);
    } finally {
      if (seq === sessionDiffSeqRef.current) setDiffLoading(false);
    }
  }

  async function handleInspectTurnDiff(
    assistantMessageId: string,
    forceReload = false,
  ) {
    if (!cliBridges || !selectedSession || !detailReady || turnDiffBusy) return;
    if (
      !forceReload &&
      turnDiffMsgId === assistantMessageId &&
      (turnDiff || turnDiffStaleMessage)
    ) {
      turnDiffSeqRef.current += 1;
      setTurnDiffMsgId(null);
      setTurnDiff(null);
      setTurnDiffStaleMessage(null);
      setTurnDiffBusy(false);
      return;
    }
    const targetDetailSeq = detailSeqRef.current;
    const targetSessionId = selectedSession.id;
    const seq = ++turnDiffSeqRef.current;
    setTurnDiffMsgId(assistantMessageId);
    setTurnDiff(null);
    setTurnDiffStaleMessage(null);
    setTurnDiffBusy(true);
    try {
      const diff = await cliBridges.getTurnDiff(targetSessionId, {
        assistantMessageId,
      });
      if (
        seq !== turnDiffSeqRef.current ||
        detailSeqRef.current !== targetDetailSeq ||
        selectedSessionIdRef.current !== targetSessionId ||
        turnDiffMsgIdRef.current !== assistantMessageId
      ) {
        return;
      }
      setTurnDiff(diff);
      setTurnDiffStaleMessage(null);
    } catch (err) {
      if (
        seq !== turnDiffSeqRef.current ||
        detailSeqRef.current !== targetDetailSeq ||
        selectedSessionIdRef.current !== targetSessionId
      ) {
        return;
      }
      setTurnDiffMsgId(null);
      setTurnDiffStaleMessage(null);
      report(
        false,
        err instanceof Error ? err.message : '读取本轮文件变更失败',
      );
    } finally {
      if (seq === turnDiffSeqRef.current) setTurnDiffBusy(false);
    }
  }

  async function handleMutateTurnDiff(action: 'revert' | 'reapply') {
    if (
      !cliBridges ||
      !selectedSession ||
      !turnDiff?.changeSetId ||
      turnDiffBusy
    )
      return;
    if (turnDiff.files.length === 0 && turnDiff.truncated) {
      report(
        false,
        '本轮改动位于受保护或工作区外路径，无法确认完整范围，已禁止直接操作',
      );
      return;
    }
    const targetDetailSeq = detailSeqRef.current;
    const targetTurnSeq = ++turnDiffSeqRef.current;
    const targetSessionId = selectedSession.id;
    const activeMsgId = turnDiffMsgId;
    const changeSetId = turnDiff.changeSetId;
    const isSameSession = () =>
      detailSeqRef.current === targetDetailSeq &&
      selectedSessionIdRef.current === targetSessionId;
    const isStillSelectedTurn = () =>
      isSameSession() &&
      turnDiffSeqRef.current === targetTurnSeq &&
      turnDiffMsgIdRef.current === activeMsgId;

    setTurnDiffBusy(true);
    try {
      const res =
        action === 'revert'
          ? await cliBridges.revertTurnDiff(targetSessionId, changeSetId)
          : await cliBridges.reapplyTurnDiff(targetSessionId, changeSetId);

      if (res.success) {
        const actionSuccessText =
          action === 'revert' ? '已撤销本轮文件变更' : '已重新应用本轮文件变更';

        // Decouple session-level cumulative diff invalidation/refresh from the turn preview toggle:
        // even if the user closed the turn diff card while waiting, refresh any open/loading cumulative diff.
        let cumulativeRefreshFailed = false;
        if (isSameSession()) {
          const nextSessionDiffSeq = ++sessionDiffSeqRef.current;
          if (sessionDiffOpenRef.current || diffLoadingRef.current) {
            setDiffLoading(true);
            setSessionDiffStaleError(null);
            try {
              const nextSessionDiff =
                await cliBridges.getSessionDiff(targetSessionId);
              if (
                sessionDiffSeqRef.current === nextSessionDiffSeq &&
                isSameSession()
              ) {
                setSessionDiff(nextSessionDiff);
                setSessionDiffStaleError(null);
              }
            } catch (refreshErr) {
              if (
                sessionDiffSeqRef.current === nextSessionDiffSeq &&
                isSameSession()
              ) {
                cumulativeRefreshFailed = true;
                setSessionDiff(null);
                setSessionDiffStaleError(
                  refreshErr instanceof Error
                    ? `${actionSuccessText}，但累计变更刷新失败：${refreshErr.message}`
                    : `${actionSuccessText}，但累计变更刷新失败，请点击重新加载。`,
                );
              }
            } finally {
              if (sessionDiffSeqRef.current === nextSessionDiffSeq) {
                setDiffLoading(false);
              }
            }
          }
        }

        if (isStillSelectedTurn()) {
          if (res.turnDiff) {
            setTurnDiff(res.turnDiff);
            setTurnDiffStaleMessage(null);
          } else if (activeMsgId) {
            const refreshed = await cliBridges
              .getTurnDiff(targetSessionId, { assistantMessageId: activeMsgId })
              .catch(() => null);
            if (isStillSelectedTurn()) {
              if (refreshed) {
                setTurnDiff(refreshed);
                setTurnDiffStaleMessage(null);
              } else {
                setTurnDiff(null);
                setTurnDiffStaleMessage(
                  `${actionSuccessText}，请重新加载本轮变更查看最新状态。`,
                );
              }
            }
          }
          report(
            true,
            cumulativeRefreshFailed
              ? `${actionSuccessText}（累计变更刷新失败，请点击重新加载）`
              : actionSuccessText,
          );
        } else if (isSameSession()) {
          report(
            true,
            cumulativeRefreshFailed
              ? `${actionSuccessText}（累计变更刷新失败，请点击重新加载）`
              : actionSuccessText,
          );
        }
      } else if (isStillSelectedTurn()) {
        const reason = TURN_DIFF_ERROR_LABELS[res.code];
        if (res.code === 'conflict' || res.code === 'not-found') {
          setTurnDiff(null);
          setTurnDiffStaleMessage(
            `${reason}，原预览已失效，请重新加载本轮变更后再操作。`,
          );
        }
        report(false, reason);
      }
    } catch (err) {
      if (!isStillSelectedTurn()) return;
      const msg = err instanceof Error ? err.message : '执行文件变更操作失败';
      if (/404|409|conflict|not-found|变更集|预览/iu.test(msg)) {
        setTurnDiff(null);
        setTurnDiffStaleMessage(`${msg}，请重新加载本轮变更后再试。`);
      }
      report(false, msg);
    } finally {
      if (turnDiffSeqRef.current === targetTurnSeq) {
        setTurnDiffBusy(false);
      }
    }
  }

  const rewindHasConflict = useMemo(
    () => Boolean(rewindPreview?.files.some((f) => f.state === 'conflict')),
    [rewindPreview],
  );

  return (
    <aside className="cli-chat-drawer">
      <header>
        <button
          type="button"
          aria-pressed={tab === 'usage'}
          onClick={() => onTabChange('usage')}
        >
          <BarChart3 size={14} /> 用量
        </button>
        <button
          type="button"
          aria-pressed={tab === 'sessions'}
          onClick={() => onTabChange('sessions')}
        >
          <History size={14} /> 会话
        </button>
        <button
          type="button"
          aria-pressed={tab === 'workflow'}
          onClick={() => onTabChange('workflow')}
        >
          <Compass size={14} /> 目标与计划
        </button>
        <button
          type="button"
          className="ml-auto"
          title="收起面板"
          onClick={onClose}
        >
          <X />
        </button>
      </header>

      <div className="pages settings">
        {banner && (
          <div
            className="account-banner"
            style={{ marginBottom: 10 }}
            role="status"
            data-tone={banner.ok ? 'ok' : 'error'}
          >
            <span>{banner.text}</span>
            <button
              type="button"
              className="icon-xs"
              aria-label="关闭提示"
              onClick={() => setBanner(null)}
            >
              <X size={12} />
            </button>
          </div>
        )}

        {!cliChat && (
          <p className="account-hint" style={{ marginBottom: 10 }}>
            当前为浏览器预览模式，实时用量、会话回退与目标管理在桌面端生效。
          </p>
        )}

        {/* ------------------- TAB 1: USAGE ------------------- */}
        {tab === 'usage' && (
          <div className="account-center">
            <div className="setting-action" style={{ marginTop: 0 }}>
              <h3>当前对话用量统计</h3>
              <button
                type="button"
                className="mini-btn ml-auto"
                disabled={usageLoading}
                onClick={() => void loadUsage()}
              >
                <RefreshCw size={13} />
                {usageLoading ? '刷新中…' : '刷新'}
              </button>
            </div>

            {usage && (
              <>
                <div className="usage-grid">
                  <div className="usage-stat">
                    <small>输入用量</small>
                    <strong>{formatCount(usage.totals.inputTokens)}</strong>
                  </div>
                  <div className="usage-stat">
                    <small>输出用量</small>
                    <strong>{formatCount(usage.totals.outputTokens)}</strong>
                  </div>
                  <div className="usage-stat">
                    <small>估算费用</small>
                    <strong>{formatCostUsd(usage.totals.costUsd)}</strong>
                  </div>
                  {usage.outputTokensPerSecond !== undefined && (
                    <div className="usage-stat">
                      <small>输出速度</small>
                      <strong>
                        {usage.outputTokensPerSecond.toFixed(1)} / 秒
                      </strong>
                    </div>
                  )}
                  {usage.totals.cacheReadTokens !== undefined && (
                    <div className="usage-stat">
                      <small>缓存读取</small>
                      <strong>
                        {formatCount(usage.totals.cacheReadTokens)}
                      </strong>
                    </div>
                  )}
                  {usage.totals.cacheWriteTokens !== undefined && (
                    <div className="usage-stat">
                      <small>缓存写入</small>
                      <strong>
                        {formatCount(usage.totals.cacheWriteTokens)}
                      </strong>
                    </div>
                  )}
                </div>

                {usage.quota && (
                  <div className="account-card">
                    <div className="account-card-head">
                      <strong>剩余额度</strong>
                      <span className="ml-auto">
                        {formatCount(usage.quota.remaining)} {usage.quota.unit}
                      </span>
                    </div>
                    {usage.quota.resetsAt && (
                      <small>
                        重置时间：
                        {usage.quota.resetsAt.slice(0, 16).replace('T', ' ')}
                      </small>
                    )}
                  </div>
                )}

                <div className="account-card">
                  <div className="account-card-head">
                    <strong>分模型明细</strong>
                  </div>
                  {usage.byModel.length === 0 ? (
                    <p className="account-hint">本段还没有产生模型调用记录。</p>
                  ) : (
                    <div className="provider-list">
                      {usage.byModel.map((row) => (
                        <div
                          key={`${row.providerId}:${row.modelId}`}
                          className="provider-item"
                        >
                          <div className="provider-item-head">
                            <strong className="truncate">{row.modelId}</strong>
                            <small className="provider-badge ml-auto">
                              {row.providerId}
                            </small>
                          </div>
                          <small>
                            输入 {formatCount(row.inputTokens)} · 输出{' '}
                            {formatCount(row.outputTokens)}
                            {row.cacheReadTokens !== undefined
                              ? ` · 缓存读 ${formatCount(row.cacheReadTokens)}`
                              : ''}
                            {' · '}费用 {formatCostUsd(row.costUsd)}
                          </small>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {/* ------------------- TAB 2: SESSIONS ------------------- */}
        {tab === 'sessions' && (
          <div className="account-center">
            <div className="setting-action" style={{ marginTop: 0 }}>
              <h3>可见会话管理</h3>
              <button
                type="button"
                className="mini-btn ml-auto"
                disabled={sessionsLoading}
                onClick={() => void loadSessions()}
              >
                <RefreshCw size={13} />
                {sessionsLoading ? '刷新中…' : '刷新'}
              </button>
            </div>

            <div className="account-card">
              <div className="inline-panel-row">
                <Search size={14} />
                <input
                  type="search"
                  className="composer-input"
                  placeholder="搜索会话标题…"
                  value={sessionQuery}
                  onChange={(e) => setSessionQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter')
                      void loadSessions({ q: sessionQuery });
                  }}
                />
                <button
                  type="button"
                  className="mini-btn"
                  disabled={sessionsLoading}
                  onClick={() => void loadSessions({ q: sessionQuery })}
                >
                  搜索
                </button>
              </div>
              <label className="account-check">
                <input
                  type="checkbox"
                  checked={includeArchived}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setIncludeArchived(next);
                    void loadSessions({ archived: next });
                  }}
                />
                <span>显示已归档会话</span>
              </label>

              {sessions.length === 0 ? (
                <p className="account-hint">暂无可显示的会话记录。</p>
              ) : (
                <div className="provider-list">
                  {sessions.map((session) => {
                    const isRenaming = renamingSessionId === session.id;
                    const isSelected = selectedSession?.id === session.id;
                    return (
                      <div key={session.id} className="provider-item">
                        {isRenaming ? (
                          <div className="inline-panel-row">
                            <input
                              type="text"
                              className="composer-input"
                              aria-label="新的会话标题"
                              value={renameTitle}
                              disabled={sessionBusy}
                              onChange={(e) => setRenameTitle(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter')
                                  void handleRenameSession(session);
                                else if (e.key === 'Escape')
                                  setRenamingSessionId(null);
                              }}
                            />
                            <button
                              type="button"
                              className="mini-btn primary-soft"
                              disabled={sessionBusy || !renameTitle.trim()}
                              onClick={() => void handleRenameSession(session)}
                            >
                              保存
                            </button>
                            <button
                              type="button"
                              className="mini-btn"
                              disabled={sessionBusy}
                              onClick={() => setRenamingSessionId(null)}
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <>
                            <div className="provider-item-head">
                              <strong className="truncate">
                                {session.title || '未命名会话'}
                              </strong>
                              {session.archived && (
                                <span className="provider-badge">已归档</span>
                              )}
                              <small className="ml-auto">
                                {session.updatedAt
                                  .slice(5, 16)
                                  .replace('T', ' ')}
                              </small>
                            </div>
                            <div className="account-actions">
                              <button
                                type="button"
                                className="mini-btn"
                                aria-pressed={isSelected}
                                onClick={() => void openSessionDetail(session)}
                              >
                                查看详情
                              </button>
                              <button
                                type="button"
                                className="mini-btn"
                                disabled={sessionBusy}
                                onClick={() => {
                                  setRenamingSessionId(session.id);
                                  setRenameTitle(session.title);
                                }}
                              >
                                <Pencil size={12} /> 改名
                              </button>
                              <button
                                type="button"
                                className="mini-btn"
                                disabled={sessionBusy}
                                onClick={() =>
                                  void handleToggleArchive(session)
                                }
                              >
                                <Archive size={12} />{' '}
                                {session.archived ? '取消归档' : '归档'}
                              </button>
                              <button
                                type="button"
                                className="mini-btn"
                                disabled={sessionBusy}
                                onClick={() => void handleForkSession(session)}
                              >
                                <GitBranch size={12} /> 分叉
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {nextCursor && (
                <button
                  type="button"
                  className="mini-btn"
                  disabled={sessionsLoading}
                  onClick={() =>
                    void loadSessions({ appendCursor: nextCursor })
                  }
                >
                  加载更多会话
                </button>
              )}
            </div>

            {selectedSession && (
              <div className="account-card">
                <div className="account-card-head">
                  <strong className="truncate">
                    {selectedSession.title || '会话详情'}
                  </strong>
                  <div className="account-actions ml-auto">
                    {cliBridges && (
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={!detailReady || diffLoading || turnDiffBusy}
                        onClick={() => void handleInspectSessionDiff()}
                      >
                        <FileDiff size={12} />{' '}
                        {diffLoading ? '读取中…' : '变更'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={!detailReady}
                      onClick={() => void handleCopyMarkdown()}
                    >
                      <Copy size={12} /> 复制
                    </button>
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={!detailReady}
                      onClick={handleExportMarkdown}
                    >
                      <Download size={12} /> 导出
                    </button>
                  </div>
                </div>

                {(sessionDiff || sessionDiffStaleError) && (
                  <div className="candidate-box">
                    <div className="account-card-head">
                      <small>
                        {sessionDiff
                          ? `会话累计文件变更（${sessionDiff.files.length} 个文件${sessionDiff.truncated ? '，部分已截断' : ''}）`
                          : '会话累计文件变更'}
                      </small>
                      <button
                        type="button"
                        className="icon-xs ml-auto"
                        aria-label="关闭会话变更对比"
                        onClick={() => {
                          sessionDiffSeqRef.current += 1;
                          setSessionDiff(null);
                          setSessionDiffStaleError(null);
                          setDiffLoading(false);
                        }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                    {sessionDiffStaleError ? (
                      <>
                        <small>{sessionDiffStaleError}</small>
                        <div className="account-actions">
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={diffLoading || turnDiffBusy}
                            onClick={() => void handleInspectSessionDiff()}
                          >
                            重新加载累计变更
                          </button>
                        </div>
                      </>
                    ) : sessionDiff && sessionDiff.files.length === 0 ? (
                      <small>
                        {sessionDiff.truncated
                          ? '该会话的变更文件位于受保护或工作区外路径，已按安全策略隐藏。'
                          : '该会话暂无可展示的文件变更。'}
                      </small>
                    ) : sessionDiff ? (
                      <div className="provider-list">
                        {sessionDiff.files.map((file) => (
                          <div
                            key={`sdiff-${file.relativePath}`}
                            className="diff-file-card"
                          >
                            <div className="account-row">
                              <span className="provider-badge">
                                {DIFF_KIND_LABELS[file.kind]}
                              </span>
                              <small style={{ wordBreak: 'break-all' }}>
                                {file.relativePath}
                              </small>
                              {(file.additions !== undefined ||
                                file.deletions !== undefined) && (
                                <small className="ml-auto">
                                  +{file.additions ?? 0} / -
                                  {file.deletions ?? 0}
                                </small>
                              )}
                            </div>
                            {file.patch && (
                              <pre className="diff-patch">{file.patch}</pre>
                            )}
                            {file.truncated && (
                              <small>（该文件差异已截断展示）</small>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                )}

                <label className="account-check">
                  <input
                    type="checkbox"
                    checked={forkIsolateWorktree}
                    onChange={(e) => setForkIsolateWorktree(e.target.checked)}
                  />
                  <span>分叉时隔离代码工作树</span>
                </label>

                {detailReady && sessionTree && (
                  <div className="candidate-box">
                    <small>分支关系</small>
                    <SessionTreeNode
                      node={sessionTree}
                      depth={0}
                      selectedId={selectedSession.id}
                      onSelect={(sess) => void openSessionDetail(sess)}
                    />
                  </div>
                )}

                {detailLoading ? (
                  <p className="account-hint">正在读取会话消息…</p>
                ) : detailError ? (
                  <div
                    className="account-banner"
                    role="alert"
                    data-tone="error"
                  >
                    <span>{detailError}</span>
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => void openSessionDetail(selectedSession)}
                    >
                      重试
                    </button>
                  </div>
                ) : !detailReady ? (
                  <p className="account-hint">正在同步会话详情…</p>
                ) : sessionMessages.length === 0 ? (
                  <p className="account-hint">该会话暂无可展示消息。</p>
                ) : (
                  <div className="provider-list">
                    {sessionMessages.map((msg) => {
                      const isEditing = editingMsgId === msg.id;
                      const isRewindTarget = rewindTargetMsgId === msg.id;
                      const roleLabel =
                        msg.kind === 'user'
                          ? '我'
                          : msg.kind === 'assistant'
                            ? 'Bunny'
                            : '系统';
                      return (
                        <div key={msg.id} className="provider-item">
                          <div className="provider-item-head">
                            <span className="provider-badge">{roleLabel}</span>
                            <small className="ml-auto">
                              {msg.at.slice(11, 16)}
                            </small>
                          </div>

                          {isEditing ? (
                            <div
                              className="provider-editor"
                              style={{ marginTop: 2 }}
                            >
                              <textarea
                                rows={3}
                                className="composer-input"
                                aria-label="编辑消息正文"
                                value={editingMsgText}
                                disabled={sessionBusy}
                                onChange={(e) =>
                                  setEditingMsgText(e.target.value)
                                }
                              />
                              <div className="account-actions justify-end">
                                <button
                                  type="button"
                                  className="mini-btn"
                                  disabled={sessionBusy}
                                  onClick={() => {
                                    setEditingMsgId(null);
                                    setEditingMsgText('');
                                  }}
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  className="mini-btn primary-soft"
                                  disabled={
                                    sessionBusy || !editingMsgText.trim()
                                  }
                                  onClick={() =>
                                    void handleSaveMessageEdit(msg.id)
                                  }
                                >
                                  保存修改
                                </button>
                              </div>
                            </div>
                          ) : (
                            <p className="session-msg-body">
                              {formatChatMessageText(msg)}
                            </p>
                          )}

                          {msg.kind === 'user' && !isEditing && detailReady && (
                            <div className="account-actions">
                              <button
                                type="button"
                                className="mini-btn"
                                disabled={sessionBusy}
                                onClick={() => {
                                  setEditingMsgId(msg.id);
                                  setEditingMsgText(msg.text);
                                }}
                              >
                                <Pencil size={12} /> 编辑
                              </button>
                              <button
                                type="button"
                                className="mini-btn"
                                disabled={sessionBusy}
                                onClick={() => {
                                  setRewindTargetMsgId(
                                    isRewindTarget ? null : msg.id,
                                  );
                                  setRewindPreview(null);
                                }}
                              >
                                <RotateCcw size={12} /> 回退到此
                              </button>
                            </div>
                          )}

                          {msg.kind === 'assistant' && detailReady && (
                            <div className="account-actions">
                              <button
                                type="button"
                                className="mini-btn"
                                disabled={sessionBusy}
                                onClick={() =>
                                  void handleForkSession(
                                    selectedSession,
                                    msg.id,
                                  )
                                }
                              >
                                <GitBranch size={12} /> 从此分叉
                              </button>
                              {cliBridges && (
                                <button
                                  type="button"
                                  className="mini-btn"
                                  disabled={turnDiffBusy}
                                  onClick={() =>
                                    void handleInspectTurnDiff(msg.id)
                                  }
                                >
                                  <FileDiff size={12} /> 本轮变更
                                </button>
                              )}
                            </div>
                          )}

                          {msg.kind === 'assistant' &&
                            turnDiffMsgId === msg.id && (
                              <div className="candidate-box">
                                {turnDiffBusy &&
                                !turnDiff &&
                                !turnDiffStaleMessage ? (
                                  <small>正在读取本轮文件变更…</small>
                                ) : turnDiffStaleMessage ? (
                                  <>
                                    <div className="account-card-head">
                                      <small>本轮变更需要刷新</small>
                                      <button
                                        type="button"
                                        className="icon-xs ml-auto"
                                        aria-label="关闭本轮变更"
                                        onClick={() => {
                                          turnDiffSeqRef.current += 1;
                                          setTurnDiffMsgId(null);
                                          setTurnDiff(null);
                                          setTurnDiffStaleMessage(null);
                                          setTurnDiffBusy(false);
                                        }}
                                      >
                                        <X size={12} />
                                      </button>
                                    </div>
                                    <small>{turnDiffStaleMessage}</small>
                                    <div className="account-actions">
                                      <button
                                        type="button"
                                        className="mini-btn"
                                        disabled={turnDiffBusy}
                                        onClick={() =>
                                          void handleInspectTurnDiff(
                                            msg.id,
                                            true,
                                          )
                                        }
                                      >
                                        重新加载本轮变更
                                      </button>
                                    </div>
                                  </>
                                ) : turnDiff ? (
                                  <>
                                    <div className="account-card-head">
                                      <small>
                                        本轮变更（{turnDiff.files.length} 个文件
                                        {turnDiff.truncated
                                          ? '，部分已截断'
                                          : ''}
                                        ）
                                      </small>
                                      <button
                                        type="button"
                                        className="icon-xs ml-auto"
                                        aria-label="关闭本轮变更"
                                        onClick={() => {
                                          turnDiffSeqRef.current += 1;
                                          setTurnDiffMsgId(null);
                                          setTurnDiff(null);
                                          setTurnDiffStaleMessage(null);
                                          setTurnDiffBusy(false);
                                        }}
                                      >
                                        <X size={12} />
                                      </button>
                                    </div>
                                    {turnDiff.files.length === 0 ? (
                                      <small>
                                        {turnDiff.truncated
                                          ? '本轮改动位于受保护或工作区外路径，无法展示完整范围，暂不支持直接撤销或重做。'
                                          : '本轮未产生文件改动。'}
                                      </small>
                                    ) : (
                                      <div className="provider-list">
                                        {turnDiff.files.map((file) => (
                                          <div
                                            key={`tdiff-${msg.id}-${file.relativePath}`}
                                            className="diff-file-card"
                                          >
                                            <div className="account-row">
                                              <span className="provider-badge">
                                                {DIFF_KIND_LABELS[file.kind]}
                                              </span>
                                              <small
                                                style={{
                                                  wordBreak: 'break-all',
                                                }}
                                              >
                                                {file.relativePath}
                                              </small>
                                              {(file.additions !== undefined ||
                                                file.deletions !==
                                                  undefined) && (
                                                <small className="ml-auto">
                                                  +{file.additions ?? 0} / -
                                                  {file.deletions ?? 0}
                                                </small>
                                              )}
                                            </div>
                                            {file.patch && (
                                              <pre className="diff-patch">
                                                {file.patch}
                                              </pre>
                                            )}
                                            {file.truncated && (
                                              <small>
                                                （该文件差异已截断展示）
                                              </small>
                                            )}
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                    {turnDiff.changeSetId &&
                                      !(
                                        turnDiff.files.length === 0 &&
                                        turnDiff.truncated
                                      ) &&
                                      (turnDiff.canUndo ||
                                        turnDiff.canReapply) && (
                                        <div className="account-actions justify-end">
                                          {turnDiff.canUndo && (
                                            <button
                                              type="button"
                                              className="mini-btn"
                                              disabled={turnDiffBusy}
                                              onClick={() =>
                                                void handleMutateTurnDiff(
                                                  'revert',
                                                )
                                              }
                                            >
                                              <RotateCcw size={12} />{' '}
                                              撤销本轮变更
                                            </button>
                                          )}
                                          {turnDiff.canReapply && (
                                            <button
                                              type="button"
                                              className="mini-btn primary-soft"
                                              disabled={turnDiffBusy}
                                              onClick={() =>
                                                void handleMutateTurnDiff(
                                                  'reapply',
                                                )
                                              }
                                            >
                                              <RotateCw size={12} /> 重新应用
                                            </button>
                                          )}
                                        </div>
                                      )}
                                  </>
                                ) : null}
                              </div>
                            )}

                          {isRewindTarget && (
                            <div className="provider-editor">
                              <strong>两步确认回退</strong>
                              <label className="account-check">
                                <input
                                  type="checkbox"
                                  checked={rewindIncludeFiles}
                                  disabled={sessionBusy}
                                  onChange={(e) => {
                                    setRewindIncludeFiles(e.target.checked);
                                    setRewindPreview(null);
                                  }}
                                />
                                <span>同时回退该点之后的文件改动</span>
                              </label>
                              <div className="account-actions">
                                <button
                                  type="button"
                                  className="mini-btn"
                                  disabled={sessionBusy}
                                  onClick={() =>
                                    void handlePreviewRewind(msg.id)
                                  }
                                >
                                  预览回退影响
                                </button>
                                <button
                                  type="button"
                                  className="mini-btn"
                                  disabled={sessionBusy}
                                  onClick={() => {
                                    setRewindTargetMsgId(null);
                                    setRewindPreview(null);
                                  }}
                                >
                                  取消
                                </button>
                              </div>

                              {rewindPreview && (
                                <div className="candidate-box">
                                  <small>
                                    预计回退{' '}
                                    <b>{rewindPreview.messagesAffected}</b>{' '}
                                    条消息（预览有效期至{' '}
                                    {rewindPreview.expiresAt.slice(11, 19)}）
                                  </small>
                                  {rewindPreview.files.length > 0 ? (
                                    <div className="provider-list">
                                      {rewindPreview.files.map((file) => (
                                        <div
                                          key={file.id}
                                          className="account-row"
                                        >
                                          <span className="truncate">
                                            {file.label}
                                          </span>
                                          <small
                                            className="sandbox-pill ml-auto"
                                            data-state={
                                              file.state === 'ready'
                                                ? 'enforced'
                                                : file.state === 'conflict'
                                                  ? 'unsupported'
                                                  : 'disabled'
                                            }
                                          >
                                            {REWIND_FILE_LABELS[file.state]}
                                          </small>
                                        </div>
                                      ))}
                                    </div>
                                  ) : (
                                    <small>无涉及文件改动。</small>
                                  )}
                                  {rewindHasConflict && (
                                    <p className="account-hint">
                                      存在冲突文件，确认提交时将被安全拦截而不会静默覆盖。
                                    </p>
                                  )}
                                  <div className="account-actions justify-end">
                                    <button
                                      type="button"
                                      className="mini-btn primary-soft"
                                      disabled={sessionBusy}
                                      onClick={() => void handleConfirmRewind()}
                                    >
                                      {sessionBusy ? '执行中…' : '确认回退'}
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* ------------------- TAB 3: WORKFLOW ------------------- */}
        {tab === 'workflow' && (
          <div className="account-center">
            <div className="setting-action" style={{ marginTop: 0 }}>
              <h3>目标、计划、评审与旁问</h3>
              <button
                type="button"
                className="mini-btn ml-auto"
                disabled={workflowLoading}
                onClick={() => void loadWorkflow()}
              >
                <RefreshCw size={13} />
                {workflowLoading ? '刷新中…' : '刷新'}
              </button>
            </div>

            {/* Goal card */}
            <div className="account-card">
              <div className="account-card-head">
                <strong>
                  <Target size={14} /> 对话目标
                </strong>
                {goal && (
                  <small className="provider-badge ml-auto">
                    {GOAL_STATE_LABELS[goal.state]}
                  </small>
                )}
              </div>
              {!goalEnabled ? (
                <p className="account-hint">当前运行时未开启目标管理能力。</p>
              ) : goal && !editingGoal ? (
                <>
                  <p className="session-msg-body">{goal.objective}</p>
                  <small>
                    {goal.tokenBudget !== undefined
                      ? `预算上限：${formatCount(goal.tokenBudget)}${goal.tokensUsed !== undefined ? `（已用 ${formatCount(goal.tokensUsed)}）` : ''}`
                      : goal.tokensUsed !== undefined
                        ? `已消耗：${formatCount(goal.tokensUsed)}（无上限）`
                        : '未设用量上限'}
                  </small>
                  <div className="account-actions">
                    {(goal.state === 'active' || goal.state === 'paused') && (
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={workflowBusy}
                        onClick={() => void handleToggleGoalPause()}
                      >
                        {goal.state === 'paused' ? (
                          <>
                            <Play size={12} /> 恢复
                          </>
                        ) : (
                          <>
                            <Pause size={12} /> 暂停
                          </>
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={workflowBusy}
                      onClick={() => {
                        setGoalObjective(goal.objective);
                        setGoalBudgetText(
                          goal.tokenBudget !== undefined
                            ? String(goal.tokenBudget)
                            : '',
                        );
                        setEditingGoal(true);
                      }}
                    >
                      <Pencil size={12} /> 编辑
                    </button>
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={workflowBusy}
                      onClick={() => void handleDeleteGoal()}
                    >
                      <Trash2 size={12} /> 清除
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <textarea
                    rows={2}
                    className="composer-input"
                    aria-label="目标说明"
                    placeholder="写下本轮对话想达成的明确目标…"
                    value={goalObjective}
                    disabled={!cliChat || workflowBusy}
                    onChange={(e) => setGoalObjective(e.target.value)}
                  />
                  <input
                    type="text"
                    className="composer-input"
                    aria-label="用量上限（可选）"
                    placeholder="可选：用量上限（正整数，留空不限制）"
                    value={goalBudgetText}
                    disabled={!cliChat || workflowBusy}
                    onChange={(e) => setGoalBudgetText(e.target.value)}
                  />
                  <div className="account-actions justify-end">
                    {editingGoal && (
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={workflowBusy}
                        onClick={() => setEditingGoal(false)}
                      >
                        取消
                      </button>
                    )}
                    <button
                      type="button"
                      className="mini-btn primary-soft"
                      disabled={
                        !cliChat || workflowBusy || !goalObjective.trim()
                      }
                      onClick={() => void handleSaveGoal()}
                    >
                      {editingGoal ? '保存目标' : '设定目标'}
                    </button>
                  </div>
                </>
              )}
            </div>

            {/* Plan card */}
            <div className="account-card">
              <div className="account-card-head">
                <strong>
                  <Sparkles size={14} /> 计划模式
                </strong>
                {planState && (
                  <small
                    className="ml-auto"
                    data-tone={planState.active ? 'ok' : undefined}
                  >
                    {!planState.available
                      ? '当前不可用'
                      : planState.active
                        ? '计划模式进行中'
                        : '未开启'}
                  </small>
                )}
              </div>
              <p className="account-hint">
                先产出方案待你确认再动手改动；通过类型化发送路径触发。
              </p>
              <input
                type="text"
                className="composer-input"
                aria-label="计划说明"
                placeholder="可选：补充本次计划或执行要求…"
                value={planNote}
                disabled={!cliChat || workflowBusy || !planState?.available}
                onChange={(e) => setPlanNote(e.target.value)}
              />
              <div className="account-actions">
                <button
                  type="button"
                  className="mini-btn primary-soft"
                  disabled={!cliChat || workflowBusy || !planState?.available}
                  onClick={() => void handleSendPlanIntent('plan-entry')}
                >
                  进入计划模式
                </button>
                <button
                  type="button"
                  className="mini-btn"
                  disabled={!cliChat || workflowBusy || !planState?.available}
                  onClick={() => void handleSendPlanIntent('plan-exit')}
                >
                  退出计划模式
                </button>
              </div>
            </div>

            {/* Review card */}
            <div className="account-card">
              <div className="account-card-head">
                <strong>代码评审</strong>
              </div>
              <label>
                评审范围
                <select
                  value={reviewKind}
                  disabled={!cliChat || workflowBusy}
                  onChange={(e) =>
                    setReviewKind(e.target.value as CliReviewRequest['kind'])
                  }
                >
                  <option value="uncommitted">未提交改动</option>
                  <option value="base">对比基线分支</option>
                  <option value="commit">指定提交</option>
                  <option value="custom">自定义评审说明</option>
                </select>
              </label>

              {reviewKind === 'uncommitted' && (
                <label className="account-check">
                  <input
                    type="checkbox"
                    checked={reviewIncludeUntracked}
                    disabled={!cliChat || workflowBusy}
                    onChange={(e) =>
                      setReviewIncludeUntracked(e.target.checked)
                    }
                  />
                  <span>包含未跟踪的新文件</span>
                </label>
              )}

              {(reviewKind === 'base' || reviewKind === 'commit') && (
                <input
                  type="text"
                  className="composer-input"
                  aria-label={reviewKind === 'base' ? '基线分支名' : '提交哈希'}
                  placeholder={
                    reviewKind === 'base' ? '例如 main' : '输入提交号（SHA）'
                  }
                  value={reviewRef}
                  disabled={!cliChat || workflowBusy}
                  onChange={(e) => setReviewRef(e.target.value)}
                />
              )}

              {reviewKind === 'custom' && (
                <textarea
                  rows={2}
                  className="composer-input"
                  aria-label="自定义评审要求"
                  placeholder="描述希望重点检查的模块、风险或约束…"
                  value={reviewInstructions}
                  disabled={!cliChat || workflowBusy}
                  onChange={(e) => setReviewInstructions(e.target.value)}
                />
              )}

              <div className="account-actions justify-end">
                <button
                  type="button"
                  className="mini-btn primary-soft"
                  disabled={!cliChat || workflowBusy}
                  onClick={() => void handleSendReview()}
                >
                  <Send size={12} /> 发起代码评审
                </button>
              </div>
            </div>

            {/* Quick /btw card */}
            <div className="account-card">
              <div className="account-card-head">
                <strong>
                  <MessageCircleQuestion size={14} /> 独立旁问（/btw）
                </strong>
              </div>
              <p className="account-hint">
                临时插问一句细节，不会写入主对话记录，也不会打断正在进行的任务。
              </p>
              <div className="inline-panel-row">
                <input
                  type="text"
                  className="composer-input"
                  aria-label="旁问内容"
                  placeholder="想顺手问什么？"
                  value={btwDraft}
                  onChange={(e) => setBtwDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleSubmitBtw();
                    }
                  }}
                />
                <button
                  type="button"
                  className="mini-btn primary-soft"
                  disabled={!btwDraft.trim() || !onAskBtw}
                  onClick={() => void handleSubmitBtw()}
                >
                  发起旁问
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
