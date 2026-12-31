import type {
  ArtifactFileStatus,
  LibraryItem,
  MiniApp,
  Task,
} from '@tiny-bunny/shared-contract';
import { ChevronRight, FileText } from 'lucide-react';
import type { ArtifactOpenAction } from '@/features/drawer/history-types';

export interface ResolvedTaskArtifactEntry {
  readonly ref: Task['artifacts'][number];
  readonly libItem?: LibraryItem;
  readonly fileStatus: ArtifactFileStatus;
  readonly openAction: ArtifactOpenAction;
}

export interface TaskArtifactsCardProps {
  readonly taskTitle: string;
  readonly deliverableEntries: readonly ResolvedTaskArtifactEntry[];
  readonly evidenceEntries: readonly ResolvedTaskArtifactEntry[];
  readonly enter: (app?: MiniApp) => void;
  readonly onOpenArtifact?: (
    artifactId: string,
    mode?: 'miniapp' | 'system' | 'link',
  ) => Promise<void> | void;
  readonly onTellBunny?: (text: string) => void;
}

export function TaskArtifactsCard({
  taskTitle,
  deliverableEntries,
  evidenceEntries,
  enter,
  onOpenArtifact,
  onTellBunny,
}: TaskArtifactsCardProps) {
  return (
    <div className="account-card">
      <div className="account-card-head">
        <h3>成果与后续施工</h3>
      </div>
      {deliverableEntries.length === 0 && evidenceEntries.length === 0 ? (
        <p className="account-hint">该任务暂未产出归档成果。</p>
      ) : (
        <>
          {deliverableEntries.length === 0 ? (
            <p className="account-hint">
              暂无对外交付物，下方可展开查看验证证据。
            </p>
          ) : (
            <div className="provider-list">
              {deliverableEntries.map(
                ({ ref, libItem, fileStatus, openAction }) => {
                  const title = libItem?.title ?? ref.title;
                  const unavailable = openAction.kind === 'unavailable';
                  return (
                    <div key={ref.id} className="provider-item">
                      <div className="provider-item-head">
                        <FileText size={14} />
                        <strong className="truncate">{title}</strong>
                        {fileStatus === 'missing' && (
                          <span className="provider-badge ml-auto">
                            文件已失效
                          </span>
                        )}
                        {fileStatus === 'unavailable' && (
                          <span className="provider-badge ml-auto">
                            不可访问
                          </span>
                        )}
                      </div>
                      {unavailable ? (
                        <small>
                          {libItem?.unavailableReason ||
                            '文件已移动、删除或超出授权范围。'}
                        </small>
                      ) : (
                        libItem?.summary && <small>{libItem.summary}</small>
                      )}
                      <div className="account-actions">
                        {openAction.kind === 'miniapp' && (
                          <button
                            type="button"
                            className="mini-btn primary-soft"
                            aria-label={`用 ${openAction.app.name} 打开「${title}」继续改`}
                            onClick={() =>
                              onOpenArtifact
                                ? void onOpenArtifact(ref.id, 'miniapp')
                                : enter(openAction.app)
                            }
                          >
                            用 {openAction.app.name} 打开继续改{' '}
                            <ChevronRight size={13} />
                          </button>
                        )}
                        {openAction.kind === 'link' && onOpenArtifact && (
                          <button
                            type="button"
                            className="mini-btn primary-soft"
                            aria-label={`打开链接「${title}」`}
                            onClick={() => void onOpenArtifact(ref.id, 'link')}
                          >
                            打开链接 <ChevronRight size={13} />
                          </button>
                        )}
                        {openAction.kind === 'system' && onOpenArtifact && (
                          <button
                            type="button"
                            className="mini-btn primary-soft"
                            aria-label={`打开文件「${title}」`}
                            onClick={() =>
                              void onOpenArtifact(ref.id, 'system')
                            }
                          >
                            打开文件 <ChevronRight size={13} />
                          </button>
                        )}
                        {onTellBunny && (
                          <button
                            type="button"
                            className="mini-btn"
                            aria-label={`将「${title}」交给 Bunny`}
                            onClick={() =>
                              onTellBunny(
                                `请帮我基于成果「${title}」（任务：${taskTitle}）继续处理：`,
                              )
                            }
                          >
                            交给 Bunny
                          </button>
                        )}
                      </div>
                    </div>
                  );
                },
              )}
            </div>
          )}
          {evidenceEntries.length > 0 && (
            <details style={{ marginTop: 8 }}>
              <summary className="account-hint" style={{ cursor: 'pointer' }}>
                验证证据（{evidenceEntries.length}）
              </summary>
              <div className="provider-list" style={{ marginTop: 6 }}>
                {evidenceEntries.map(({ ref, libItem, fileStatus }) => (
                  <div key={ref.id} className="provider-item">
                    <div className="provider-item-head">
                      <FileText size={14} />
                      <strong className="truncate">
                        {libItem?.title ?? ref.title}
                      </strong>
                      <span className="provider-badge ml-auto">
                        {fileStatus === 'missing'
                          ? '已失效'
                          : fileStatus === 'unavailable'
                            ? '不可访问'
                            : '证据'}
                      </span>
                    </div>
                    {libItem?.summary && <small>{libItem.summary}</small>}
                  </div>
                ))}
              </div>
            </details>
          )}
        </>
      )}
    </div>
  );
}
