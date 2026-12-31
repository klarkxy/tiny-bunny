import type {
  ActiveMiniAppArtifact,
  Board as BoardData,
  MiniApp,
} from '@tiny-bunny/shared-contract';
import { MessageSquarePlus, RefreshCw } from 'lucide-react';
import { memo } from 'react';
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
    <aside className="paper" aria-label={app.name}>
      <header>
        <button type="button" className="mobile" onClick={back}>
          返回对话
        </button>
        <strong className="truncate">{headerTitle}</strong>
        {activeArtifact?.spaceName && (
          <span className="provider-badge">{activeArtifact.spaceName}</span>
        )}
        <small className="ml-auto">{MINIAPP_STATE_LABELS[app.state]}</small>
      </header>
      <div className="pages">
        <div className="account-card miniapp-surface-card">
          <div className="account-card-head">
            <strong>{app.name}</strong>
            <span className="provider-badge ml-auto">
              {MINIAPP_STATE_LABELS[app.state]}
            </span>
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
                  <button
                    type="button"
                    className="mini-btn primary-soft"
                    onClick={() => onRetryOpen(app.id)}
                  >
                    <RefreshCw size={12} /> 重试打开
                  </button>
                </div>
              )}
            </>
          )}

          {app.state === 'stopped' && (
            <>
              <p className="account-hint">小程序当前未运行。</p>
              {onRetryOpen && (
                <div className="account-actions">
                  <button
                    type="button"
                    className="mini-btn primary-soft"
                    onClick={() => onRetryOpen(app.id)}
                  >
                    打开小程序
                  </button>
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
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() =>
                      onTellBunny(`关于小程序「${app.name}」的后续事项：`)
                    }
                  >
                    <MessageSquarePlus size={12} /> 交给 Bunny
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </aside>
  );
});
