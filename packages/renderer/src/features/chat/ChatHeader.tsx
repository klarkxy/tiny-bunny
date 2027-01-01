import type {
  AgentStatus,
  MiniApp,
  PluginSelection,
} from '@tiny-bunny/shared-contract';
import {
  Archive,
  ArrowLeft,
  Blocks,
  CheckSquare,
  Command as CommandIcon,
  Ellipsis,
  History,
  LayoutGrid,
  Settings2,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { formatShortcut } from '@/lib/platform';
import type { Route } from '@/stores';

export type BunnyMood = 'idle' | 'busy' | 'waiting';

export function deriveBunnyMood(
  status: AgentStatus,
  hasPendingDecision = false,
): BunnyMood {
  if (hasPendingDecision || status.state === 'waiting') return 'waiting';
  if (status.state === 'working') return 'busy';
  return 'idle';
}

export function BunnyAvatar({ mood }: { readonly mood: BunnyMood }) {
  return (
    <span
      className="tb-bunny-avatar"
      data-testid="bunny-avatar"
      data-mood={mood}
      aria-hidden="true"
    >
      <svg viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <path
          className="tb-bunny-ear-l"
          d="M12.5 14C10.5 8 10.5 3.5 13 2c2.2 1.6 2.5 7 1.8 12z"
          fill="var(--bubble)"
          stroke="var(--highlight-color)"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
        <path
          className="tb-bunny-ear-r"
          d="M23.5 14c2-6 2-10.5-.5-12-2.2 1.6-2.5 7-1.8 12z"
          fill="var(--bubble)"
          stroke="var(--highlight-color)"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
        <circle
          cx="18"
          cy="22"
          r="11"
          fill="var(--bubble)"
          stroke="var(--highlight-color)"
          strokeWidth="1.4"
        />
        <circle cx="14.2" cy="21" r="1.4" fill="var(--ink)" />
        <circle cx="21.8" cy="21" r="1.4" fill="var(--ink)" />
        <path
          d="M16.7 23.6c.5.7 2.1.7 2.6 0"
          stroke="var(--highlight-color)"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}

export interface ChatHeaderProps {
  readonly app?: MiniApp;
  readonly status: AgentStatus;
  readonly hasPendingDecision?: boolean;
  readonly route: Route;
  readonly activeTaskCount: number;
  readonly activePlugins: readonly PluginSelection[];
  readonly onExitMiniApp: () => void;
  readonly onTogglePlugin: (pluginId: string) => void;
  readonly onOpenMiniAppPreview: () => void;
  readonly onToggleTasks: () => void;
  readonly onToggleMiniAppList: () => void;
  readonly onOpenDrawer: () => void;
  readonly onOpenHistory: () => void;
  readonly onOpenPalette: () => void;
  readonly onOpenSettings: () => void;
}

export function ChatHeader({
  app,
  status,
  hasPendingDecision = false,
  route,
  activeTaskCount,
  activePlugins,
  onExitMiniApp,
  onTogglePlugin,
  onOpenMiniAppPreview,
  onToggleTasks,
  onToggleMiniAppList,
  onOpenDrawer,
  onOpenHistory,
  onOpenPalette,
  onOpenSettings,
}: ChatHeaderProps) {
  const mood = deriveBunnyMood(status, hasPendingDecision);

  if (app) {
    return (
      <header className="tb-topbar" data-mood={mood}>
        <Button
          variant="ghost"
          size="icon"
          className="back"
          title="回到 Bunny"
          aria-label="回到 Bunny"
          onClick={onExitMiniApp}
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
        </Button>
        <div className="tb-who-text">
          <strong className="tb-who-title truncate">{app.name}</strong>
          <span className="tb-who-status" role="status">
            {status.label}
          </span>
        </div>
        <div className="ml-auto flex items-center gap-1">
          <Popover>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                title="管理当前小程序的临时插件"
                aria-label="临时插件"
              >
                <Blocks className="size-4" aria-hidden="true" />
                <span className="sr-only">插件</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" side="bottom" className="w-60">
              <div className="flex flex-col gap-2">
                <div className="flex flex-col gap-0.5">
                  <strong className="text-sm text-foreground">临时插件</strong>
                  <p className="m-0 text-xs text-muted-foreground">
                    换段生效，可在输入框更多操作中点击「翻篇」开始新段。
                  </p>
                </div>
                <div className="flex flex-col gap-2">
                  {activePlugins.map((p) => (
                    <div
                      key={p.id}
                      className="flex items-center justify-between gap-2 text-sm"
                    >
                      <label
                        htmlFor={`plugin-switch-${p.id}`}
                        title={p.name}
                        className="min-w-0 flex-1 break-words leading-snug text-foreground"
                      >
                        {p.name}
                      </label>
                      <Badge
                        variant={p.active ? 'default' : 'secondary'}
                        className="shrink-0"
                      >
                        {p.active ? '使用中' : '未启用'}
                      </Badge>
                      <Switch
                        id={`plugin-switch-${p.id}`}
                        checked={p.selected}
                        disabled={p.own}
                        aria-label={`切换插件 ${p.name}`}
                        onCheckedChange={() => onTogglePlugin(p.id)}
                      />
                    </div>
                  ))}
                </div>
              </div>
            </PopoverContent>
          </Popover>
          <Button
            variant="secondary"
            size="sm"
            className="mobile hidden max-[756px]:inline-flex"
            onClick={onOpenMiniAppPreview}
          >
            预览
          </Button>
        </div>
      </header>
    );
  }

  const tasksActive = route.kind === 'tasks';
  const miniAppActive = route.kind === 'miniapp';
  const shortcutLabel = formatShortcut('K');

  return (
    <header className="tb-topbar" data-mood={mood}>
      <div className="tb-who">
        <BunnyAvatar mood={mood} />
        <div className="tb-who-text">
          <strong className="tb-who-title">Bunny</strong>
          <span className="tb-who-status" role="status">
            {status.label}
          </span>
        </div>
      </div>

      <nav className="ml-auto flex items-center gap-0.5" aria-label="主导航">
        <Button
          variant="ghost"
          size="icon"
          className="topbar-nav-btn min-w-8 w-auto gap-1 px-2 aria-[pressed=true]:bg-accent aria-[pressed=true]:text-primary"
          title="任务"
          aria-label="任务"
          aria-pressed={tasksActive}
          data-testid="nav-tasks"
          onClick={onToggleTasks}
        >
          <CheckSquare className="size-4" aria-hidden="true" />
          <span className="sr-only">任务</span>
          {activeTaskCount > 0 && (
            <span
              className="topbar-count"
              title={`${activeTaskCount} 项进行中`}
              aria-hidden="true"
            >
              {activeTaskCount}
            </span>
          )}
        </Button>

        <Button
          variant="ghost"
          size="icon"
          className="topbar-nav-btn aria-[pressed=true]:bg-accent aria-[pressed=true]:text-primary"
          title="小程序"
          aria-label="小程序"
          aria-pressed={miniAppActive}
          data-testid="nav-miniapp"
          onClick={onToggleMiniAppList}
        >
          <LayoutGrid className="size-4" aria-hidden="true" />
          <span className="sr-only">小程序</span>
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="topbar-nav-btn"
              title="更多"
              aria-label="更多"
              data-testid="nav-more"
            >
              <Ellipsis className="size-4" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="bottom" align="end" className="w-52">
            <DropdownMenuItem data-testid="menu-drawer" onSelect={onOpenDrawer}>
              <Archive className="size-3.5" aria-hidden="true" />
              <span>抽屉</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid="menu-history"
              onSelect={onOpenHistory}
            >
              <History className="size-3.5" aria-hidden="true" />
              <span>找以前的对话</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid="menu-palette"
              onSelect={onOpenPalette}
            >
              <CommandIcon className="size-3.5" aria-hidden="true" />
              <span>命令面板</span>
              <span className="ml-auto font-mono text-xs text-faint">
                {shortcutLabel}
              </span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              data-testid="menu-settings"
              onSelect={onOpenSettings}
            >
              <Settings2 className="size-3.5" aria-hidden="true" />
              <span>设置</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </nav>
    </header>
  );
}
