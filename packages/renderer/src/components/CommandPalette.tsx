import type {
  BoardTab,
  CliSlashCommand,
  MiniApp,
  Settings,
} from '@tiny-bunny/shared-contract';
import {
  BarChart3,
  BookOpen,
  Check,
  FolderPlus,
  History,
  LayoutGrid,
  MessageSquare,
  Minimize2,
  Monitor,
  Moon,
  PanelRight,
  Paperclip,
  Settings2,
  Sliders,
  Square,
  Sun,
  Terminal,
  Users,
} from 'lucide-react';
import { useEffect } from 'react';
import { Badge } from '@/components/ui/badge';
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from '@/components/ui/command';
import { shouldPrefillSlashCommand } from '@/lib/btw';
import { normalizeCommandName } from '@/SlashMenu';

type ThemeMode = Settings['preferences']['theme'];

const SOURCE_LABELS: Record<CliSlashCommand['source'], string> = {
  builtin: '内置',
  skill: '技能',
  bunny: 'Bunny',
};

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly slashCommands: readonly CliSlashCommand[];
  readonly slashCommandsLoading?: boolean;
  readonly miniapps: readonly MiniApp[];
  readonly activeApp?: MiniApp;
  readonly activeTheme: ThemeMode;
  readonly busy?: boolean;
  readonly lifecycleBusy?: boolean;
  readonly hasRunningTasks?: boolean;
  readonly onExecuteSlashCommand?: (
    command: CliSlashCommand,
    args: string,
  ) => Promise<void> | void;
  readonly onPrefillSlashCommand?: (draft: string) => void;
  readonly onNavigateChat: () => void;
  readonly onOpenBoard: (tab: BoardTab) => void;
  readonly onOpenSwarm?: () => void;
  readonly onOpenWorkers?: () => void;
  readonly onOpenHistory: () => void;
  readonly onOpenUsage: () => void;
  readonly onOpenSettings: () => void;
  readonly onEnterMiniApp: (app: MiniApp) => void;
  readonly onChangeTheme: (theme: ThemeMode) => void;
  readonly onCompact?: () => void;
  readonly onTurnOver?: () => void;
  readonly onChooseAndGrantFolder?: () => void;
  readonly onPickAttachments?: () => void;
  readonly onStopCurrent?: () => void;
  readonly onStopAll?: () => void;
  readonly onOpenRefresh?: () => void;
  readonly container?: HTMLElement | null;
}

/**
 * Global Command Palette (`Ctrl+K` / `Cmd+K`) built on `cmdk` + our
 * WebContentsView-safe `CommandDialog`. Unifies conversation-scoped slash
 * commands (preserving `local:btw` vs `skill:btw` semantics from PR #70),
 * quick view navigation, theme switching, and session/workspace actions.
 */
