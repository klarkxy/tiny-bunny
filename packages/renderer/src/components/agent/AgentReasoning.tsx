import { ChevronRight, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { cn } from '@/lib/utils';
import { TextShimmer } from './TextShimmer';

export interface ParsedAssistantReasoning {
  readonly reasoning: string | null;
  readonly reasoningStreaming: boolean;
  readonly content: string;
}

const THINK_OPEN_RE = /<(think|thinking)>/iu;

/**
 * Extracts optional `<think>...</think>` or `<thinking>...</thinking>` blocks
 * from assistant output (including in-progress unclosed streaming blocks).
 * Fast-paths normal replies with zero regex overhead.
 */
export function parseAssistantReasoning(
  text: string,
  streaming = false,
): ParsedAssistantReasoning {
  if (!text.includes('<')) {
    return { reasoning: null, reasoningStreaming: false, content: text };
  }
  const openMatch = THINK_OPEN_RE.exec(text);
  if (!openMatch || openMatch.index === undefined) {
    return { reasoning: null, reasoningStreaming: false, content: text };
  }

  const tagName = openMatch[1]?.toLowerCase() ?? 'think';
  const startIdx = openMatch.index;
  const bodyStart = startIdx + openMatch[0].length;
  const closeTag = `</${tagName}>`;
  const lowerRest = text.slice(bodyStart).toLowerCase();
  const closeRel = lowerRest.indexOf(closeTag);

  if (closeRel === -1) {
    const before = text.slice(0, startIdx).trim();
    const reasoning = text.slice(bodyStart).trim();
    return {
      reasoning,
      reasoningStreaming: streaming,
      content: before,
    };
  }

  const reasoning = text.slice(bodyStart, bodyStart + closeRel).trim();
  const before = text.slice(0, startIdx).trim();
  const after = text.slice(bodyStart + closeRel + closeTag.length).trim();
  const combinedContent = [before, after].filter(Boolean).join('\n\n');
  return {
    reasoning: reasoning || null,
    reasoningStreaming: false,
    content: combinedContent,
  };
}

export interface AgentReasoningProps {
  readonly content: string;
  readonly isStreaming?: boolean;
  readonly title?: string;
  readonly durationSeconds?: number;
  readonly defaultOpen?: boolean;
  readonly className?: string;
}

/**
 * Collapsible reasoning / thinking disclosure inspired by `prompt-kit/reasoning`
 * and `ai-elements/reasoning`. Uses `TextShimmer` while streaming and respects
 * manual user open/close interaction.
 */
export function AgentReasoning({
  content,
  isStreaming = false,
  title,
  durationSeconds,
  defaultOpen,
  className,
}: AgentReasoningProps) {
  const hasBody = content.trim().length > 0;
  const [open, setOpen] = useState<boolean>(
    () => defaultOpen ?? (isStreaming && hasBody),
  );
  const userToggledRef = useRef(false);

  useEffect(() => {
    if (defaultOpen !== undefined || userToggledRef.current) return;
    if (isStreaming && hasBody) {
      setOpen(true);
    } else if (!isStreaming) {
      setOpen(false);
    }
  }, [isStreaming, hasBody, defaultOpen]);

  const resolvedTitle =
    title ??
    (isStreaming
      ? '正在思考…'
      : typeof durationSeconds === 'number' && Number.isFinite(durationSeconds)
        ? `已思考 ${Math.max(1, Math.round(durationSeconds))} 秒`
        : '思考过程');

  if (!hasBody) {
    return (
      <div
        data-slot="agent-reasoning"
        data-streaming={isStreaming ? 'true' : 'false'}
        className={cn(
          'mb-2 inline-flex items-center gap-1.5 rounded-[10px] border border-border/80 bg-secondary/60 px-2.5 py-1 text-xs text-muted-foreground',
          className,
        )}
      >
        <Sparkles className="size-3.5 text-primary" aria-hidden="true" />
        {isStreaming ? (
          <TextShimmer>{resolvedTitle}</TextShimmer>
        ) : (
          <span>{resolvedTitle}</span>
        )}
      </div>
    );
  }

  return (
    <Collapsible
      open={open}
      onOpenChange={(nextOpen) => {
        userToggledRef.current = true;
        setOpen(nextOpen);
      }}
      data-slot="agent-reasoning"
      data-streaming={isStreaming ? 'true' : 'false'}
      className={cn(
        'mb-2 rounded-[12px] border border-border/80 bg-secondary/55 text-xs',
        className,
      )}
    >
      <CollapsibleTrigger
        type="button"
        className="flex h-8 min-h-8 w-full items-center justify-start gap-1.5 rounded-[12px] bg-transparent px-3 py-1.5 text-left text-xs font-medium text-muted-foreground hover:bg-secondary hover:text-foreground"
      >
        <Sparkles
          className="size-3.5 shrink-0 text-primary"
          aria-hidden="true"
        />
        {isStreaming ? (
          <TextShimmer>{resolvedTitle}</TextShimmer>
        ) : (
          <span>{resolvedTitle}</span>
        )}
        <ChevronRight
          className={cn(
            'ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform duration-150',
            open && 'rotate-90',
          )}
          aria-hidden="true"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="px-3 pb-2.5">
        <div className="border-l-2 border-primary/40 pl-2.5 text-[12.5px] leading-relaxed whitespace-pre-wrap text-muted-foreground">
          {content}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
