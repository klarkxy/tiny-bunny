import type {
  BunnyBridge,
  RetainedWorktreeRecord,
} from '@tiny-bunny/shared-contract';
import {
  AlertTriangle,
  Copy,
  GitBranch,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { TechnicalDetails } from '@/components/blocks';
import { ConfirmAlertDialog } from '@/components/ConfirmAlertDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useLatestRequest } from '@/hooks/useLatestRequest';
import {
  COPY_GLOSSARY,
  copyTextToClipboard,
  formatRelativeWorktreeDisplay,
  formatUserFacingError,
} from '@/lib/copy';
import { cn } from '@/lib/utils';

export type RetainedWorktreesBridgeSlice = Pick<
  BunnyBridge,
  'listRetainedWorktrees' | 'cleanupRetainedWorktree'
>;

export interface RetainedWorktreesSectionProps {
  readonly bridge: RetainedWorktreesBridgeSlice;
  readonly visible: boolean;
  readonly onNotify?: (message: string) => void;
}

function requiresForceCleanup(record: RetainedWorktreeRecord): boolean {
  return record.dirty || record.unmergedCommits > 0 || record.inspectionFailed;
}

export function RetainedWorktreesSection({
  bridge,
  visible,
  onNotify,
}: RetainedWorktreesSectionProps) {
  const [worktrees, setWorktrees] = useState<readonly RetainedWorktreeRecord[]>(
    [],
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmForceTarget, setConfirmForceTarget] =
    useState<RetainedWorktreeRecord | null>(null);
  const listGuard = useLatestRequest();

  const loadWorktrees = useCallback(async () => {
    if (!bridge.listRetainedWorktrees) return;
    const token = listGuard.next();
    setLoading(true);
    setError(null);
    try {
      const items = await bridge.listRetainedWorktrees();
      if (!token.isCurrent()) return;
      setWorktrees(items);
    } catch (err) {
      if (!token.isCurrent()) return;
      setError(formatUserFacingError(err, '加载保留的独立分支目录失败'));
    } finally {
      if (token.isCurrent()) setLoading(false);
    }
  }, [bridge, listGuard]);

  useEffect(() => {
    if (visible && bridge.listRetainedWorktrees) {
      void loadWorktrees();
    }
  }, [visible, bridge.listRetainedWorktrees, loadWorktrees]);

  if (!bridge.listRetainedWorktrees && !bridge.cleanupRetainedWorktree) {
    return null;
  }

  const handleCopyFullPath = async (worktreePath: string) => {
    const ok = await copyTextToClipboard(worktreePath);
    onNotify?.(
      ok
        ? COPY_GLOSSARY.copyFullPathSuccess
        : COPY_GLOSSARY.copyFullPathFailure,
    );
  };

  const executeCleanup = async (
    record: RetainedWorktreeRecord,
    force: boolean,
  ) => {
    if (!bridge.cleanupRetainedWorktree) return;
    if (busyId) {
      onNotify?.('另一条分支目录正在清理中，请稍候再试');
      return;
    }
    setBusyId(record.id);
    setError(null);
    try {
      const result = await bridge.cleanupRetainedWorktree(record.id, { force });
      if (result.cleaned) {
        onNotify?.(
          force
            ? `已强制清理独立分支目录（@${record.memberName}）`
            : `已安全清理独立分支目录（@${record.memberName}）`,
        );
      } else {
        onNotify?.(`未能清理独立分支目录（@${record.memberName}）`);
      }
      setConfirmForceTarget(null);
      await loadWorktrees();
    } catch (err) {
      const msg = formatUserFacingError(err, '清理独立分支目录失败');
      setError(msg);
      onNotify?.(msg);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      data-section="retained-worktrees"
      data-testid="retained-worktrees-section"
      className="flex flex-col gap-2 rounded-md border border-border bg-background p-3"
    >
      <div className="flex items-center gap-2">
        <GitBranch
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <h4 className="m-0 text-sm font-semibold text-foreground">
          保留的独立分支目录 ({worktrees.length})
        </h4>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          disabled={loading || !bridge.listRetainedWorktrees}
          aria-label="刷新保留的独立分支目录"
          onClick={() => void loadWorktrees()}
        >
          <RefreshCw
            className={cn('size-3.5', loading && 'animate-spin')}
            aria-hidden="true"
          />
          <span>{loading ? '刷新中…' : '刷新'}</span>
        </Button>
      </div>

      <p className="m-0 text-xs text-muted-foreground">
        蜂群成员终止或删除后，包含未提交改动或未合并提交的独立分支目录会被安全保留在这里，避免意外丢失代码。
      </p>

      {error && (
        <div className="account-banner" role="alert" data-tone="error">
          <span>{error}</span>
        </div>
      )}

      {worktrees.length === 0 ? (
        <p className="m-0 text-xs text-muted-foreground">
          {loading
            ? '正在检查保留的独立分支目录…'
            : '当前没有保留的独立分支目录。'}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {worktrees.map((record) => {
            const needsForce = requiresForceCleanup(record);
            const isBusy = busyId === record.id;
            const anyBusy = busyId !== null;
            const disabled =
              anyBusy ||
              record.hasActiveOwner ||
              !bridge.cleanupRetainedWorktree;
            const relativeDisplay = formatRelativeWorktreeDisplay(
              record.worktreePath,
            );
            return (
              <div
                key={record.id}
                data-retained-worktree-id={record.id}
                className="flex flex-col gap-1.5 rounded-sm border border-border bg-card px-3 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <strong className="text-foreground">
                    {record.swarmTitle}
                  </strong>
                  <Badge variant="outline">@{record.memberName}</Badge>
                  {record.hasActiveOwner && (
                    <Badge variant="destructive">活跃占用中</Badge>
                  )}
                  {!record.existsOnDisk && (
                    <Badge variant="secondary">目录已不存在</Badge>
                  )}
                  {record.dirty && (
                    <Badge variant="warning">有未提交修改</Badge>
                  )}
                  {record.unmergedCommits > 0 && (
                    <Badge variant="warning">
                      {record.unmergedCommits} 个未合并提交
                    </Badge>
                  )}
                  {record.inspectionFailed && (
                    <Badge variant="destructive">状态检查失败</Badge>
                  )}
                  {!record.hasActiveOwner && !needsForce && (
                    <Badge variant="success">可安全清理</Badge>
                  )}
                  {bridge.cleanupRetainedWorktree && (
                    <Button
                      size="sm"
                      variant={needsForce ? 'destructive' : 'ghost'}
                      className={cn(
                        'ml-auto',
                        !needsForce &&
                          'text-destructive hover:bg-destructive/10 hover:text-destructive',
                      )}
                      disabled={disabled}
                      data-testid={`cleanup-worktree-${record.id}`}
                      aria-label={`清理分支目录 ${record.branch ?? record.id}`}
                      onClick={() => {
                        if (needsForce) {
                          setConfirmForceTarget(record);
                        } else {
                          void executeCleanup(record, false);
                        }
                      }}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      <span>
                        {isBusy
                          ? '清理中…'
                          : record.hasActiveOwner
                            ? '运行占用中'
                            : needsForce
                              ? '强制清理'
                              : '清理'}
                      </span>
                    </Button>
                  )}
                </div>

                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5 break-all font-mono">
                    {record.branch && (
                      <span className="text-foreground">
                        分支：{record.branch}
                      </span>
                    )}
                    <span>目录：{relativeDisplay}</span>
                    {record.diffStat && (
                      <span className="text-foreground">{record.diffStat}</span>
                    )}
                  </div>
                  <Button
                    variant="ghost"
                    size="xs"
                    className="shrink-0"
                    data-testid={`copy-worktree-path-${record.id}`}
                    onClick={() => void handleCopyFullPath(record.worktreePath)}
                  >
                    <Copy className="size-3" aria-hidden="true" />
                    <span>{COPY_GLOSSARY.copyFullPathLabel}</span>
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs text-faint">
                  <span>保留原因：{record.reason}</span>
                  <span>
                    保留时间：{record.retainedAt.slice(0, 16).replace('T', ' ')}
                  </span>
                </div>

                {record.hasActiveOwner && (
                  <div className="flex items-center gap-1.5 text-xs text-destructive">
                    <AlertTriangle
                      className="size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>仍有活跃进程占用此目录，请等待退出后再清理。</span>
                  </div>
                )}

                <TechnicalDetails
                  testId={`retained-wt-details-${record.id}`}
                  items={[
                    { label: '记录编号', value: record.id },
                    { label: '蜂群编号', value: record.swarmId },
                    { label: '成员编号', value: record.memberId },
                  ]}
                />
              </div>
            );
          })}
        </div>
      )}

      <ConfirmAlertDialog
        open={Boolean(confirmForceTarget)}
        onOpenChange={(open) => {
          if (!open) setConfirmForceTarget(null);
        }}
        title="确认强制清理保留的分支目录？"
        description={
          confirmForceTarget ? (
            <span className="flex flex-col gap-1.5">
              <span>
                独立分支目录「
                {confirmForceTarget.branch ??
                  formatRelativeWorktreeDisplay(
                    confirmForceTarget.worktreePath,
                  )}
                」（来自蜂群「{confirmForceTarget.swarmTitle}」的 @
                {confirmForceTarget.memberName}）包含
                {confirmForceTarget.dirty ? '未提交修改' : ''}
                {confirmForceTarget.dirty &&
                confirmForceTarget.unmergedCommits > 0
                  ? '和'
                  : ''}
                {confirmForceTarget.unmergedCommits > 0
                  ? `${confirmForceTarget.unmergedCommits} 个未合并提交`
                  : ''}
                {confirmForceTarget.inspectionFailed ? '（状态检查失败）' : ''}
                。强制清理后这些本地改动将永久删除且不可恢复。
              </span>
              <code className="rounded-sm border border-border bg-secondary/70 px-2 py-1 font-mono text-xs break-all text-foreground">
                {confirmForceTarget.branch ??
                  formatRelativeWorktreeDisplay(
                    confirmForceTarget.worktreePath,
                  )}
              </code>
            </span>
          ) : (
            ''
          )
        }
        confirmLabel="强制清理（不可恢复）"
        destructive
        busy={Boolean(confirmForceTarget && busyId === confirmForceTarget.id)}
        onConfirm={() => {
          if (confirmForceTarget) {
            return executeCleanup(confirmForceTarget, true);
          }
          return undefined;
        }}
      />
    </section>
  );
}
