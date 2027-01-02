import type {
  Board as BoardData,
  ChatMessage,
  CliBridgesBridge,
  CliSessionDiff,
  InlineCard,
  MiniApp,
  Task,
} from '@tiny-bunny/shared-contract';
import {
  ArrowLeft,
  FileDiff,
  MessageSquarePlus,
  RefreshCw,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FilterChipGroup,
  type FilterChipItem,
  LiveStatusRegion,
} from '@/AccessiblePrimitives';
import { AnimatedNumber } from '@/components/AnimatedNumber';
import { AgentToolCard } from '@/components/agent/AgentToolCard';
import {
  type TechnicalDetailItem,
  TechnicalDetails,
} from '@/components/blocks';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useCliBridgesBridge } from '@/context/BridgeContext';
import { resolveArtifactOpenAction } from '@/features/drawer/history-types';
import { formatUserFacingError, SERVICE_NAME } from '@/lib/copy';
import { TaskArtifactsCard } from './TaskArtifactsCard';
import {
  canStopTask,
  DIFF_KIND_LABELS,
  getTaskStateLabel,
  resolveDiffConversationId,
} from './task-helpers';

export interface TaskDetailViewProps {
  readonly task: Task;
  readonly board: BoardData;
  readonly pendingCards: readonly InlineCard[];
  readonly cliBridges?: CliBridgesBridge;
  readonly enter: (app?: MiniApp) => void;
  readonly onReadTaskMessages?: (
    sessionId: string,
  ) => Promise<readonly ChatMessage[]>;
  readonly onOpenArtifact?: (
    artifactId: string,
    mode?: 'miniapp' | 'system' | 'link',
  ) => Promise<void> | void;
  readonly onStopTask?: (taskId: string) => void;
  readonly onFocusPendingCard?: () => void;
  readonly onTellBunny?: (text: string) => void;
  readonly onBack: () => void;
  readonly onClose: () => void;
  readonly headingRef?: React.RefObject<HTMLHeadingElement | null>;
}

