import type { CliBtwResult } from '@tiny-bunny/shared-contract';
import { MessageCircleQuestion, X } from 'lucide-react';
import { m } from 'motion/react';
import {
  MOTION_CARD_ANIMATE,
  MOTION_CARD_EXIT,
  MOTION_CARD_INITIAL,
  MOTION_CARD_TRANSITION,
  resolveTransition,
} from '../lib/motion';
import { TextShimmer } from './agent/TextShimmer';
import { MarkdownReply } from './MarkdownReply';
import { Button } from './ui/button';

const BTW_STATE_LABELS: Record<CliBtwResult['state'], string> = {
  accepted: '已收到…',
  running: '思考中…',
  finished: '已回复',
  cancelled: '已取消',
  failed: '未完成',
};

export interface BtwCardState {
  readonly id: string;
  readonly clientKey?: string;
  readonly question: string;
  readonly state: CliBtwResult['state'];
  readonly text?: string;
}

export interface BtwCardProps {
  readonly card: BtwCardState;
  readonly onDismiss: () => void;
}

export function BtwCard({ card, onDismiss }: BtwCardProps) {
  const isStreaming = card.state === 'accepted' || card.state === 'running';

  return (
    <m.aside
      className="btw-card"
      aria-label="旁问快答"
      initial={MOTION_CARD_INITIAL}
      animate={MOTION_CARD_ANIMATE}
      exit={MOTION_CARD_EXIT}
      transition={resolveTransition(MOTION_CARD_TRANSITION)}
    >
      <div className="btw-card-head">
        <MessageCircleQuestion size={14} aria-hidden="true" />
        <strong>/btw 旁问</strong>
        <span className="btw-state" data-state={card.state}>
          {BTW_STATE_LABELS[card.state]}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          className="ml-auto"
          aria-label="关闭旁问卡片"
          onClick={onDismiss}
        >
          <X className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
      <p className="btw-question">{card.question}</p>
      {card.text ? (
        <div className="btw-answer">
          <MarkdownReply text={card.text} streaming={isStreaming} />
        </div>
      ) : isStreaming ? (
        <p className="btw-question">
          <TextShimmer>正在参考当前上下文整理回复，不打断主对话…</TextShimmer>
        </p>
      ) : null}
    </m.aside>
  );
}
