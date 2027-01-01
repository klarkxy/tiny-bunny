import type { MiniApp } from '@tiny-bunny/shared-contract';
import {
  Calendar,
  ChevronRight,
  FileText,
  Images,
  Paintbrush,
  Sheet,
} from 'lucide-react';
import { memo } from 'react';
import { SidePanelHeader } from '@/components/blocks';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

export const MINIAPP_STATE_LABELS: Record<MiniApp['state'], string> = {
  stopped: '未运行',
  starting: '启动中…',
  running: '运行中',
  stopping: '正在停止…',
  failed: '启动失败',
};

const MINIAPP_ICONS = [FileText, Sheet, Paintbrush, Calendar, Images];

export interface MiniAppListViewProps {
  readonly miniapps: readonly MiniApp[];
  readonly onEnterMiniApp: (app: MiniApp) => void;
  readonly onOpenInstallApps?: () => void;
  readonly onClose: () => void;
}

export const MiniAppListView = memo(function MiniAppListView({
  miniapps,
  onEnterMiniApp,
  onOpenInstallApps,
  onClose,
}: MiniAppListViewProps) {
  return (
    <aside
      className="tb-side"
      aria-label="小程序"
      data-testid="miniapp-list-view"
    >
      <SidePanelHeader
        title="小程序"
        onClose={onClose}
        closeLabel="关闭小程序列表"
      />
      <div className="pages flex flex-col gap-3">
        <p className="account-hint">
          需要自己动手细磨时打开小程序，它有独立的助手和上下文，不会打扰和 Bunny
          的主线。
        </p>

        {miniapps.length === 0 ? (
          <div className="tb-card">
            <p className="account-hint">
              还没有可用的小程序，可在「设置 ›
              小程序与插件」中启用或导入本地插件。
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {miniapps.map((app, index) => {
              const Icon =
                MINIAPP_ICONS[index % MINIAPP_ICONS.length] ?? FileText;
              return (
                <Button
                  key={app.id}
                  variant="secondary"
                  className="h-auto w-full justify-start gap-3 rounded-md border-border bg-background p-3 text-left font-normal hover:border-line-strong hover:bg-secondary/60"
                  data-miniapp-id={app.id}
                  onClick={() => onEnterMiniApp(app)}
                >
                  <span className="tb-app-avatar">
                    <Icon className="size-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <strong className="truncate text-sm text-foreground">
                        {app.name}
                      </strong>
                      {app.state !== 'stopped' && (
                        <Badge
                          variant={
                            app.state === 'failed'
                              ? 'destructive'
                              : app.state === 'running'
                                ? 'success'
                                : 'secondary'
                          }
                        >
                          {MINIAPP_STATE_LABELS[app.state]}
                        </Badge>
                      )}
                    </div>
                    <p className="m-0 mt-0.5 truncate text-xs text-muted-foreground">
                      {app.errorMessage ?? app.purpose}
                    </p>
                  </div>
                  <ChevronRight
                    className="ml-auto size-4 shrink-0 text-faint"
                    aria-hidden="true"
                  />
                </Button>
              );
            })}
          </div>
        )}

        {onOpenInstallApps && (
          <div className="board-cli-shortcuts">
            <Button variant="secondary" size="sm" onClick={onOpenInstallApps}>
              安装更多小程序
            </Button>
          </div>
        )}
      </div>
    </aside>
  );
});
