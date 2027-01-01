import type { QueuedMessage } from '@tiny-bunny/shared-contract';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  ListOrdered,
  Pencil,
  Trash2,
} from 'lucide-react';
import { m } from 'motion/react';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { useCollectionFocusRestore } from '@/AccessiblePrimitives';
import { AnimatedNumber } from '@/components/AnimatedNumber';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import {
  MOTION_EASE_OUT,
  MOTION_PANEL_ANIMATE,
  MOTION_PANEL_EXIT,
  MOTION_PANEL_INITIAL,
  MotionPresence,
  resolveTransition,
} from '@/lib/motion';

export interface AgentQueueBarProps {
  readonly queue: readonly QueuedMessage[];
  readonly busy?: boolean;
  readonly deliveryMode?: 'steer' | 'enqueue';
  readonly onEditQueued?: (
    messageId: string,
    text: string,
  ) => Promise<boolean> | boolean;
  readonly onReorderQueued?: (
    messageIds: readonly string[],
  ) => Promise<void> | void;
  readonly onDeleteQueued?: (messageId: string) => Promise<void> | void;
  readonly fallbackFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * Upgraded queued/steer message strip inspired by `ai-elements/queue`, backed
 * by Radix `Collapsible`, `AnimatedNumber` count transitions, and Motion
 * `AnimatePresence` enter/exit animations.
 */
export function AgentQueueBar({
  queue,
  busy = false,
  deliveryMode = 'enqueue',
  onEditQueued,
  onReorderQueued,
  onDeleteQueued,
  fallbackFocusRef,
}: AgentQueueBarProps) {
  const [queueOpen, setQueueOpen] = useState(false);
  const [editingQueueId, setEditingQueueId] = useState<string>();
  const [editingQueueText, setEditingQueueText] = useState('');
  const [busyQueueId, setBusyQueueId] = useState<string>();
  const queueEditInputRef = useRef<HTMLTextAreaElement>(null);
  const queueToggleRef = useRef<HTMLButtonElement>(null);
  const editButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const deleteButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const itemActionsRefs = useRef(new Map<string, HTMLSpanElement>());
  const editingQueueIdRef = useRef<string | undefined>(editingQueueId);
  editingQueueIdRef.current = editingQueueId;
  const queueRef = useRef(queue);
  queueRef.current = queue;
  const busyQueueIdRef = useRef<string | undefined>(busyQueueId);
  busyQueueIdRef.current = busyQueueId;

  const queueSyncKey = `${queue.map((entry) => entry.id).join(',')}|${editingQueueId ?? ''}|${queueOpen ? '1' : '0'}|${busyQueueId ?? ''}`;
  const { scheduleFocusRestore } = useCollectionFocusRestore(queueSyncKey);

  const anyQueueBusy = Boolean(busyQueueId);

  function resolveItemActionButton(
    messageId: string | undefined,
    prefer: 'edit' | 'delete',
  ): HTMLButtonElement | null {
    if (!messageId) return null;
    if (!queueRef.current.some((entry) => entry.id === messageId)) return null;
    const preferred =
      prefer === 'edit'
        ? editButtonRefs.current.get(messageId)
        : deleteButtonRefs.current.get(messageId);
    if (preferred && !preferred.disabled) return preferred;
    const secondary =
      prefer === 'edit'
        ? deleteButtonRefs.current.get(messageId)
        : editButtonRefs.current.get(messageId);
    if (secondary && !secondary.disabled) return secondary;
    const container = itemActionsRefs.current.get(messageId);
    if (!container) return null;
    const buttons = container.querySelectorAll('button');
    for (const btn of Array.from(buttons)) {
      if (btn.tagName === 'BUTTON' && !(btn as HTMLButtonElement).disabled) {
        return btn as HTMLButtonElement;
      }
    }
    return null;
  }

  function resolveQueueFallbackTargets(): readonly (
    | HTMLElement
    | null
    | undefined
  )[] {
    return [
      queueRef.current.length > 0 ? queueToggleRef.current : null,
      fallbackFocusRef?.current,
    ];
  }

  function cancelQueueEdit(messageId: string) {
    setEditingQueueId(undefined);
    setEditingQueueText('');
    scheduleFocusRestore(() => {
      if (busyQueueIdRef.current) return null;
      return [
        resolveItemActionButton(messageId, 'edit'),
        ...resolveQueueFallbackTargets(),
      ];
    });
  }

  useEffect(() => {
    if (editingQueueId) {
      queueEditInputRef.current?.focus();
    }
  }, [editingQueueId]);

  useEffect(() => {
    if (queue.length === 0) {
      setQueueOpen(false);
      if (!busyQueueId) {
        setEditingQueueId(undefined);
        setEditingQueueText('');
      }
    }
  }, [queue.length, busyQueueId]);

  async function moveQueueItem(index: number, delta: -1 | 1) {
    if (!onReorderQueued || anyQueueBusy) return;
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= queue.length) return;
    const item = queue[index];
    if (!item) return;
    const ids = queue.map((entry) => entry.id);
    const [moved] = ids.splice(index, 1);
    if (!moved) return;
    ids.splice(nextIndex, 0, moved);
    setBusyQueueId(item.id);
    try {
      await onReorderQueued(ids);
    } finally {
      setBusyQueueId(undefined);
    }
  }