export const TaskDetailView = memo(function TaskDetailView({
  task: selectedTask,
  board,
  pendingCards,
  cliBridges: cliBridgesProp,
  enter,
  onReadTaskMessages,
  onOpenArtifact,
  onStopTask,
  onFocusPendingCard,
  onTellBunny,
  onBack,
  onClose,
  headingRef,
}: TaskDetailViewProps) {
  const cliBridges = useCliBridgesBridge(cliBridgesProp);
  const miniappsById = useMemo(() => {
    const map = new Map<string, MiniApp>();
    for (const app of board.miniapps) {
      if (!map.has(app.id)) map.set(app.id, app);
    }
    return map;
  }, [board.miniapps]);

  const [activeSessionId, setActiveSessionId] = useState<string | null>(
    selectedTask.sessionId ?? null,
  );
  const [messagesSessionId, setMessagesSessionId] = useState<string | null>(
    selectedTask.sessionId ?? null,
  );
  const [taskMessages, setTaskMessages] = useState<readonly ChatMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const msgSeqRef = useRef(0);

  const [diffLoaded, setDiffLoaded] = useState(false);
  const [sessionDiff, setSessionDiff] = useState<CliSessionDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const diffSeqRef = useRef(0);

  const [followUpNote, setFollowUpNote] = useState('');
  const onReadTaskMessagesRef = useRef(onReadTaskMessages);
  onReadTaskMessagesRef.current = onReadTaskMessages;

  const loadTaskMessages = useCallback(
    async (
      sessionId: string,
      options?: { readonly clearPrevious?: boolean },
    ) => {
      const reader = onReadTaskMessagesRef.current;
      if (!reader) return;
      const seq = ++msgSeqRef.current;
      if (options?.clearPrevious) {
        setMessagesSessionId(sessionId);
        setTaskMessages([]);
      }
      setMessagesLoading(true);
      setMessagesError(null);
      try {
        const list = await reader(sessionId);
        if (seq !== msgSeqRef.current) return;
        setMessagesSessionId(sessionId);
        setTaskMessages(
          list.filter(
            (m) =>
              m.kind === 'user' ||
              m.kind === 'assistant' ||
              m.kind === 'notice',
          ),
        );
      } catch (err) {
        if (seq !== msgSeqRef.current) return;
        setMessagesSessionId(sessionId);
        setMessagesError(formatUserFacingError(err, '读取任务会话记录失败'));
      } finally {
        if (seq === msgSeqRef.current) setMessagesLoading(false);
      }
    },
    [],
  );

  const loadTaskDiff = useCallback(
    async (sessionId: string) => {
      if (!cliBridges) return;
      const seq = ++diffSeqRef.current;
      setDiffLoading(true);
      setDiffError(null);
      try {
        const diff = await cliBridges.getSessionDiff(sessionId);
        if (seq !== diffSeqRef.current) return;
        setSessionDiff(diff);
        setDiffLoaded(true);
      } catch (err) {
        if (seq !== diffSeqRef.current) return;
        setDiffError(formatUserFacingError(err, '读取文件变更失败'));
      } finally {
        if (seq === diffSeqRef.current) setDiffLoading(false);
      }
    },
    [cliBridges],
  );

  const validViewedSessionId = useMemo(() => {
    if (
      activeSessionId &&
      (activeSessionId === selectedTask.sessionId ||
        selectedTask.childSessions?.some(
          (c) => c.sessionId === activeSessionId,
        ))
    ) {
      return activeSessionId;
    }
    return selectedTask.sessionId ?? null;
  }, [selectedTask, activeSessionId]);

  useEffect(() => {
    void selectedTask.id;
    msgSeqRef.current += 1;
    diffSeqRef.current += 1;
    setActiveSessionId(selectedTask.sessionId ?? null);
    setMessagesSessionId(selectedTask.sessionId ?? null);
    setTaskMessages([]);
    setMessagesLoading(false);
    setMessagesError(null);
    setDiffLoaded(false);
    setSessionDiff(null);
    setDiffLoading(false);
    setDiffError(null);
    setFollowUpNote('');

    if (selectedTask.sessionId && onReadTaskMessagesRef.current) {
      void loadTaskMessages(selectedTask.sessionId, { clearPrevious: true });
    }
  }, [selectedTask.id, selectedTask.sessionId, loadTaskMessages]);

  useEffect(() => {
    if (activeSessionId && activeSessionId !== validViewedSessionId) {
      msgSeqRef.current += 1;
      setActiveSessionId(validViewedSessionId);
      setMessagesSessionId(validViewedSessionId);
      setTaskMessages([]);
      setMessagesError(null);
      if (validViewedSessionId && onReadTaskMessagesRef.current) {
        void loadTaskMessages(validViewedSessionId, { clearPrevious: true });
      } else {
        setMessagesLoading(false);
      }
    }
  }, [activeSessionId, validViewedSessionId, loadTaskMessages]);

  const handleSubmitTellBunny = () => {
    if (!onTellBunny) return;
    const trimmed = followUpNote.trim();
    const draft = trimmed
      ? `关于任务「${selectedTask.title}」：${trimmed}`
      : `关于任务「${selectedTask.title}」，请帮我跟进一下：`;
    setFollowUpNote('');
    onTellBunny(draft);
  };

  const taskPendingCards = pendingCards.filter(
    (c) => c.source.kind === 'worker' && c.source.taskId === selectedTask.id,
  );
  const relevantPendingCards =
    taskPendingCards.length > 0
      ? taskPendingCards
      : selectedTask.state === 'waiting'
        ? pendingCards.filter((c) => c.source.kind === 'bunny')
        : [];

  const artifactEntries = selectedTask.artifacts.map((ref) => {
    const libItem = board.library.find((item) => item.id === ref.id);
    const resolvedKind = libItem?.kind ?? ref.kind;
    const resolvedAppId = libItem?.appId ?? ref.appId;
    const role = libItem?.role ?? ref.role ?? 'deliverable';
    const fileStatus = libItem?.fileStatus ?? ref.fileStatus ?? 'available';
    const openAction = resolveArtifactOpenAction(
      { kind: resolvedKind, appId: resolvedAppId, fileStatus },
      miniappsById,
    );
    return { ref, libItem, role, fileStatus, openAction };
  });
  const deliverableEntries = artifactEntries.filter(
    (entry) => entry.role !== 'evidence',
  );
  const evidenceEntries = artifactEntries.filter(
    (entry) => entry.role === 'evidence',
  );

  const viewedSessionId = validViewedSessionId;
  const viewingChild =
    viewedSessionId && viewedSessionId !== selectedTask.sessionId
      ? (selectedTask.childSessions?.find(
          (c) => c.sessionId === viewedSessionId,
        ) ?? null)
      : null;
  const displayedTaskMessages =
    viewedSessionId && messagesSessionId === viewedSessionId
      ? taskMessages
      : [];
  const displayedMessagesError =
    viewedSessionId && messagesSessionId === viewedSessionId
      ? messagesError
      : null;
  const stoppable = canStopTask(selectedTask);

  const childSessionItems: FilterChipItem[] = [];
  if (selectedTask.sessionId) {
    const mainSessionId = selectedTask.sessionId;
    childSessionItems.push({
      id: mainSessionId,
      label: '主任务记录',
      pressed: !viewingChild,
      onClick: () => {
        setActiveSessionId(mainSessionId);
        void loadTaskMessages(mainSessionId, {
          clearPrevious: mainSessionId !== messagesSessionId,
        });
      },
    });
  }
  for (const child of selectedTask.childSessions ?? []) {
    childSessionItems.push({
      id: child.sessionId,
      label: `${child.title}（只读）`,
      pressed: viewingChild?.sessionId === child.sessionId,
      onClick: () => {
        setActiveSessionId(child.sessionId);
        void loadTaskMessages(child.sessionId, {
          clearPrevious: child.sessionId !== messagesSessionId,
        });
      },
    });
  }

  const sessionStatusMessage = !viewedSessionId
    ? '该任务尚未产生独立执行会话记录。'
    : messagesLoading && displayedTaskMessages.length === 0
      ? `正在读取${viewingChild ? '子会话' : '任务'}记录…`
      : messagesLoading && displayedTaskMessages.length > 0
        ? `正在刷新${viewingChild ? '子会话' : '任务'}记录…`
        : !displayedMessagesError && displayedTaskMessages.length === 0
          ? `该${viewingChild ? '子会话' : '任务'}暂无可回看的对话摘要。`
          : null;

  const diffTarget = resolveDiffConversationId(selectedTask);
  const hasDiffFiles = Boolean(
    diffLoaded && sessionDiff && sessionDiff.files.length > 0,
  );
  const diffStatusMessage = !cliBridges
    ? `当前${SERVICE_NAME}未启用文件变更查询能力。`
    : diffLoading
      ? '正在读取文件变更…'
      : diffError
        ? null
        : !diffLoaded
          ? diffTarget.taskScoped
            ? '点击右上角「查看任务变更」按需读取该任务修改的文件差异。'
            : '后台子任务尚未暴露独立差异句柄；可点击右上角查看当前主对话工作区累计变更。'
          : !sessionDiff || sessionDiff.files.length === 0
            ? sessionDiff?.truncated
              ? '变更位于受保护或工作区外路径，已按安全策略隐藏。'
              : '暂无可展示的工作区文件改动。'
            : `${diffTarget.taskScoped ? '任务变更' : '当前主对话工作区累计变更'}：共 ${sessionDiff.files.length} 个文件${sessionDiff.truncated ? '（部分已截断）' : ''}`;

  return (
    <aside
      className="tb-side"
      aria-label="任务详情"
      data-testid="task-detail-view"
    >
      <header className="tb-side-head">
        <Button
          variant="ghost"
          size="sm"
          className="back shrink-0"
          aria-label="返回任务列表"
          onClick={onBack}
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          <span>任务</span>
        </Button>
        <h2
          ref={headingRef}
          tabIndex={-1}
          className="truncate task-detail-title"
        >
          {selectedTask.title}
        </h2>
        <Button
          variant="ghost"
          size="icon"
          className="ml-auto shrink-0"
          title="收起"
          aria-label="收起看板"
          onClick={onClose}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </header>

      <div className="pages task-detail">
        <div className="account-card">
          <div className="account-card-head">
            <i
              className="task-dot"
              data-state={selectedTask.state}
              aria-hidden="true"
            />
            <h3>现在做到哪了</h3>
            {selectedTask.spaceName && (
              <Badge variant="secondary">{selectedTask.spaceName}</Badge>
            )}
            <Badge variant="secondary" className="ml-auto">
              {getTaskStateLabel(selectedTask)}
            </Badge>
          </div>
          <p className="account-hint">
            {selectedTask.label || '暂无最新进度说明。'}
          </p>
          {selectedTask.progress && (
            <>
              <span className="text-xs text-muted-foreground">
                进度：
                <AnimatedNumber value={selectedTask.progress.done} /> /{' '}
                <AnimatedNumber value={selectedTask.progress.total} />{' '}
                {selectedTask.progress.unit}
              </span>
              <progress
                className="tb-meter"
                aria-label={selectedTask.title}
                value={selectedTask.progress.done}
                max={selectedTask.progress.total}
              />
            </>
          )}
          <div className="account-actions">
            <span className="text-xs text-faint">
              更新于 {selectedTask.updatedAt.slice(5, 16).replace('T', ' ')}
            </span>
            {stoppable && onStopTask && (
              <Button
                variant="destructive"
                size="sm"
                className="ml-auto"
                onClick={() => onStopTask(selectedTask.id)}
              >
                <Square className="size-3" aria-hidden="true" />
                <span>停止任务</span>
              </Button>
            )}
            {viewedSessionId && onReadTaskMessages && (
              <Button
                variant="secondary"
                size="sm"
                className={stoppable && onStopTask ? '' : 'ml-auto'}
                disabled={messagesLoading}
                onClick={() => void loadTaskMessages(viewedSessionId)}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                <span>{messagesLoading ? '读取中…' : '刷新记录'}</span>
              </Button>
            )}
          </div>

          {selectedTask.childSessions &&
            selectedTask.childSessions.length > 0 && (
              <FilterChipGroup
                label="执行子会话（只读）"
                className="tb-chips"
                items={childSessionItems}
              />
            )}

          <LiveStatusRegion
            politeness="assertive"
            className="account-banner"
            dataTone="error"
            message={viewedSessionId ? displayedMessagesError : null}
            action={
              viewedSessionId ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void loadTaskMessages(viewedSessionId)}
                >
                  重试
                </Button>
              ) : undefined
            }
          />
          <LiveStatusRegion
            politeness="polite"
            className="account-hint"
            message={sessionStatusMessage}
            visuallyHidden={Boolean(
              messagesLoading && displayedTaskMessages.length > 0,
            )}
          />
          {viewedSessionId &&
            !displayedMessagesError &&
            displayedTaskMessages.length > 0 && (
              <div className="provider-list">
                {displayedTaskMessages.map((msg) => (
                  <div key={msg.id} className="provider-item">
                    <div className="provider-item-head">
                      <Badge variant="secondary">
                        {msg.kind === 'user'
                          ? '指令'
                          : msg.kind === 'assistant'
                            ? '答复'
                            : '提示'}
                      </Badge>
                      <span className="ml-auto text-xs text-faint">
                        {msg.at.slice(11, 16)}
                      </span>
                    </div>
                    <p className="session-msg-body">
                      {msg.kind === 'user' ||
                      msg.kind === 'assistant' ||
                      msg.kind === 'notice'
                        ? msg.text
                        : ''}
                    </p>
                  </div>
                ))}
              </div>
            )}
        </div>

        <div className="account-card">
          <div className="account-card-head">
            <h3>
              <ShieldAlert className="size-3.5" aria-hidden="true" />{' '}
              需要我决定什么
            </h3>
            {relevantPendingCards.length > 0 && (
              <Badge variant="default" className="ml-auto">
                <AnimatedNumber value={relevantPendingCards.length} /> 项待处理
              </Badge>
            )}
          </div>
          {relevantPendingCards.length === 0 ? (
            <p className="account-hint">当前没有待你确认或回答的事项。</p>
          ) : (
            <div className="provider-list">
              {relevantPendingCards.map((c) => (
                <div key={c.id} className="provider-item">
                  <div className="provider-item-head">
                    <strong className="truncate text-sm text-foreground">
                      {c.action}
                    </strong>
                    <span className="ml-auto text-xs text-faint">
                      {c.requester}
                    </span>
                  </div>
                  {c.reason && (
                    <span className="text-xs text-muted-foreground">
                      {c.reason}
                    </span>
                  )}
                  {onFocusPendingCard && (
                    <div className="account-actions">
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={onFocusPendingCard}
                      >
                        回到主对话处理
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="account-card">
          <div className="account-card-head">
            <h3>
              <FileDiff className="size-3.5" aria-hidden="true" />{' '}
              改了什么（文件变更）
            </h3>
            {cliBridges && (
              <Button
                variant="secondary"
                size="sm"
                className="ml-auto"
                disabled={diffLoading}
                onClick={() => void loadTaskDiff(diffTarget.conversationId)}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                <span>
                  {diffLoading
                    ? '读取中…'
                    : diffLoaded
                      ? '刷新变更'
                      : diffTarget.taskScoped
                        ? '查看任务变更'
                        : '查看工作区变更'}
                </span>
              </Button>
            )}
          </div>
          <LiveStatusRegion
            politeness="assertive"
            className="account-banner"
            dataTone="error"
            message={cliBridges ? diffError : null}
            action={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadTaskDiff(diffTarget.conversationId)}
              >
                重试
              </Button>
            }
          />
          <LiveStatusRegion
            politeness="polite"
            className="account-hint"
            message={diffStatusMessage}
            visuallyHidden={Boolean(hasDiffFiles && !diffLoading)}
          />
          {cliBridges && !diffError && hasDiffFiles && sessionDiff && (
            <div className="provider-list">
              <span className="text-xs text-muted-foreground">
                {diffTarget.taskScoped
                  ? '任务变更'
                  : '当前主对话工作区累计变更'}
                ：共 <AnimatedNumber value={sessionDiff.files.length} /> 个文件
                {sessionDiff.truncated ? '（部分已截断）' : ''}
              </span>
              {sessionDiff.files.map((file) => (
                <AgentToolCard
                  key={`task-diff-${file.relativePath}`}
                  name={file.relativePath}
                  status="completed"
                  statusLabel={DIFF_KIND_LABELS[file.kind]}
                  icon={
                    <FileDiff
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                  }
                  meta={
                    file.additions !== undefined || file.deletions !== undefined
                      ? `+${file.additions ?? 0} / -${file.deletions ?? 0}`
                      : undefined
                  }
                  output={file.patch}
                  outputAsReadonlyTextarea
                  outputAriaLabel={`${file.relativePath} 文件差异`}
                  wrapName
                  defaultOpen
                >
                  {file.truncated && (
                    <span className="text-xs text-muted-foreground">
                      （该文件差异已截断展示）
                    </span>
                  )}
                </AgentToolCard>
              ))}
            </div>
          )}
        </div>

        <TaskArtifactsCard
          taskTitle={selectedTask.title}
          deliverableEntries={deliverableEntries}
          evidenceEntries={evidenceEntries}
          enter={enter}
          onOpenArtifact={onOpenArtifact}
          onTellBunny={onTellBunny}
        />

        {onTellBunny && (
          <div className="account-card tell-bunny-card">
            <div className="account-card-head">
              <h3>
                <MessageSquarePlus className="size-3.5" aria-hidden="true" />{' '}
                告诉 Bunny
              </h3>
            </div>
            <p className="account-hint">
              后台任务详情为只读；补充说明将带任务引用填入主对话输入框，由你确认后发送。
            </p>
            <div className="inline-panel-row">
              <input
                type="text"
                className="tb-input h-7 text-xs"
                aria-label="告诉 Bunny 关于该任务的补充说明"
                placeholder="补充要求、调整方向或追问进度…"
                value={followUpNote}
                onChange={(e) => setFollowUpNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleSubmitTellBunny();
                  }
                }}
              />
              <Button
                variant="secondary"
                size="sm"
                onClick={handleSubmitTellBunny}
              >
                填入主对话
              </Button>
            </div>
          </div>
        )}

        <TechnicalDetails
          testId={`task-details-${selectedTask.id}`}
          items={(() => {
            const items: TechnicalDetailItem[] = [
              { label: '任务编号', value: selectedTask.id },
            ];
            if (selectedTask.sessionId) {
              items.push({ label: '会话编号', value: selectedTask.sessionId });
            }
            if (selectedTask.spaceName) {
              items.push({ label: '所属空间', value: selectedTask.spaceName });
            }
            return items;
          })()}
        />
      </div>
    </aside>
  );
});
