import type {
  BunnyBridge,
  Settings,
  SwarmCoreEvent,
  SwarmSummary,
  WorkerOccupancySnapshot,
} from '@tiny-bunny/shared-contract';
import {
  ArrowLeft,
  CheckCircle2,
  MessageSquare,
  Plus,
  RefreshCw,
  ShieldAlert,
  Square,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { memo, type RefObject, useRef } from 'react';
import { LiveStatusRegion, useViewFocusRestore } from '@/AccessiblePrimitives';
import { AnimatedNumber } from '@/components/AnimatedNumber';
import { ConfirmAlertDialog } from '@/components/ConfirmAlertDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useOptionalBridge } from '@/context/BridgeContext';
import { cn } from '@/lib/utils';
import { SwarmBoardTab } from './SwarmBoardTab';
import { SwarmDecisionsTab } from './SwarmDecisionsTab';
import { SwarmMembersTab } from './SwarmMembersTab';
import { SwarmStartForm } from './SwarmStartForm';
import {
  formatShortTime,
  SWARM_MODE_LABELS,
  SWARM_STATUS_META,
  type SwarmPanelTab,
} from './swarm-helpers';
import { useSwarmController } from './useSwarmController';

export interface SwarmDetailViewProps {
  readonly bridge?: BunnyBridge;
  readonly swarms: readonly SwarmSummary[];
  readonly initialSwarmId?: string | null;
  readonly initialTab?: SwarmPanelTab;
  readonly subscribeSwarmEvents?: (
    listener: (event: SwarmCoreEvent) => void,
  ) => () => void;
  readonly liveOccupancy?: WorkerOccupancySnapshot | null;
  readonly providers?: Settings['models']['providers'];
  readonly onSwarmsUpdated: (swarms: readonly SwarmSummary[]) => void;
  readonly onRefreshSwarmList?: () => Promise<void> | void;
  readonly onBack?: () => void;
  readonly onOpenWorkersSettings?: () => void;
  readonly onClose: () => void;
  readonly onNotify?: (message: string) => void;
  readonly headingRef?: RefObject<HTMLHeadingElement | null>;
}

export const SwarmDetailView = memo(function SwarmDetailView({
  bridge: bridgeProp,
  swarms,
  initialSwarmId,
  initialTab,
  subscribeSwarmEvents,
  onSwarmsUpdated,
  onRefreshSwarmList,
  onBack,
  onOpenWorkersSettings,
  onClose,
  onNotify,
  headingRef,
}: SwarmDetailViewProps) {
  const localHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const resolvedHeadingRef = headingRef ?? localHeadingRef;
  const startFormTriggerRef = useRef<HTMLButtonElement | null>(null);
  const startFormGoalRef = useRef<HTMLTextAreaElement | null>(null);
  const contextBridge = useOptionalBridge();
  const bridge = bridgeProp ?? contextBridge ?? ({} as BunnyBridge);
  const ctrl = useSwarmController({
    bridge,
    swarms,
    initialSwarmId,
    initialTab,
    subscribeSwarmEvents,
    onSwarmsUpdated,
    onRefreshSwarmList,
    onNotify,
  });

  const hasSwarmBridge = Boolean(bridge.listSwarms || bridge.startSwarm);

  const { captureTrigger: captureStartFormTrigger } = useViewFocusRestore({
    active: ctrl.startFormOpen,
    targetRef: startFormGoalRef,
    fallbackRef: startFormTriggerRef,
  });

  return (
    <aside
      data-slot="swarm-panel"
      aria-label="蜂群协同"
      className="tb-side text-foreground"
    >
      <header className="tb-side-head">
        {onBack && (
          <Button
            variant="ghost"
            size="icon"
            title="返回任务列表"
            aria-label="返回任务列表"
            onClick={onBack}
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
          </Button>
        )}
        <Users
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <h2
          ref={resolvedHeadingRef}
          tabIndex={-1}
          className="m-0 truncate text-lg font-semibold text-foreground"
        >
          {ctrl.activeSwarm ? ctrl.activeSwarm.title : '蜂群协同'}
        </h2>
        <div className="ml-auto flex items-center gap-1">
          <Button
            size="icon-sm"
            variant="ghost"
            title="刷新蜂群列表"
            aria-label="刷新蜂群列表"
            disabled={ctrl.loadingList}
            onClick={() => {
              void ctrl.refreshSwarmList();
              if (ctrl.selectedSwarmId) {
                void ctrl.loadSwarmDetail(ctrl.selectedSwarmId);
              }
            }}
          >
            <RefreshCw
              className={cn('size-3.5', ctrl.loadingList && 'animate-spin')}
              aria-hidden="true"
            />
          </Button>
          {bridge.startSwarm && (
            <Button
              ref={startFormTriggerRef}
              size="sm"
              variant="secondary"
              onClick={(event) => {
                if (!ctrl.startFormOpen) {
                  captureStartFormTrigger(event.currentTarget);
                }
                ctrl.setStartFormOpen((prev) => !prev);
                void ctrl.loadEnabledProfiles();
              }}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              <span>发起蜂群</span>
            </Button>
          )}
          <Button
            size="icon"
            variant="ghost"
            title="关闭蜂群面板"
            aria-label="关闭蜂群面板"
            onClick={onClose}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </header>

      <div className="pages flex flex-col gap-3">
        <LiveStatusRegion
          message={ctrl.panelError}
          politeness="assertive"
          className="account-banner"
          dataTone="error"
        />

        {!hasSwarmBridge && (
          <div className="account-card">
            <p className="account-hint">
              当前桌面桥接暂未启用 Swarm v2 接口，请升级 Core 后重试。
            </p>
          </div>
        )}

        {ctrl.startFormOpen && (
          <SwarmStartForm
            mode={ctrl.startMode}
            onModeChange={ctrl.setStartMode}
            title={ctrl.startTitle}
            onTitleChange={ctrl.setStartTitle}
            goal={ctrl.startGoal}
            onGoalChange={ctrl.setStartGoal}
            profileId={ctrl.startProfileId}
            onProfileIdChange={ctrl.setStartProfileId}
            enabledProfiles={ctrl.enabledProfiles}
            access={ctrl.startAccess}
            onAccessChange={ctrl.setStartAccess}
            workspace={ctrl.startWorkspace}
            onWorkspaceChange={ctrl.setStartWorkspace}
            priority={ctrl.startPriority}
            onPriorityChange={ctrl.setStartPriority}
            workerName={ctrl.startWorkerName}
            onWorkerNameChange={ctrl.setStartWorkerName}
            starting={ctrl.startingSwarm}
            goalInputRef={startFormGoalRef}
            onOpenWorkersSettings={onOpenWorkersSettings}
            onCancel={() => ctrl.setStartFormOpen(false)}
            onSubmit={() => void ctrl.handleStartSwarm()}
          />
        )}

        {swarms.length > 0 && (
          <section
            data-slot="swarm-selector"
            aria-label="蜂群列表"
            className="flex flex-col gap-1.5"
          >
            <div className="flex flex-wrap gap-1.5">
              {swarms.map((item) => {
                const selected = item.id === ctrl.selectedSwarmId;
                const statusMeta = SWARM_STATUS_META[item.status];
                return (
                  <Button
                    key={item.id}
                    variant="secondary"
                    data-swarm-id={item.id}
                    aria-pressed={selected}
                    className={cn(
                      'h-auto max-w-full flex-col items-start gap-1 rounded-md px-3 py-2 text-left text-xs font-normal whitespace-normal',
                      selected
                        ? 'border-foreground bg-card text-foreground'
                        : 'border-border bg-background text-muted-foreground hover:bg-secondary hover:text-foreground',
                    )}
                    onClick={() => ctrl.setSelectedSwarmId(item.id)}
                  >
                    <div className="flex w-full items-center gap-1.5">
                      <strong className="truncate text-foreground">
                        {item.title}
                      </strong>
                      <Badge variant={statusMeta.variant}>
                        {statusMeta.label}
                      </Badge>
                      <Badge variant="outline">
                        {SWARM_MODE_LABELS[item.mode]}
                      </Badge>
                      {item.pendingDecisions > 0 && (
                        <Badge variant="default">
                          待审批 {item.pendingDecisions}
                        </Badge>
                      )}
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {item.memberCounts.working} 运行 ·{' '}
                      {item.memberCounts.pending} 排队 · 更新于{' '}
                      {formatShortTime(item.updatedAt)}
                    </span>
                  </Button>
                );
              })}
            </div>
          </section>
        )}

        <Tabs
          value={ctrl.activeTab}
          onValueChange={(next) => {
            const tab = next as SwarmPanelTab;
            ctrl.setActiveTab(tab);
            if (ctrl.selectedSwarmId && tab === 'board') {
              void ctrl.refreshMessages(
                ctrl.selectedSwarmId,
                ctrl.lastSeq > 0 ? ctrl.lastSeq : undefined,
              );
            } else if (ctrl.selectedSwarmId && tab === 'decisions') {
              void ctrl.refreshDecisions(ctrl.selectedSwarmId);
            }
          }}
        >
          <TabsList variant="underline" className="w-full justify-start">
            <TabsTrigger value="members">
              <Users className="size-3.5" aria-hidden="true" />
              <span>成员</span>
              <span className="font-mono text-xs text-faint">
                ({ctrl.members.length})
              </span>
            </TabsTrigger>
            <TabsTrigger value="board">
              <MessageSquare className="size-3.5" aria-hidden="true" />
              <span>留言板</span>
              <span className="font-mono text-xs text-faint">
                ({ctrl.messages.length})
              </span>
            </TabsTrigger>
            <TabsTrigger value="decisions">
              <ShieldAlert className="size-3.5" aria-hidden="true" />
              <span>待审批</span>
              {ctrl.pendingDecisions.length > 0 && (
                <Badge variant="default" className="px-1.5 py-0 text-xs">
                  <AnimatedNumber value={ctrl.pendingDecisions.length} />
                </Badge>
              )}
            </TabsTrigger>
          </TabsList>

          {ctrl.activeSwarm && (
            <div
              data-slot="active-swarm-header"
              className="flex flex-col gap-1.5 rounded-md border border-border bg-background px-3 py-2.5 text-xs"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <h3 className="m-0 text-sm font-semibold text-foreground">
                  {ctrl.activeSwarm.title}
                </h3>
                <Badge
                  variant={SWARM_STATUS_META[ctrl.activeSwarm.status].variant}
                >
                  {SWARM_STATUS_META[ctrl.activeSwarm.status].label}
                </Badge>
                <Badge variant="outline">
                  {SWARM_MODE_LABELS[ctrl.activeSwarm.mode]}
                </Badge>
                <div className="ml-auto flex items-center gap-1">
                  {ctrl.activeSwarm.status === 'active' &&
                    bridge.finishSwarm && (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={ctrl.finishingSwarm || ctrl.stoppingSwarm}
                        data-testid="swarm-finish-btn"
                        onClick={() => void ctrl.handleFinishSwarm()}
                      >
                        <CheckCircle2 className="size-3.5" aria-hidden="true" />
                        <span>
                          {ctrl.finishingSwarm ? '结束中…' : '结束蜂群'}
                        </span>
                      </Button>
                    )}
                  {ctrl.activeSwarm.status === 'active' && bridge.stopSwarm && (
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={ctrl.stoppingSwarm || ctrl.finishingSwarm}
                      onClick={() => void ctrl.handleStopSwarm()}
                    >
                      <Square className="size-3" aria-hidden="true" />
                      <span>{ctrl.stoppingSwarm ? '停止中…' : '停止蜂群'}</span>
                    </Button>
                  )}
                  {bridge.deleteSwarm && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                      aria-label="删除蜂群"
                      onClick={() => {
                        ctrl.setForceDeleteWorktrees(false);
                        ctrl.setDeleteDialogOpen(true);
                      }}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      <span>删除</span>
                    </Button>
                  )}
                </div>
              </div>
              <p className="m-0 whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
                {ctrl.activeSwarm.goal}
              </p>
              <span className="break-all font-mono text-xs text-faint">
                工作区：{ctrl.activeSwarm.rootWorkspacePath}
              </span>
            </div>
          )}

          <TabsContent value="members" className="flex flex-col gap-2">
            <SwarmMembersTab
              activeSwarm={ctrl.activeSwarm}
              members={ctrl.members}
              loadingDetail={ctrl.loadingDetail}
              busyMemberId={ctrl.busyMemberId}
              canStopMember={Boolean(bridge.stopSwarmMember)}
              canKillMember={Boolean(bridge.killSwarmMember)}
              onStopMember={(mem) => void ctrl.handleStopMember(mem)}
              onRequestKillMember={ctrl.setKillMemberTarget}
            />
          </TabsContent>

          <TabsContent value="board" className="flex flex-col gap-2.5">
            <SwarmBoardTab
              activeSwarm={ctrl.activeSwarm}
              members={ctrl.members}
              messages={ctrl.messages}
              lastSeq={ctrl.lastSeq}
              draft={ctrl.boardDraft}
              onDraftChange={ctrl.setBoardDraft}
              postingMessage={ctrl.postingMessage}
              canRefresh={Boolean(bridge.listSwarmMessages)}
              canPost={Boolean(bridge.postSwarmMessage)}
              onRefresh={() =>
                ctrl.activeSwarm &&
                void ctrl.refreshMessages(
                  ctrl.activeSwarm.id,
                  ctrl.lastSeq > 0 ? ctrl.lastSeq : undefined,
                )
              }
              onInsertMention={ctrl.insertMention}
              onPost={() => void ctrl.handlePostMessage()}
            />
          </TabsContent>

          <TabsContent value="decisions" className="flex flex-col gap-2.5">
            <SwarmDecisionsTab
              activeSwarm={ctrl.activeSwarm}
              pendingDecisions={ctrl.pendingDecisions}
              resolvedDecisions={ctrl.resolvedDecisions}
              resolvingDecisionId={ctrl.resolvingDecisionId}
              canRefresh={Boolean(bridge.listSwarmDecisions)}
              onRefresh={() =>
                ctrl.activeSwarm &&
                void ctrl.refreshDecisions(ctrl.activeSwarm.id)
              }
              onResolve={(rec, label, payload) =>
                void ctrl.handleResolveDecision(rec, label, payload)
              }
            />
          </TabsContent>
        </Tabs>
      </div>

      <ConfirmAlertDialog
        open={Boolean(ctrl.killMemberTarget)}
        onOpenChange={(open) => {
          if (!open) ctrl.setKillMemberTarget(null);
        }}
        title={
          ctrl.killMemberTarget
            ? `确认终止成员 @${ctrl.killMemberTarget.name}？`
            : '确认终止成员？'
        }
        description={
          ctrl.killMemberTarget
            ? `成员 @${ctrl.killMemberTarget.name} 将立即停止且无法恢复。其独立 Worktree 中未提交或未合并的改动会被安全保留，稍后可在「设置 › 高级 › 工作器与并发」中查看或清理。`
            : ''
        }
        confirmLabel="确认终止"
        destructive
        busy={Boolean(
          ctrl.killMemberTarget &&
            ctrl.busyMemberId === ctrl.killMemberTarget.id,
        )}
        onConfirm={ctrl.handleConfirmKillMember}
      />

      <ConfirmAlertDialog
        open={ctrl.deleteDialogOpen}
        onOpenChange={(open) => {
          ctrl.setDeleteDialogOpen(open);
          if (!open) ctrl.setForceDeleteWorktrees(false);
        }}
        title="确认删除该蜂群？"
        description={
          ctrl.activeSwarm?.status === 'active'
            ? `删除「${ctrl.activeSwarm.title}」将先停止所有运行中的成员，并移除蜂群记录与留言板。`
            : `将永久移除蜂群「${ctrl.activeSwarm?.title ?? ''}」的记录与留言板。`
        }
        body={
          ctrl.shareWorktreeMembers.length > 0 ? (
            <div className="flex flex-col gap-1.5 rounded-sm border border-warning/40 bg-secondary/75 p-2 text-xs text-foreground">
              <strong className="text-warning">
                Worktree 安全保护（共 {ctrl.shareWorktreeMembers.length}{' '}
                个独立工作树）
              </strong>
              <span className="text-muted-foreground">
                默认仅清理干净的 Worktree；存在未提交修改或未合并提交的脏
                Worktree 将被安全保留在磁盘上。
              </span>
              <div className="flex flex-col gap-1 font-mono text-xs break-all whitespace-pre-wrap">
                {ctrl.shareWorktreeMembers.map((mem) => (
                  <span key={mem.id}>
                    • @{mem.name}: {mem.branch ?? 'detached'}
                    {mem.worktreePath ? ` (${mem.worktreePath})` : ''}
                  </span>
                ))}
              </div>
              <label className="mt-1 inline-flex items-center gap-2 text-xs text-destructive">
                <input
                  type="checkbox"
                  checked={ctrl.forceDeleteWorktrees}
                  onChange={(e) =>
                    ctrl.setForceDeleteWorktrees(e.target.checked)
                  }
                />
                <span>同时强制删除未提交/未合并的脏 Worktree（不可恢复）</span>
              </label>
            </div>
          ) : undefined
        }
        confirmLabel={
          ctrl.forceDeleteWorktrees ? '强制删除蜂群与工作树' : '确认删除'
        }
        destructive
        onConfirm={ctrl.handleConfirmDeleteSwarm}
      />
    </aside>
  );
});
