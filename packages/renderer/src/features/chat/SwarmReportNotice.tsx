import type { ChatMessage } from '@tiny-bunny/shared-contract';
import { Users } from 'lucide-react';
import { MarkdownReply } from '@/components/MarkdownReply';
import { Badge } from '@/components/ui/badge';

export type SwarmNoticeMessage = Extract<ChatMessage, { kind: 'notice' }>;

export interface SwarmReportNoticeProps {
  readonly message: SwarmNoticeMessage;
  readonly highlighted?: boolean;
}

/**
 * Distinct report card for Swarm completion reflow notices (`kind: 'notice', reportKind: 'swarm'`).
 * Never impersonates Bunny's regular assistant reply bubble.
 */
export function SwarmReportNotice({
  message,
  highlighted = false,
}: SwarmReportNoticeProps) {
  return (
    <article
      className="swarm-report-notice"
      data-message-id={message.id}
      data-report-kind="swarm"
      data-testid="swarm-report-notice"
      data-highlighted={highlighted ? 'true' : undefined}
      aria-label="蜂群协作汇报"
      tabIndex={-1}
    >
      <div className="swarm-report-notice-head">
        <Users size={14} aria-hidden="true" />
        <Badge variant="outline">蜂群协作汇报</Badge>
        <small className="ml-auto text-muted-foreground">
          {message.at.slice(11, 16)}
        </small>
      </div>
      <div className="swarm-report-notice-body">
        <MarkdownReply text={message.text} />
      </div>
    </article>
  );
}