export function CommandPalette({
  open,
  onOpenChange,
  slashCommands,
  slashCommandsLoading = false,
  miniapps,
  activeApp,
  activeTheme,
  busy = false,
  lifecycleBusy = false,
  hasRunningTasks = false,
  onExecuteSlashCommand,
  onPrefillSlashCommand,
  onNavigateChat,
  onOpenBoard,
  onOpenSwarm,
  onOpenWorkers,
  onOpenHistory,
  onOpenUsage,
  onOpenSettings,
  onEnterMiniApp,
  onChangeTheme,
  onCompact,
  onTurnOver,
  onChooseAndGrantFolder,
  onPickAttachments,
  onStopCurrent,
  onStopAll,
  onOpenRefresh,
  container,
}: CommandPaletteProps) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !event.isComposing &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'k'
      ) {
        event.preventDefault();
        const nextOpen = !open;
        onOpenChange(nextOpen);
        if (nextOpen) {
          onOpenRefresh?.();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onOpenChange, onOpenRefresh]);

  const runAndClose = (action: () => void) => {
    onOpenChange(false);
    action();
  };

  const handleSelectSlash = (cmd: CliSlashCommand) => {
    onOpenChange(false);
    const normalized = normalizeCommandName(cmd.name);
    if (shouldPrefillSlashCommand(cmd)) {
      onPrefillSlashCommand?.(`/${normalized} `);
      return;
    }
    void onExecuteSlashCommand?.(cmd, '');
  };

  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (next) onOpenRefresh?.();
      }}
      container={container}
      title="全局命令面板"
      description="搜索快捷命令、切换视图、主题或执行工作区操作"
    >
      <CommandInput placeholder="搜索 /命令、看板、设置、主题或操作…" />
      <CommandList>
        <CommandEmpty>
          {slashCommandsLoading ? '正在加载命令目录…' : '没有匹配的命令或操作'}
        </CommandEmpty>

        {slashCommands.length > 0 && (
          <CommandGroup heading="快捷命令">
            {slashCommands.map((cmd) => {
              const normalized = normalizeCommandName(cmd.name);
              const displayName = `/${normalized}`;
              const unavailable = cmd.availability !== 'available';
              const keywords = [
                normalized,
                displayName,
                ...cmd.aliases.map(normalizeCommandName),
                cmd.description,
                cmd.source,
                cmd.id,
              ];
              return (
                <CommandItem
                  key={cmd.id}
                  value={`${cmd.id} ${displayName} ${cmd.description}`}
                  keywords={keywords}
                  disabled={unavailable}
                  data-command-id={cmd.id}
                  onSelect={() => handleSelectSlash(cmd)}
                >
                  <Terminal aria-hidden="true" />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-medium">{displayName}</span>
                    <span className="truncate text-[11px] text-muted-foreground">
                      {unavailable && cmd.unavailableReason
                        ? `暂不可用：${cmd.unavailableReason}`
                        : cmd.description}
                    </span>
                  </div>
                  <Badge variant="secondary" className="ml-auto shrink-0">
                    {SOURCE_LABELS[cmd.source]}
                  </Badge>
                </CommandItem>
              );
            })}
          </CommandGroup>
        )}

        {slashCommands.length > 0 && <CommandSeparator />}

        <CommandGroup heading="视图与导航">
          <CommandItem
            value="nav:chat 返回主对话 Bunny 聊天"
            keywords={['chat', 'bunny', '对话', '主界面']}
            onSelect={() => runAndClose(onNavigateChat)}
          >
            <MessageSquare aria-hidden="true" />
            <span>{activeApp ? '返回 Bunny 主对话' : '回到主对话'}</span>
          </CommandItem>
          <CommandItem
            value="nav:tasks 任务看板 tasks board"
            keywords={['tasks', 'board', '任务', '看板']}
            onSelect={() => runAndClose(() => onOpenBoard('tasks'))}
          >
            <PanelRight aria-hidden="true" />
            <span>任务看板</span>
          </CommandItem>
          <CommandItem
            value="nav:library 成果抽屉 library artifacts"
            keywords={['library', 'artifacts', '抽屉', '成果']}
            onSelect={() => runAndClose(() => onOpenBoard('library'))}
          >
            <BookOpen aria-hidden="true" />
            <span>成果抽屉</span>
          </CommandItem>
          <CommandItem
            value="nav:miniapps 小程序 miniapps"
            keywords={['miniapps', 'apps', '小程序']}
            onSelect={() => runAndClose(() => onOpenBoard('miniapps'))}
          >
            <LayoutGrid aria-hidden="true" />
            <span>小程序列表</span>
          </CommandItem>
          {onOpenSwarm && (
            <CommandItem
              value="nav:swarm 蜂群协同 swarm agents team workers"
              keywords={['swarm', '蜂群', '协同', '多智能体', 'team']}
              onSelect={() => runAndClose(onOpenSwarm)}
            >
              <Users aria-hidden="true" />
              <span>蜂群协同</span>
            </CommandItem>
          )}
          {onOpenWorkers && (
            <CommandItem
              value="nav:workers 工作器 并发配额 外部适配器 workers concurrency adapters"
              keywords={[
                'workers',
                'concurrency',
                'adapters',
                '工作器',
                '并发',
                '适配器',
              ]}
              onSelect={() => runAndClose(onOpenWorkers)}
            >
              <Sliders aria-hidden="true" />
              <span>工作器与 8 维并发</span>
            </CommandItem>
          )}
          <CommandItem
            value="nav:history 纯净历史 搜索历史 history"
            keywords={['history', '纯历史', '纯净历史', '搜索']}
            onSelect={() => runAndClose(onOpenHistory)}
          >
            <History aria-hidden="true" />
            <span>纯净历史搜索</span>
          </CommandItem>
          <CommandItem
            value="nav:usage 用量统计 token 费用 usage cost"
            keywords={['usage', 'cost', 'token', '用量', '费用']}
            onSelect={() => runAndClose(onOpenUsage)}
          >
            <BarChart3 aria-hidden="true" />
            <span>用量统计</span>
          </CommandItem>
          <CommandItem
            value="nav:settings 设置 偏好 模型 权限 settings"
            keywords={['settings', 'preferences', '设置', '模型', '权限']}
            onSelect={() => runAndClose(onOpenSettings)}
          >
            <Settings2 aria-hidden="true" />
            <span>打开设置</span>
          </CommandItem>
        </CommandGroup>

        <CommandSeparator />

        <CommandGroup heading="外观主题">
          <CommandItem
            value="theme:light 外观 暖白 浅色 light"
            keywords={['theme', 'light', '暖白', '浅色']}
            current={activeTheme === 'light'}
            currentLabel="当前主题"
            onSelect={() => runAndClose(() => onChangeTheme('light'))}
          >
            <Sun aria-hidden="true" />
            <span>切换主题：暖白</span>
            {activeTheme === 'light' && (
              <Check className="ml-auto text-primary" aria-hidden="true" />
            )}
          </CommandItem>
          <CommandItem
            value="theme:dark 外观 夜梅 深色 dark"
            keywords={['theme', 'dark', '夜梅', '深色']}
            current={activeTheme === 'dark'}
            currentLabel="当前主题"
            onSelect={() => runAndClose(() => onChangeTheme('dark'))}
          >
            <Moon aria-hidden="true" />
            <span>切换主题：夜梅</span>
            {activeTheme === 'dark' && (
              <Check className="ml-auto text-primary" aria-hidden="true" />
            )}
          </CommandItem>
          <CommandItem
            value="theme:system 外观 跟随系统 system"
            keywords={['theme', 'system', '跟随系统']}
            current={activeTheme === 'system'}
            currentLabel="当前主题"
            onSelect={() => runAndClose(() => onChangeTheme('system'))}
          >
            <Monitor aria-hidden="true" />
            <span>切换主题：跟随系统</span>
            {activeTheme === 'system' && (
              <Check className="ml-auto text-primary" aria-hidden="true" />
            )}
          </CommandItem>
        </CommandGroup>

        <CommandSeparator />

        <CommandGroup heading="会话与工作区操作">
          {onCompact && (
            <CommandItem
              value="action:compact 压缩上下文 compact"
              keywords={['compact', '压缩', '上下文']}
              disabled={lifecycleBusy}
              onSelect={() => runAndClose(onCompact)}
            >
              <Minimize2 aria-hidden="true" />
              <span>
                {lifecycleBusy ? '压缩/翻篇进行中…' : '压缩当前上下文'}
              </span>
            </CommandItem>
          )}
          {onTurnOver && (
            <CommandItem
              value="action:turnover 翻篇归档 新的一页 turnover"
              keywords={['turnover', '翻篇', '归档', '新页']}
              disabled={lifecycleBusy}
              onSelect={() => runAndClose(onTurnOver)}
            >
              <BookOpen aria-hidden="true" />
              <span>翻篇归档（开启新的一页）</span>
            </CommandItem>
          )}
          {onChooseAndGrantFolder && (
            <CommandItem
              value="action:folder 授权文件夹 工作区 folder grant"
              keywords={['folder', 'grant', '文件夹', '工作区', '授权']}
              onSelect={() => runAndClose(onChooseAndGrantFolder)}
            >
              <FolderPlus aria-hidden="true" />
              <span>授权本地文件夹</span>
            </CommandItem>
          )}
          {onPickAttachments && (
            <CommandItem
              value="action:attachment 添加附件 文件 attachment"
              keywords={['attachment', 'file', '附件', '文件']}
              onSelect={() => runAndClose(onPickAttachments)}
            >
              <Paperclip aria-hidden="true" />
              <span>添加附件</span>
            </CommandItem>
          )}
          {busy && onStopCurrent && (
            <CommandItem
              value="action:stop-current 停止当前回复 stop"
              keywords={['stop', '停止', '中断']}
              onSelect={() => runAndClose(onStopCurrent)}
            >
              <Square aria-hidden="true" />
              <span>停止当前回复</span>
            </CommandItem>
          )}
          {(busy || hasRunningTasks) && onStopAll && (
            <CommandItem
              value="action:stop-all 停止全部回复与后台任务 stop all"
              keywords={['stop all', '全部停', '停止任务']}
              onSelect={() => runAndClose(onStopAll)}
            >
              <Square aria-hidden="true" />
              <span>停止全部回复与后台任务</span>
              <CommandShortcut>全部停</CommandShortcut>
            </CommandItem>
          )}
        </CommandGroup>

        {miniapps.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="快速打开小程序">
              {miniapps.map((item) => (
                <CommandItem
                  key={item.id}
                  value={`miniapp:${item.id} ${item.name} ${item.purpose}`}
                  keywords={[item.id, item.name, item.purpose, '小程序']}
                  onSelect={() => runAndClose(() => onEnterMiniApp(item))}
                >
                  <LayoutGrid aria-hidden="true" />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-medium">{item.name}</span>
                    {item.purpose && (
                      <span className="truncate text-[11px] text-muted-foreground">
                        {item.purpose}
                      </span>
                    )}
                  </div>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}
      </CommandList>
    </CommandDialog>
  );
}
