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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { formatProfileOptionLabel } from './swarm-helpers';

const EMPTY_PROFILE_SENTINEL = '__no_enabled_profile__';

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
  const selectProfileValue =
    enabledProfiles.length === 0
      ? EMPTY_PROFILE_SENTINEL
      : profileId || enabledProfiles[0]?.id || EMPTY_PROFILE_SENTINEL;

  return (
    <section
      data-slot="swarm-start-form"
      aria-label="发起新蜂群"
      className="flex flex-col gap-3 rounded-md border border-line-strong bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-sm font-semibold text-foreground">
          发起新蜂群
        </h3>
        <div className="tb-seg">
          <Button
            size="sm"
            variant="ghost"
            className="tb-seg-btn"
            aria-pressed={mode === 'team'}
            onClick={() => onModeChange('team')}
          >
            协同团队 (team)
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="tb-seg-btn"
            aria-pressed={mode === 'direct-worker'}
            onClick={() => onModeChange('direct-worker')}
          >
            直连工作器 (direct-worker)
          </Button>
        </div>
      </div>

      <label className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
        <span>任务目标</span>
        <textarea
          ref={goalInputRef}
          rows={3}
          aria-label="蜂群任务目标"
          placeholder="描述要拆分协作完成的目标与交付标准…"
          className="tb-textarea text-xs"
          value={goal}
          onChange={(e) => onGoalChange(e.target.value)}
        />
      </label>

      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
          <span>标题（可选）</span>
          <input
            type="text"
            aria-label="蜂群标题"
            placeholder="留空自动从目标生成"
            className="tb-input h-7 text-xs"
            value={title}
            onChange={(e) => onTitleChange(e.target.value)}
          />
        </label>

        <div className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
          <span>工作器配置档</span>
          <Select
            value={selectProfileValue}
            disabled={enabledProfiles.length === 0}
            onValueChange={(next) => {
              if (next !== EMPTY_PROFILE_SENTINEL) {
                onProfileIdChange(next);
              }
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label="选择工作器配置档"
              className="w-full"
            >
              <SelectValue placeholder="暂无已启用配置档" />
            </SelectTrigger>
            <SelectContent>
              {enabledProfiles.length === 0 ? (
                <SelectItem value={EMPTY_PROFILE_SENTINEL} disabled>
                  暂无已启用配置档
                </SelectItem>
              ) : (
                enabledProfiles.map((profile) => (
                  <SelectItem key={profile.id} value={profile.id}>
                    {formatProfileOptionLabel(profile)}
                  </SelectItem>
                ))
              )}
            </SelectContent>
          </Select>
        </div>
      </div>

      {enabledProfiles.length === 0 && (
        <div className="flex items-center justify-between gap-2 rounded-sm border border-warning/40 bg-warning-soft px-2.5 py-1.5 text-xs text-foreground">
          <span>请先在「设置 › 高级」中启用至少一个工作器配置档。</span>
          {onOpenWorkersSettings && (
            <Button
              size="sm"
              variant="secondary"
              onClick={onOpenWorkersSettings}
            >
              去配置工作器
            </Button>
          )}
        </div>
      )}

      <div className="grid grid-cols-3 gap-2">
        <div className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
          <span>权限</span>
          <Select
            value={access}
            onValueChange={(v) => onAccessChange(v as WorkerAccessMode)}
          >
            <SelectTrigger
              size="sm"
              aria-label="蜂群访问权限"
              className="w-full"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="read-write">读写 (read-write)</SelectItem>
              <SelectItem value="read">只读 (read)</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
          <span>工作区隔离</span>
          <Select
            value={workspace}
            onValueChange={(v) => onWorkspaceChange(v as SwarmWorkspaceKind)}
          >
            <SelectTrigger
              size="sm"
              aria-label="工作区隔离方式"
              className="w-full"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="share">独立 Worktree (share)</SelectItem>
              <SelectItem value="inherit">共享当前工作区 (inherit)</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
          <span>优先级</span>
          <Select
            value={priority}
            onValueChange={(v) => onPriorityChange(v as SwarmPriority)}
          >
            <SelectTrigger size="sm" aria-label="调度优先级" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="low">低</SelectItem>
              <SelectItem value="normal">普通</SelectItem>
              <SelectItem value="high">高</SelectItem>
              <SelectItem value="urgent">紧急</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {mode === 'direct-worker' && (
        <label className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
          <span>工作器成员名（可选，小写字母/数字）</span>
          <input
            type="text"
            aria-label="直连工作器名称"
            placeholder="如 reviewer 或 parser"
            className="tb-input h-7 text-xs"
            value={workerName}
            onChange={(e) => onWorkerNameChange(e.target.value)}
          />
        </label>
      )}

      <div className="flex items-center justify-end gap-2 pt-1">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          取消
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={starting || !goal.trim() || enabledProfiles.length === 0}
          onClick={onSubmit}
        >
          <Play className="size-3.5" aria-hidden="true" />
          <span>{starting ? '启动中…' : '立即启动'}</span>
        </Button>
      </div>
    </section>
  );
}