  async function saveQueueEdit(messageId: string) {
    if (!onEditQueued || anyQueueBusy) return;
    const trimmed = editingQueueText.trim();
    if (!trimmed) return;
    setBusyQueueId(messageId);
    try {
      const saved = await onEditQueued(messageId, trimmed);
      if (saved && editingQueueIdRef.current === messageId) {
        setEditingQueueId(undefined);
        setEditingQueueText('');
        scheduleFocusRestore(() => {
          if (busyQueueIdRef.current) return null;
          return [
            resolveItemActionButton(messageId, 'edit'),
            ...resolveQueueFallbackTargets(),
          ];
        });
      }
    } finally {
      setBusyQueueId(undefined);
    }
  }

  async function removeQueueItem(messageId: string) {
    if (!onDeleteQueued || anyQueueBusy) return;
    const deletedIndex = queue.findIndex((entry) => entry.id === messageId);
    const nextItemId =
      deletedIndex >= 0 ? queue[deletedIndex + 1]?.id : undefined;
    const prevItemId =
      deletedIndex > 0 ? queue[deletedIndex - 1]?.id : undefined;
    setBusyQueueId(messageId);
    try {
      await onDeleteQueued(messageId);
      if (editingQueueIdRef.current === messageId) {
        setEditingQueueId(undefined);
        setEditingQueueText('');
      }
      scheduleFocusRestore(() => {
        if (busyQueueIdRef.current) return null;
        return [
          resolveItemActionButton(nextItemId, 'delete'),
          resolveItemActionButton(prevItemId, 'delete'),
          ...resolveQueueFallbackTargets(),
        ];
      });
    } finally {
      setBusyQueueId(undefined);
    }
  }

  const headQueued = queue[0];

