import type { CliDiffFile, Task } from '@tiny-bunny/shared-contract';

export const TASK_STATE_LABELS: Record<Task['state'], string> = {
  queued: '排队中',
  running: '进行中',
  waiting: '等你决定',
  cancelling: '正在停止…',
  completed: '已完成',
  failed: '未完成',
  stopped: '已停止',
};

export const DIFF_KIND_LABELS: Record<CliDiffFile['kind'], string> = {
  added: '新增',
  modified: '修改',
  deleted: '删除',
  renamed: '重命名',
  unknown: '变更',
};

export function isTaskActive(state: Task['state']): boolean {
  return state === 'queued' || state === 'running' || state === 'waiting';
}

export function getTaskStateLabel(task: Task): string {
  return task.stateUnknown ? '状态未知' : TASK_STATE_LABELS[task.state];
}

export function canStopTask(task: Task): boolean {
  if (task.stateUnknown || !isTaskActive(task.state)) return false;
  return task.canStop !== false;
}

const VISIBLE_SESSION_HANDLE_RE = /^session:[a-f0-9]{16}$/u;

export function resolveDiffConversationId(task: Task): {
  readonly conversationId: string;
  readonly taskScoped: boolean;
} {
  const sid = task.sessionId?.trim() ?? '';
  if (sid === 'bunny' || VISIBLE_SESSION_HANDLE_RE.test(sid)) {
    return { conversationId: sid, taskScoped: sid !== 'bunny' };
  }
  return { conversationId: 'bunny', taskScoped: false };
}
