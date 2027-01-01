import type {
  ActiveMiniAppArtifact,
  Board as BoardData,
  MiniApp,
} from '@tiny-bunny/shared-contract';
import { MessageSquarePlus, RefreshCw } from 'lucide-react';
import { memo } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { MINIAPP_STATE_LABELS } from './MiniAppListView';

export interface MiniAppSurfaceProps {
  readonly app: MiniApp;
  readonly back: () => void;
  readonly onRetryOpen?: (appId: string) => void;
  readonly onTellBunny?: (text: string) => void;
  readonly board: BoardData;
  readonly activeArtifact?: ActiveMiniAppArtifact;
}

/**
 * Honest MiniApp surface shell shown behind/alongside the native Electron WebContentsView
 * during starting, failure, stopped, or popped-out states. Never renders hardcoded demos.
 */
export const MiniAppSurface = memo(function MiniAppSurface({
  app,
  back,
  onRetryOpen,
  onTellBunny,
  board,
  activeArtifact,
}: MiniAppSurfaceProps) {
  const item = activeArtifact
    ? board.library.find((i) => i.id === activeArtifact.artifactId)
    : board.library.find((i) => i.appId === app.id && i.kind !== 'link');
  const headerTitle = activeArtifact?.title ?? item?.title ?? app.name;
  return (
    <aside className="tb-side paper" aria-label={app.name}>
      <header className="tb-side-head">
        <Button
          variant="ghost"
          size="sm"
          className="mobile hidden max-[756px]:inline-flex"
          onClick={back}
        >
          返回对话
        </Button>
        <strong className="truncate text-sm text-foreground">
          {headerTitle}
        </strong>
        {activeArtifact?.spaceName && (
          <Badge variant="secondary">{activeArtifact.spaceName}</Badge>
        )}
        <span className="ml-auto text-xs text-faint">
          {MINIAPP_STATE_LABELS[app.state]}
        </span>
      </header>
      <div className="pages">
        <div className="account-card miniapp-surface-card">
          <div className="account-card-head">
            <strong>{app.name}</strong>
            <Badge variant="secondary" className="ml-auto">
              {MINIAPP_STATE_LABELS[app.state]}
            </Badge>
          </div>
          {activeArtifact && (
            <p className="account-hint">
              当前带入成果：{activeArtifact.title}
              {activeArtifact.spaceName
                ? `（${activeArtifact.spaceName}）`
                : ''}
            </p>
          )}
          {app.purpose && <p className="account-hint">{app.purpose}</p>}

          {app.state === 'starting' && (
            <p className="account-hint">正在启动小程序视图，请稍候…</p>
          )}

          {app.state === 'failed' && (
            <>
              <div className="account-banner" role="alert" data-tone="error">
                <span>{app.errorMessage || '小程序启动失败，请重试。'}</span>
              </div>
              {onRetryOpen && (
                <div className="account-actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => onRetryOpen(app.id)}
                  >
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    <span>重试打开</span>
                  </Button>
                </div>
              )}
            </>
          )}

          {app.state === 'stopped' && (
            <>
              <p className="account-hint">小程序当前未运行。</p>
              {onRetryOpen && (
                <div className="account-actions">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => onRetryOpen(app.id)}
                  >
                    打开小程序
                  </Button>
                </div>
              )}
            </>
          )}

          {app.state === 'stopping' && (
            <p className="account-hint">正在关闭小程序视图…</p>
          )}

          {app.state === 'running' && (
            <>
              <p className="account-hint">
                小程序视图已就绪；如已弹出至独立窗口，可随时在左侧与细节助手继续协作。
              </p>
              {onTellBunny && (
                <div className="account-actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      onTellBunny(`关于小程序「${app.name}」的后续事项：`)
                    }
                  >
                    <MessageSquarePlus
                      className="size-3.5"
                      aria-hidden="true"
                    />
                    <span>交给 Bunny</span>
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </aside>
  );
});
