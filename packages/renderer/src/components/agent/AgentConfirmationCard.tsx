import type {
  Answer,
  CliPermissionDecision,
  InlineCard,
  PermissionReply,
} from '@tiny-bunny/shared-contract';
import { HelpCircle, ShieldAlert, ShieldCheck } from 'lucide-react';
import { m } from 'motion/react';
import { useId, useRef, useState } from 'react';
import {
  ScrollableRegion,
  useCollectionFocusRestore,
} from '@/AccessiblePrimitives';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  MOTION_CARD_ANIMATE,
  MOTION_CARD_EXIT,
  MOTION_CARD_INITIAL,
  MOTION_CARD_TRANSITION,
  resolveTransition,
} from '@/lib/motion';

export type AgentConfirmationResolution =
  | {
      readonly kind: 'permission';
      readonly reply: PermissionReply;
      readonly decision?: CliPermissionDecision;
    }
  | { readonly kind: 'question'; readonly answers: readonly Answer[] };

export interface AgentConfirmationCardProps {
  readonly card: InlineCard;
  readonly resolve: (
    value: string,
    payload?: AgentConfirmationResolution,
  ) => void;
  readonly allowAlwaysSupported?: boolean;
  readonly submitting?: boolean;
}

function inferPermissionRisk(
  card: InlineCard,
): 'elevated' | 'standard' | 'question' {
  if (card.kind === 'question') return 'question';
  const combined = `${card.action} ${card.target} ${card.reason ?? ''}`;
  if (
    /删除|移除|覆盖|执行|命令|终端|写入|修改|delete|remove|write|shell|bash|exec|rm/iu.test(
      combined,
    )
  ) {
    return 'elevated';
  }
  return 'standard';
}

/**
 * Upgraded permission & question confirmation card inspired by
 * `ai-elements/confirmation`, establishing a clear requester → target → action
 * → risk hierarchy while staying faithful to Tiny Bunny's warm-plum palette.
 */
