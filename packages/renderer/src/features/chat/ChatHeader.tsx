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
  Rabbit,
  Settings2,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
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
import type { Route } from '@/stores';

export interface ChatHeaderProps {
  readonly app?: MiniApp;
  readonly status: AgentStatus;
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
  if (app) {
    return (
      <header>
        <button
          type="button"
          className="back"
          title="回到 Bunny"
          aria-label="回到 Bunny"
          onClick={onExitMiniApp}
        >
          <ArrowLeft />
        </button>
        <strong className="truncate">{app.name}</strong>
        <span className="pill">{status.label}</span>
        <div className="ml-auto">
          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="bar-btn"
                title="管理当前小程序的临时插件"
                aria-label="临时插件"
              >
                <Blocks /> 插件
              </button>
            </PopoverTrigger>
            <PopoverContent align="end" side="bottom" className="w-60">
              <div className="flex flex-col gap-2">
                <div className="flex flex-col gap-0.5">
                  <strong className="text-[13px]">临时插件</strong>
                  <p className="text-xs text-muted-foreground">
                    换段生效，可在输入框更多操作中点击「翻篇」开始新段。
                  </p>
                </div>
                <div className="flex flex-col gap-2">
                  {activePlugins.map((p) => (
                    <div
                      key={p.id}
                      className="flex items-center justify-between gap-2 text-[13px]"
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
        </div>
        <button type="button" className="mobile" onClick={onOpenMiniAppPreview}>
          预览
        </button>
      </header>
    );
  }

  const tasksActive = route.kind === 'tasks';
  const miniAppActive = route.kind === 'miniapp';
  const shortcutLabel =
    typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)
      ? '⌘K'
      : 'Ctrl+K';

  return (
    <header>
      <span className="avatar">
        <Rabbit size={23} />
      </span>
      <strong className="brand">Bunny</strong>
      <span className="pill">{status.label}</span>
      <nav className="ml-auto flex items-center gap-0.5" aria-label="主导航">
        <button
          type="button"
          className="topbar-nav-btn"
          title="任务"
          aria-label="任务"
          aria-pressed={tasksActive}
          data-testid="nav-tasks"
          onClick={onToggleTasks}
        >
          <CheckSquare size={15} aria-hidden="true" />
          <span>任务</span>
          {activeTaskCount > 0 && (
            <span
              className="topbar-count"
              title={`${activeTaskCount} 项进行中`}
              aria-hidden="true"
            >
              {activeTaskCount}
            </span>
          )}
        </button>

        <button
          type="button"
          className="topbar-nav-btn"
          title="小程序"
          aria-label="小程序"
          aria-pressed={miniAppActive}
          data-testid="nav-miniapp"
          onClick={onToggleMiniAppList}
        >
          <LayoutGrid size={15} aria-hidden="true" />
          <span>小程序</span>
        </button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="topbar-nav-btn"
              title="更多"
              aria-label="更多"
              data-testid="nav-more"
            >
              <Ellipsis size={16} aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="bottom" align="end" className="w-52">
            <DropdownMenuItem data-testid="menu-drawer" onSelect={onOpenDrawer}>
              <Archive size={14} aria-hidden="true" />
              <span>抽屉</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid="menu-history"
              onSelect={onOpenHistory}
            >
              <History size={14} aria-hidden="true" />
              <span>找以前的对话</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid="menu-palette"
              onSelect={onOpenPalette}
            >
              <CommandIcon size={14} aria-hidden="true" />
              <span>命令面板</span>
              <span className="ml-auto text-[11px] text-muted-foreground">
                {shortcutLabel}
              </span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              data-testid="menu-settings"
              onSelect={onOpenSettings}
            >
              <Settings2 size={14} aria-hidden="true" />
              <span>设置</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </nav>
    </header>
  );
}
