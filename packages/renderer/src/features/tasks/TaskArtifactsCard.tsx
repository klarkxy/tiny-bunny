import type {
  ArtifactFileStatus,
  LibraryItem,
  MiniApp,
  Task,
} from '@tiny-bunny/shared-contract';
import { ChevronRight, FileText } from 'lucide-react';
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import type { ArtifactOpenAction } from '@/features/drawer/history-types';
import { cn } from '@/lib/utils';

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
  const [evidencesOpen, setEvidencesOpen] = useState(false);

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
                        <FileText
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <strong className="truncate text-sm text-foreground">
                          {title}
                        </strong>
                        {fileStatus === 'missing' && (
                          <Badge variant="destructive" className="ml-auto">
                            文件已失效
                          </Badge>
                        )}
                        {fileStatus === 'unavailable' && (
                          <Badge variant="warning" className="ml-auto">
                            不可访问
                          </Badge>
                        )}
                      </div>
                      {unavailable ? (
                        <span className="text-xs text-muted-foreground">
                          {libItem?.unavailableReason ||
                            '文件已移动、删除或超出授权范围。'}
                        </span>
                      ) : (
                        libItem?.summary && (
                          <span className="text-xs text-muted-foreground">
                            {libItem.summary}
                          </span>
                        )
                      )}
                      <div className="account-actions">
                        {openAction.kind === 'miniapp' && (
                          <Button
                            variant="secondary"
                            size="sm"
                            aria-label={`用 ${openAction.app.name} 打开「${title}」继续改`}
                            onClick={() =>
                              onOpenArtifact
                                ? void onOpenArtifact(ref.id, 'miniapp')
                                : enter(openAction.app)
                            }
                          >
                            <span>用 {openAction.app.name} 打开继续改</span>
                            <ChevronRight
                              className="size-3.5"
                              aria-hidden="true"
                            />
                          </Button>
                        )}
                        {openAction.kind === 'link' && onOpenArtifact && (
                          <Button
                            variant="secondary"
                            size="sm"
                            aria-label={`打开链接「${title}」`}
                            onClick={() => void onOpenArtifact(ref.id, 'link')}
                          >
                            <span>打开链接</span>
                            <ChevronRight
                              className="size-3.5"
                              aria-hidden="true"
                            />
                          </Button>
                        )}
                        {openAction.kind === 'system' && onOpenArtifact && (
                          <Button
                            variant="secondary"
                            size="sm"
                            aria-label={`打开文件「${title}」`}
                            onClick={() =>
                              void onOpenArtifact(ref.id, 'system')
                            }
                          >
                            <span>打开文件</span>
                            <ChevronRight
                              className="size-3.5"
                              aria-hidden="true"
                            />
                          </Button>
                        )}
                        {onTellBunny && (
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={`将「${title}」交给 Bunny`}
                            onClick={() =>
                              onTellBunny(
                                `请帮我基于成果「${title}」（任务：${taskTitle}）继续处理：`,
                              )
                            }
                          >
                            交给 Bunny
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                },
              )}
            </div>
          )}
          {evidenceEntries.length > 0 && (
            <Collapsible
              open={evidencesOpen}
              onOpenChange={setEvidencesOpen}
              className="mt-2"
            >
              <CollapsibleTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start px-1 text-faint"
                >
                  <ChevronRight
                    className={cn(
                      'size-3.5 transition-transform',
                      evidencesOpen && 'rotate-90',
                    )}
                    aria-hidden="true"
                  />
                  <span>验证证据（{evidenceEntries.length}）</span>
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="mt-1.5">
                <div className="provider-list">
                  {evidenceEntries.map(({ ref, libItem, fileStatus }) => (
                    <div key={ref.id} className="provider-item">
                      <div className="provider-item-head">
                        <FileText
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <strong className="truncate text-sm text-foreground">
                          {libItem?.title ?? ref.title}
                        </strong>
                        <Badge variant="secondary" className="ml-auto">
                          {fileStatus === 'missing'
                            ? '已失效'
                            : fileStatus === 'unavailable'
                              ? '不可访问'
                              : '证据'}
                        </Badge>
                      </div>
                      {libItem?.summary && (
                        <span className="text-xs text-muted-foreground">
                          {libItem.summary}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </CollapsibleContent>
            </Collapsible>
          )}
        </>
      )}
    </div>
  );
}