export function AgentConfirmationCard({
  card,
  resolve,
  allowAlwaysSupported = false,
  submitting = false,
}: AgentConfirmationCardProps) {
  const [error, setError] = useState('');
  const [invalidQuestionId, setInvalidQuestionId] = useState<string | null>(
    null,
  );
  const formId = useId();
  const errorId = `${formId}-error`;
  const fieldsetRefs = useRef(new Map<string, HTMLFieldSetElement>());
  const { scheduleFocusRestore } = useCollectionFocusRestore(invalidQuestionId);
  const risk = inferPermissionRisk(card);

  return (
    <m.article
      data-slot="agent-confirmation-card"
      data-card-kind={card.kind}
      data-risk={risk}
      className="request flex flex-col gap-2 border-primary/35 shadow-[0_6px_22px_#33162312]"
      initial={MOTION_CARD_INITIAL}
      animate={MOTION_CARD_ANIMATE}
      exit={MOTION_CARD_EXIT}
      transition={resolveTransition(MOTION_CARD_TRANSITION)}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <small className="inline-flex items-center gap-1.5 text-xs font-medium text-primary">
          {card.kind === 'question' ? (
            <HelpCircle className="size-3.5" aria-hidden="true" />
          ) : risk === 'elevated' ? (
            <ShieldAlert className="size-3.5" aria-hidden="true" />
          ) : (
            <ShieldCheck className="size-3.5" aria-hidden="true" />
          )}
          <span>{card.requester}</span>
        </small>
        <Badge
          variant={
            risk === 'elevated'
              ? 'warning'
              : risk === 'question'
                ? 'default'
                : 'outline'
          }
          className="ml-auto"
        >
          {risk === 'elevated'
            ? '敏感操作'
            : risk === 'question'
              ? '等你回答'
              : '需要确认'}
        </Badge>
      </div>

      <div className="flex flex-col gap-1">
        <h3 className="m-0 text-base font-semibold text-foreground">
          {card.action}
        </h3>
        {card.reason && (
          <p className="m-0 text-xs leading-relaxed text-muted-foreground">
            {card.reason}
          </p>
        )}
      </div>

      {card.target && (
        <ScrollableRegion
          as="div"
          data-slot="agent-confirmation-target"
          label="操作目标详情"
          className="max-h-28 overflow-y-auto rounded-sm border border-border bg-secondary/70 px-2.5 py-1.5 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap text-foreground"
        >
          {card.target}
        </ScrollableRegion>
      )}

      {card.items && card.items.length > 0 && (
        <ScrollableRegion
          as="ul"
          data-slot="agent-confirmation-items"
          label="涉及项目列表"
          className="m-0 flex max-h-36 flex-col gap-1 overflow-y-auto rounded-sm border border-border bg-background/70 px-2.5 py-2 text-xs text-foreground"
        >
          {(() => {
            const seen = new Map<string, number>();
            return card.items.map((item) => {
              const count = (seen.get(item) ?? 0) + 1;
              seen.set(item, count);
              return (
                <li
                  key={count === 1 ? item : `${item}#${count}`}
                  className="items-start font-mono text-xs leading-relaxed break-all whitespace-pre-wrap"
                >
                  {item}
                </li>
              );
            });
          })()}
        </ScrollableRegion>
      )}

      {card.kind === 'permission' ? (
        <div className="mt-2 flex items-center justify-end gap-2">
          <Button
            variant="secondary"
            size="sm"
            disabled={submitting}
            onClick={() =>
              resolve('已拒绝本次请求', {
                kind: 'permission',
                reply: 'deny',
                decision: 'deny',
              })
            }
          >
            拒绝
          </Button>
          {allowAlwaysSupported && (
            <Button
              variant="secondary"
              size="sm"
              disabled={submitting}
              onClick={() =>
                resolve('已设为始终允许', {
                  kind: 'permission',
                  reply: 'allow-once',
                  decision: 'allowAlways',
                })
              }
            >
              始终允许
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            disabled={submitting}
            onClick={() =>
              resolve('已仅允许这次', {
                kind: 'permission',
                reply: 'allow-once',
                decision: 'allowOnce',
              })
            }
          >
            仅允许这次
          </Button>
        </div>
      ) : (
        <form
          className="flex flex-col gap-2"
          onChange={() => {
            setError('');
            setInvalidQuestionId(null);
          }}
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const missing = card.questions.find(
              (q) => q.kind === 'multiple' && q.required && !data.has(q.id),
            );
            if (missing) {
              setInvalidQuestionId(missing.id);
              setError(`「${missing.prompt}」请至少选择一项。`);
              scheduleFocusRestore(() => fieldsetRefs.current.get(missing.id));
              return;
            }
            setInvalidQuestionId(null);
            const structured: Answer[] = [];
            for (const q of card.questions) {
              if (q.kind === 'text') {
                structured.push({
                  questionId: q.id,
                  kind: 'text',
                  text: String(data.get(q.id) ?? '').trim(),
                });
              } else if (q.kind === 'single') {
                const pickedLabel = String(data.get(q.id) ?? '').trim();
                const matched = q.options.find(
                  (o) => o.label === pickedLabel || o.id === pickedLabel,
                );
                if (matched)
                  structured.push({
                    questionId: q.id,
                    kind: 'single',
                    optionId: matched.id,
                  });
              } else {
                const pickedLabels = data
                  .getAll(q.id)
                  .map(String)
                  .map((s) => s.trim())
                  .filter(Boolean);
                const optionIds = pickedLabels
                  .map(
                    (label) =>
                      q.options.find((o) => o.label === label || o.id === label)
                        ?.id,
                  )
                  .filter((x): x is string => Boolean(x));
                structured.push({
                  questionId: q.id,
                  kind: 'multiple',
                  optionIds,
                });
              }
            }
            const values = card.questions.flatMap((q) =>
              data
                .getAll(q.id)
                .map(String)
                .map((s) => s.trim())
                .filter(Boolean),
            );
            resolve(values.join('、') || '已提交', {
              kind: 'question',
              answers: structured,
            });
          }}
        >
          {card.questions.map((q) => {
            const legendId = `${formId}-q-${q.id}-legend`;
            const isInvalid = invalidQuestionId === q.id;
            return (
              <fieldset
                key={q.id}
                ref={(el) => {
                  if (el) fieldsetRefs.current.set(q.id, el);
                  else fieldsetRefs.current.delete(q.id);
                }}
                className="m-0 border-0 p-0 text-sm"
                tabIndex={isInvalid ? -1 : undefined}
                aria-invalid={isInvalid ? 'true' : undefined}
                aria-describedby={isInvalid ? errorId : undefined}
              >
                <legend
                  id={legendId}
                  className="mb-1.5 text-xs font-medium text-muted-foreground"
                >
                  {q.prompt}
                  {q.required ? '' : '（选填）'}
                </legend>
                {q.kind === 'text' ? (
                  <input
                    className="tb-input"
                    name={q.id}
                    placeholder={q.placeholder}
                    required={q.required}
                    aria-labelledby={legendId}
                  />
                ) : (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                    {q.options.map((o) => (
                      <label
                        key={o.id}
                        className="inline-flex cursor-pointer items-center gap-1.5 text-sm text-foreground"
                      >
                        <input
                          type={q.kind === 'single' ? 'radio' : 'checkbox'}
                          name={q.id}
                          value={o.label}
                          required={q.kind === 'single' && q.required}
                        />
                        <span>{o.label}</span>
                      </label>
                    ))}
                  </div>
                )}
              </fieldset>
            );
          })}
          {error && (
            <p
              id={errorId}
              role="alert"
              className="m-0 text-xs text-destructive"
            >
              {error}
            </p>
          )}
          <div className="mt-1 flex items-center justify-end gap-2">
            <Button
              variant="primary"
              size="sm"
              type="submit"
              disabled={submitting}
            >
              提交
            </Button>
          </div>
        </form>
      )}
    </m.article>
  );
}
