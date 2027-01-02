import { ChevronRight } from 'lucide-react';
import { Fragment, type ReactNode, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { COPY_GLOSSARY } from '@/lib/copy';
import { cn } from '@/lib/utils';

export interface TechnicalDetailItem {
  readonly label: string;
  readonly value: string;
}

export interface TechnicalDetailsProps {
  readonly items: readonly TechnicalDetailItem[];
  readonly label?: string;
  readonly testId?: string;
  readonly className?: string;
  readonly defaultOpen?: boolean;
  readonly children?: ReactNode;
}

/**
 * Prototype-aligned `.tb-more` / `.tb-kv` disclosure built on shadcn
 * `Collapsible` so technical identifiers (`swarmId`, `memberId`, `profileId`,
 * `blockedBy`, `backendKind`, `taskId`) stay tucked away by default.
 */
export function TechnicalDetails({
  items,
  label = COPY_GLOSSARY.detailsDisclosureLabel,
  testId,
  className,
  defaultOpen = false,
  children,
}: TechnicalDetailsProps) {
  const [open, setOpen] = useState(defaultOpen);

  if (items.length === 0 && !children) return null;

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className={cn('tb-more', className)}
      data-testid={testId}
    >
      <CollapsibleTrigger asChild>
        <Button
          variant="ghost"
          size="xs"
          className="tb-more-trigger h-6 min-h-6 px-1 text-xs font-normal text-faint hover:text-muted-foreground"
          data-testid={testId ? `${testId}-trigger` : undefined}
        >
          <span>{label}</span>
          <ChevronRight
            className={cn(
              'size-3.5 shrink-0 transition-transform',
              open && 'rotate-90',
            )}
            aria-hidden="true"
          />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="tb-more-body">
        {items.length > 0 && (
          <dl className="tb-kv">
            {items.map((item) => (
              <Fragment key={`${item.label}:${item.value}`}>
                <dt>{item.label}</dt>
                <dd>
                  <code>{item.value}</code>
                </dd>
              </Fragment>
            ))}
          </dl>
        )}
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}
