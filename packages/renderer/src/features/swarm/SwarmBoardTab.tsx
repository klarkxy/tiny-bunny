import type {
  SwarmMemberRecord,
  SwarmMessage,
  SwarmRecord,
} from '@tiny-bunny/shared-contract';
import { RefreshCw, Send } from 'lucide-react';
import { useRef } from 'react';
import { MarkdownReply } from '@/components/MarkdownReply';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { formatShortTime, MESSAGE_KIND_LABELS } from './swarm-helpers';

export interface SwarmBoardTabProps {
  readonly activeSwarm: SwarmRecord | null;
  readonly members: readonly SwarmMemberRecord[];
  readonly messages: readonly SwarmMessage[];
  readonly lastSeq: number;
  readonly draft: string;
  readonly onDraftChange: (value: string) => void;
  readonly postingMessage: boolean;
  readonly canRefresh: boolean;
  readonly canPost: boolean;
  readonly onRefresh: () => void;
  readonly onInsertMention: (name: string) => void;
  readonly onPost: () => void;
}

export function SwarmBoardTab({
  activeSwarm,
  members,
  messages,
  lastSeq,
  draft,
  onDraftChange,
  postingMessage,
  canRefresh,
  canPost,
  onRefresh,
  onInsertMention,
  onPost,
}: SwarmBoardTabProps) {
  const composerRef = useRef<HTMLTextAreaElement | null>(null);

  const handleInsertMention = (name: string) => {
    onInsertMention(name);
    composerRef.current?.focus();
  };

  if (!activeSwarm) {
    return (
      <p className="text-xs text-muted-foreground">
        请先选择或发起一个蜂群以查看留言板。
      </p>
    );
  }

  return (
    <>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-muted-foreground">
          单调递增消息流（最新 #{lastSeq}）
        </span>
        {canRefresh && (
          <Button size="xs" variant="ghost" onClick={onRefresh}>
            <RefreshCw className="size-3" aria-hidden="true" />
            <span>拉取增量</span>
          </Button>
        )}
      </div>

      <ScrollArea className="max-h-[340px] rounded-[11px] border border-border bg-background p-2.5">
        <div data-slot="swarm-board-timeline" className="flex flex-col gap-2.5">
          {messages.length === 0 ? (
            <p className="text-xs text-muted-foreground">留言板暂无消息。</p>
          ) : (
            messages.map((msg) => (
              <article
                key={msg.id}
                data-message-seq={msg.seq}
                className="flex flex-col gap-1 rounded-[9px] border border-border bg-card p-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="font-mono">
                    #{msg.seq}
                  </Badge>
                  <strong className="text-foreground">
                    {msg.authorType === 'user'
                      ? '你 (user)'
                      : msg.authorType === 'system'
                        ? '系统'
                        : `@${msg.author}`}
                  </strong>
                  <Badge variant="secondary">
                    {MESSAGE_KIND_LABELS[msg.kind]}
                  </Badge>
                  {msg.mentions.map((target) => (
                    <Badge key={`${msg.id}:${target}`} variant="default">
                      @{target}
                    </Badge>
                  ))}
                  <span className="ml-auto text-[11px] text-muted-foreground">
                    {formatShortTime(msg.createdAt)}
                  </span>
                </div>
                <MarkdownReply text={msg.body} className="text-[13px]" />
              </article>
            ))
          )}
        </div>
      </ScrollArea>

      {canPost && (
        <div
          data-slot="swarm-board-composer"
          className="flex flex-col gap-1.5 rounded-[11px] border border-border bg-background p-2.5"
        >
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-[11px] text-muted-foreground">
              快捷提及：
            </span>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => handleInsertMention('coordinator')}
            >
              @coordinator
            </Button>
            {members
              .filter((mem) => mem.name !== 'coordinator')
              .map((mem) => (
                <Button
                  key={mem.id}
                  size="xs"
                  variant="ghost"
                  onClick={() => handleInsertMention(mem.name)}
                >
                  @{mem.name}
                </Button>
              ))}
          </div>
          <textarea
            ref={composerRef}
            rows={2}
            aria-label="发送蜂群指导消息"
            placeholder="输入给 @coordinator 或指定成员的指导…"
            className="rounded-[8px] border border-border bg-card p-2 text-xs text-foreground"
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                (e.ctrlKey || e.metaKey) &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                onPost();
              }
            }}
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">
              发言身份由 Core 严格绑定为用户
            </span>
            <Button
              size="xs"
              variant="default"
              disabled={postingMessage || !draft.trim()}
              onClick={onPost}
            >
              <Send className="size-3" aria-hidden="true" />
              <span>{postingMessage ? '发送中…' : '发送到留言板'}</span>
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
