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
    <aside aria-label="小程序" data-testid="miniapp-list-view">
      <SidePanelHeader
        title="小程序"
        onClose={onClose}
        closeLabel="关闭小程序列表"
      />
      <div className="pages">
        <p className="account-hint" style={{ marginBottom: 10 }}>
          需要自己动手细磨时打开小程序，它有独立的助手和上下文，不会打扰和 Bunny
          的主线。
        </p>

        {miniapps.length === 0 ? (
          <p className="account-hint">
            还没有可用的小程序，可在「设置 ›
            小程序与插件」中启用或导入本地插件。
          </p>
        ) : (
          miniapps.map((app, index) => {
            const Icon =
              MINIAPP_ICONS[index % MINIAPP_ICONS.length] ?? FileText;
            return (
              <button
                type="button"
                className="row"
                key={app.id}
                data-miniapp-id={app.id}
                onClick={() => onEnterMiniApp(app)}
              >
                <span className="avatar">
                  <Icon />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <strong className="truncate">{app.name}</strong>
                    {app.state !== 'stopped' && (
                      <span className="provider-badge">
                        {MINIAPP_STATE_LABELS[app.state]}
                      </span>
                    )}
                  </div>
                  <p>{app.errorMessage ?? app.purpose}</p>
                </div>
                <ChevronRight className="ml-auto" />
              </button>
            );
          })
        )}

        {onOpenInstallApps && (
          <div className="board-cli-shortcuts">
            <button
              type="button"
              className="mini-btn"
              onClick={onOpenInstallApps}
            >
              安装更多小程序
            </button>
          </div>
        )}
      </div>
    </aside>
  );
});
