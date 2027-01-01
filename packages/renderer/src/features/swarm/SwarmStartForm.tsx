import type {
  SwarmMode,
  SwarmPriority,
  SwarmWorkspaceKind,
  WorkerAccessMode,
  WorkerProfile,
} from '@tiny-bunny/shared-contract';
import { Play } from 'lucide-react';
import type { RefObject } from 'react';
import { Button } from '@/components/ui/button';
import { formatProfileOptionLabel } from './swarm-helpers';

export interface SwarmStartFormProps {
  readonly mode: SwarmMode;
  readonly onModeChange: (mode: SwarmMode) => void;
  readonly title: string;
  readonly onTitleChange: (value: string) => void;
  readonly goal: string;
  readonly onGoalChange: (value: string) => void;
  readonly profileId: string;
  readonly onProfileIdChange: (value: string) => void;
  readonly enabledProfiles: readonly WorkerProfile[];
  readonly access: WorkerAccessMode;
  readonly onAccessChange: (value: WorkerAccessMode) => void;
  readonly workspace: SwarmWorkspaceKind;
  readonly onWorkspaceChange: (value: SwarmWorkspaceKind) => void;
  readonly priority: SwarmPriority;
  readonly onPriorityChange: (value: SwarmPriority) => void;
  readonly workerName: string;
  readonly onWorkerNameChange: (value: string) => void;
  readonly starting: boolean;
  readonly goalInputRef?: RefObject<HTMLTextAreaElement | null>;
  readonly onOpenWorkersSettings?: () => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

export function SwarmStartForm({
  mode,
  onModeChange,
  title,
  onTitleChange,
  goal,
  onGoalChange,
  profileId,
  onProfileIdChange,
  enabledProfiles,
  access,
  onAccessChange,
  workspace,
  onWorkspaceChange,
  priority,
  onPriorityChange,
  workerName,
  onWorkerNameChange,
  starting,
  goalInputRef,
  onOpenWorkersSettings,
  onCancel,
  onSubmit,
}: SwarmStartFormProps) {
  return (
    <section
      data-slot="swarm-start-form"
      aria-label="发起新蜂群"
      className="flex flex-col gap-2.5 rounded-[12px] border border-primary/45 bg-background p-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="m-0 text-[13px] font-semibold text-primary">
          发起新蜂群
        </h3>
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant={mode === 'team' ? 'soft' : 'ghost'}
            aria-pressed={mode === 'team'}
            onClick={() => onModeChange('team')}
          >
            协同团队 (team)
          </Button>
          <Button
            size="xs"
            variant={mode === 'direct-worker' ? 'soft' : 'ghost'}
            aria-pressed={mode === 'direct-worker'}
            onClick={() => onModeChange('direct-worker')}
          >
            直连工作器 (direct-worker)
          </Button>
        </div>
      </div>

      <label className="flex flex-col items-start gap-1 text-[11.5px] text-muted-foreground">
        <span>任务目标</span>
        <textarea
          ref={goalInputRef}
          rows={3}
          aria-label="蜂群任务目标"
          placeholder="描述要拆分协作完成的目标与交付标准…"
          className="rounded-[9px] border border-border bg-card p-2 text-xs text-foreground"
          value={goal}
          onChange={(e) => onGoalChange(e.target.value)}
        />
      </label>

      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col items-start gap-1 text-[11.5px] text-muted-foreground">
          <span>标题（可选）</span>
          <input
            type="text"
            aria-label="蜂群标题"
            placeholder="留空自动从目标生成"
            className="w-full rounded-[8px] border border-border bg-card px-2 py-1 text-xs text-foreground"
            value={title}
            onChange={(e) => onTitleChange(e.target.value)}
          />
        </label>

        <label className="flex flex-col items-start gap-1 text-[11.5px] text-muted-foreground">
          <span>工作器配置档</span>
          <select
            aria-label="选择工作器配置档"
            className="ml-0 w-full max-w-none text-xs"
            value={profileId}
            disabled={enabledProfiles.length === 0}
            onChange={(e) => onProfileIdChange(e.target.value)}
          >
            {enabledProfiles.length === 0 ? (
              <option value="">暂无已启用配置档</option>
            ) : (
              enabledProfiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {formatProfileOptionLabel(profile)}
                </option>
              ))
            )}
          </select>
        </label>
      </div>

      {enabledProfiles.length === 0 && (
        <div className="flex items-center justify-between gap-2 rounded-[8px] border border-warning/40 bg-secondary/70 px-2.5 py-1.5 text-[11.5px] text-muted-foreground">
          <span>请先在「设置 › 高级」中启用至少一个工作器配置档。</span>
          {onOpenWorkersSettings && (
            <Button size="xs" variant="soft" onClick={onOpenWorkersSettings}>
              去配置工作器
            </Button>
          )}
        </div>
      )}

      <div className="grid grid-cols-3 gap-2">
        <label className="flex flex-col items-start gap-1 text-[11.5px] text-muted-foreground">
          <span>权限</span>
          <select
            aria-label="蜂群访问权限"
            className="ml-0 w-full max-w-none text-xs"
            value={access}
            onChange={(e) => onAccessChange(e.target.value as WorkerAccessMode)}
          >
            <option value="read-write">读写 (read-write)</option>
            <option value="read">只读 (read)</option>
          </select>
        </label>

        <label className="flex flex-col items-start gap-1 text-[11.5px] text-muted-foreground">
          <span>工作区隔离</span>
          <select
            aria-label="工作区隔离方式"
            className="ml-0 w-full max-w-none text-xs"
            value={workspace}
            onChange={(e) =>
              onWorkspaceChange(e.target.value as SwarmWorkspaceKind)
            }
          >
            <option value="share">独立 Worktree (share)</option>
            <option value="inherit">共享当前工作区 (inherit)</option>
          </select>
        </label>

        <label className="flex flex-col items-start gap-1 text-[11.5px] text-muted-foreground">
          <span>优先级</span>
          <select
            aria-label="调度优先级"
            className="ml-0 w-full max-w-none text-xs"
            value={priority}
            onChange={(e) => onPriorityChange(e.target.value as SwarmPriority)}
          >
            <option value="low">低</option>
            <option value="normal">普通</option>
            <option value="high">高</option>
            <option value="urgent">紧急</option>
          </select>
        </label>
      </div>

      {mode === 'direct-worker' && (
        <label className="flex flex-col items-start gap-1 text-[11.5px] text-muted-foreground">
          <span>工作器成员名（可选，小写字母/数字）</span>
          <input
            type="text"
            aria-label="直连工作器名称"
            placeholder="如 reviewer 或 parser"
            className="w-full rounded-[8px] border border-border bg-card px-2 py-1 text-xs text-foreground"
            value={workerName}
            onChange={(e) => onWorkerNameChange(e.target.value)}
          />
        </label>
      )}

      <div className="flex items-center justify-end gap-2 pt-1">
        <Button size="xs" variant="ghost" onClick={onCancel}>
          取消
        </Button>
        <Button
          size="xs"
          variant="default"
          disabled={starting || !goal.trim() || enabledProfiles.length === 0}
          onClick={onSubmit}
        >
          <Play className="size-3" aria-hidden="true" />
          <span>{starting ? '启动中…' : '立即启动'}</span>
        </Button>
      </div>
    </section>
  );
}