  return (
    <MotionPresence initial={false}>
      {queue.length > 0 && (
        <m.div
          key="queue-strip"
          data-slot="agent-queue-bar"
          className="queue-strip"
          initial={MOTION_PANEL_INITIAL}
          animate={MOTION_PANEL_ANIMATE}
          exit={MOTION_PANEL_EXIT}
          transition={resolveTransition(MOTION_EASE_OUT)}
        >
          <Collapsible open={queueOpen} onOpenChange={setQueueOpen}>
            <CollapsibleTrigger asChild>
              <Button
                ref={queueToggleRef}
                variant="ghost"
                size="sm"
                className="queue-strip-toggle h-8 w-full justify-start rounded-none border-0 px-3 text-xs text-foreground"
                aria-expanded={queueOpen}
              >
                <ListOrdered className="size-3.5" aria-hidden="true" />
                <strong>
                  排队中（
                  <AnimatedNumber value={queue.length} />）
                </strong>
                {busy && (
                  <Badge variant="default" className="px-1.5 py-0 text-xs">
                    {deliveryMode === 'steer' ? '插话模式' : '按序发送'}
                  </Badge>
                )}
                {!queueOpen && headQueued && (
                  <span className="min-w-0 flex-1 truncate text-left font-normal text-muted-foreground">
                    {headQueued.text ||
                      (headQueued.attachments.length > 0
                        ? `${headQueued.attachments.length} 个附件`
                        : `${headQueued.folders.length} 个文件夹`)}
                  </span>
                )}
                <span className="ml-auto flex items-center text-muted-foreground">
                  {queueOpen ? (
                    <ChevronDown className="size-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronUp className="size-3.5" aria-hidden="true" />
                  )}
                </span>
              </Button>
            </CollapsibleTrigger>

            <CollapsibleContent forceMount>
              <MotionPresence initial={false}>
                {queueOpen && (
                  <m.ul
                    key="queue-list"
                    className="queue-list"
                    initial={MOTION_PANEL_INITIAL}
                    animate={MOTION_PANEL_ANIMATE}
                    exit={MOTION_PANEL_EXIT}
                    transition={resolveTransition(MOTION_EASE_OUT)}
                  >
                    <MotionPresence initial={false}>
                      {queue.map((item, idx) => {
                        const isEditing = editingQueueId === item.id;
                        const metaParts: string[] = [];
                        if (item.attachments.length > 0)
                          metaParts.push(`${item.attachments.length} 附件`);
                        if (item.folders.length > 0)
                          metaParts.push(`${item.folders.length} 文件夹`);
                        return (
                          <m.li
                            key={item.id}
                            className="queue-item"
                            initial={MOTION_PANEL_INITIAL}
                            animate={MOTION_PANEL_ANIMATE}
                            exit={MOTION_PANEL_EXIT}
                            transition={resolveTransition(MOTION_EASE_OUT)}
                          >
                            <span className="queue-index">{idx + 1}</span>
                            {isEditing ? (
                              <div className="queue-edit-row">
                                <textarea
                                  ref={queueEditInputRef}
                                  rows={2}
                                  className="tb-textarea flex-1 resize-none text-xs leading-snug"
                                  aria-label="编辑排队消息"
                                  value={editingQueueText}
                                  disabled={anyQueueBusy}
                                  onChange={(e) =>
                                    setEditingQueueText(e.target.value)
                                  }
                                  onKeyDown={(e) => {
                                    if (
                                      e.key === 'Enter' &&
                                      !e.shiftKey &&
                                      !e.nativeEvent.isComposing
                                    ) {
                                      e.preventDefault();
                                      void saveQueueEdit(item.id);
                                    } else if (
                                      e.key === 'Escape' &&
                                      !anyQueueBusy
                                    ) {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      cancelQueueEdit(item.id);
                                    }
                                  }}
                                />
                                <Button
                                  variant="default"
                                  size="xs"
                                  disabled={
                                    anyQueueBusy || !editingQueueText.trim()
                                  }
                                  onClick={() => void saveQueueEdit(item.id)}
                                >
                                  保存
                                </Button>
                                <Button
                                  variant="outline"
                                  size="xs"
                                  disabled={anyQueueBusy}
                                  onClick={() => cancelQueueEdit(item.id)}
                                >
                                  取消
                                </Button>
                              </div>
                            ) : (
                              <>
                                <span
                                  className="queue-text truncate"
                                  title={item.text}
                                >
                                  {item.text || '（仅附件或文件夹）'}
                                  {metaParts.length > 0 && (
                                    <small className="queue-meta">
                                      {' '}
                                      · {metaParts.join(' / ')}
                                    </small>
                                  )}
                                </span>
                                <span
                                  className="queue-actions"
                                  ref={(el) => {
                                    if (el)
                                      itemActionsRefs.current.set(item.id, el);
                                    else
                                      itemActionsRefs.current.delete(item.id);
                                  }}
                                >
                                  {onReorderQueued && (
                                    <>
                                      <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        title="上移"
                                        aria-label="上移排队消息"
                                        disabled={anyQueueBusy || idx === 0}
                                        onClick={() =>
                                          void moveQueueItem(idx, -1)
                                        }
                                      >
                                        <ArrowUp
                                          className="size-3.5"
                                          aria-hidden="true"
                                        />
                                      </Button>
                                      <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        title="下移"
                                        aria-label="下移排队消息"
                                        disabled={
                                          anyQueueBusy ||
                                          idx === queue.length - 1
                                        }
                                        onClick={() =>
                                          void moveQueueItem(idx, 1)
                                        }
                                      >
                                        <ArrowDown
                                          className="size-3.5"
                                          aria-hidden="true"
                                        />
                                      </Button>
                                    </>
                                  )}
                                  {onEditQueued && (
                                    <Button
                                      ref={(el) => {
                                        if (el)
                                          editButtonRefs.current.set(
                                            item.id,
                                            el,
                                          );
                                        else
                                          editButtonRefs.current.delete(
                                            item.id,
                                          );
                                      }}
                                      variant="ghost"
                                      size="icon-xs"
                                      title="编辑"
                                      aria-label="编辑排队消息"
                                      disabled={anyQueueBusy}
                                      onClick={() => {
                                        setEditingQueueId(item.id);
                                        setEditingQueueText(item.text);
                                      }}
                                    >
                                      <Pencil
                                        className="size-3.5"
                                        aria-hidden="true"
                                      />
                                    </Button>
                                  )}
                                  {onDeleteQueued && (
                                    <Button
                                      ref={(el) => {
                                        if (el)
                                          deleteButtonRefs.current.set(
                                            item.id,
                                            el,
                                          );
                                        else
                                          deleteButtonRefs.current.delete(
                                            item.id,
                                          );
                                      }}
                                      variant="ghost"
                                      size="icon-xs"
                                      className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                                      title="删除"
                                      aria-label="删除排队消息"
                                      disabled={anyQueueBusy}
                                      onClick={() =>
                                        void removeQueueItem(item.id)
                                      }
                                    >
                                      <Trash2
                                        className="size-3.5"
                                        aria-hidden="true"
                                      />
                                    </Button>
                                  )}
                                </span>
                              </>
                            )}
                          </m.li>
                        );
                      })}
                    </MotionPresence>
                  </m.ul>
                )}
              </MotionPresence>
            </CollapsibleContent>
          </Collapsible>
        </m.div>
      )}
    </MotionPresence>
  );
}
