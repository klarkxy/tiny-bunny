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

const THINK_OPEN_RE = /^\s*<(think|thinking)>/iu;

/**
 * Extracts optional leading `<think>...</think>` or `<thinking>...</thinking>`
 * blocks from assistant output (including in-progress unclosed streaming
 * blocks). Anchored strictly to the start of the message so mentions of
 * `<think>` inside inline backticks, prose, or fenced code blocks are never
 * split out of normal Markdown replies.
 *
 * Closing tags allow whitespace before `>` (`</think >`) to match Core's
 * parser, completed messages with an unclosed tag fall back to visible body
 * text, and only blank separator lines after the closing tag are removed so
 * leading Markdown code indentation is preserved.
 */
export function parseAssistantReasoning(
  text: string,
  streaming = false,
): ParsedAssistantReasoning {
  if (!text.trimStart().startsWith('<')) {
    return { reasoning: null, reasoningStreaming: false, content: text };
  }
  const openMatch = THINK_OPEN_RE.exec(text);
  if (!openMatch) {
    return { reasoning: null, reasoningStreaming: false, content: text };
  }

  const tagName = openMatch[1]?.toLowerCase() ?? 'think';
  const bodyStart = openMatch[0].length;
  const rest = text.slice(bodyStart);
  const closeRe = new RegExp(`</${tagName}[ \\t\\r\\n]*>`, 'iu');
  const closeMatch = closeRe.exec(rest);

  if (!closeMatch || closeMatch.index === undefined) {
    if (!streaming) {
      // Completed reply with malformed/unclosed tag: keep content visible instead of folding it away.
      return { reasoning: null, reasoningStreaming: false, content: text };
    }
    const reasoning = rest.trim();
    return {
      reasoning,
      reasoningStreaming: true,
      content: '',
    };
  }

  const reasoning = rest.slice(0, closeMatch.index).trim();
  const afterRaw = rest.slice(closeMatch.index + closeMatch[0].length);
  const content = afterRaw.replace(/^(?:[ \t]*\r?\n)+/u, '').trimEnd();
  return {
    reasoning: reasoning || null,
    reasoningStreaming: false,
    content,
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
