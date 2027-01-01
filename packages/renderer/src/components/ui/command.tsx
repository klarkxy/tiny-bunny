import { Command as CommandPrimitive } from 'cmdk';
import { Search } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { cn } from '@/lib/utils';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from './dialog';

export function Command({
  className,
  ...props
}: ComponentProps<typeof CommandPrimitive>) {
  return (
    <CommandPrimitive
      data-slot="command"
      className={cn(
        'flex size-full flex-col overflow-hidden rounded-[14px] bg-popover text-popover-foreground',
        className,
      )}
      {...props}
    />
  );
}

export interface CommandDialogProps
  extends ComponentProps<typeof Dialog>,
    Pick<
      ComponentProps<typeof CommandPrimitive>,
      'shouldFilter' | 'filter' | 'loop' | 'value' | 'onValueChange'
    > {
  readonly title?: string;
  readonly description?: string;
  readonly className?: string;
  readonly container?: HTMLElement | null;
  readonly children?: ReactNode;
}

export function CommandDialog({
  title = '命令面板',
  description = '搜索快捷命令、视图导航或会话操作',
  children,
  className,
  container,
  shouldFilter,
  filter,
  loop = true,
  value,
  onValueChange,
  ...dialogProps
}: CommandDialogProps) {
  return (
    <Dialog {...dialogProps}>
      <DialogContent
        container={container}
        showCloseButton={false}
        className={cn(
          'w-[min(420px,calc(100%-20px))] max-h-[min(480px,calc(100%-32px))] p-0',
          className,
        )}
      >
        <DialogHeader className="sr-only">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <Command
          label={title}
          shouldFilter={shouldFilter}
          filter={filter}
          loop={loop}
          value={value}
          onValueChange={onValueChange}
          className="rounded-none [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
        >
          {children}
        </Command>
      </DialogContent>
    </Dialog>
  );
}

export function CommandInput({
  className,
  ...props
}: ComponentProps<typeof CommandPrimitive.Input>) {
  return (
    <div
      data-slot="command-input-wrapper"
      className="flex h-10 items-center gap-2 border-b border-border px-3"
    >
      <Search
        className="size-4 shrink-0 text-muted-foreground"
        aria-hidden="true"
      />
      <CommandPrimitive.Input
        data-slot="command-input"
        className={cn(
          'flex h-9 w-full rounded-none border-0 bg-transparent px-0 py-2 text-[13px] text-foreground shadow-none outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50',
          className,
        )}
        {...props}
      />
    </div>
  );
}

export function CommandList({
  className,
  ...props
}: ComponentProps<typeof CommandPrimitive.List>) {
  return (
    <CommandPrimitive.List
      data-slot="command-list"
      className={cn(
        'max-h-[340px] scroll-py-1 overflow-x-hidden overflow-y-auto p-1.5',
        className,
      )}
      {...props}
    />
  );
}

export function CommandEmpty({
  className,
  ...props
}: ComponentProps<typeof CommandPrimitive.Empty>) {
  return (
    <CommandPrimitive.Empty
      data-slot="command-empty"
      className={cn(
        'py-7 text-center text-xs text-muted-foreground',
        className,
      )}
      {...props}
    />
  );
}

export function CommandGroup({
  className,
  ...props
}: ComponentProps<typeof CommandPrimitive.Group>) {
  return (
    <CommandPrimitive.Group
      data-slot="command-group"
      className={cn('overflow-hidden py-1 text-foreground', className)}
      {...props}
    />
  );
}

export function CommandSeparator({
  className,
  ...props
}: ComponentProps<typeof CommandPrimitive.Separator>) {
  return (
    <CommandPrimitive.Separator
      data-slot="command-separator"
      className={cn('-mx-1.5 my-1 h-px bg-border', className)}
      {...props}
    />
  );
}

export interface CommandItemProps
  extends ComponentProps<typeof CommandPrimitive.Item> {
  readonly current?: boolean;
  readonly currentLabel?: string;
}

export function CommandItem({
  className,
  current = false,
  currentLabel = '当前已选',
  children,
  'aria-current': ariaCurrent,
  ...props
}: CommandItemProps) {
  return (
    <CommandPrimitive.Item
      data-slot="command-item"
      aria-current={ariaCurrent ?? (current ? 'true' : undefined)}
      className={cn(
        "relative flex cursor-pointer select-none items-center gap-2 rounded-[9px] px-2.5 py-2 text-[13px] text-foreground outline-none transition-colors data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-45 data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
        className,
      )}
      {...props}
    >
      {children}
      {current && currentLabel ? (
        <span className="sr-only">{currentLabel}</span>
      ) : null}
    </CommandPrimitive.Item>
  );
}

export function CommandShortcut({
  className,
  ...props
}: ComponentProps<'span'>) {
  return (
    <span
      data-slot="command-shortcut"
      className={cn(
        'ml-auto rounded-[6px] border border-border bg-secondary px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground',
        className,
      )}
      {...props}
    />
  );
}
