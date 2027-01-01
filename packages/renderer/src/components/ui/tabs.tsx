import { Tabs as TabsPrimitive } from 'radix-ui';
import { type ComponentProps, createContext, useContext } from 'react';
import { cn } from '@/lib/utils';

type TabsVariant = 'underline' | 'segmented';

const TabsVariantContext = createContext<TabsVariant>('underline');

export function Tabs({
  className,
  ...props
}: ComponentProps<typeof TabsPrimitive.Root>) {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      className={cn('flex flex-col gap-3', className)}
      {...props}
    />
  );
}

export function TabsList({
  className,
  variant = 'underline',
  ...props
}: ComponentProps<typeof TabsPrimitive.List> & {
  readonly variant?: TabsVariant;
}) {
  return (
    <TabsVariantContext.Provider value={variant}>
      <TabsPrimitive.List
        data-slot="tabs-list"
        data-variant={variant}
        className={cn(
          variant === 'underline'
            ? 'flex items-center gap-4 border-b border-border text-muted-foreground'
            : 'tb-seg',
          className,
        )}
        {...props}
      />
    </TabsVariantContext.Provider>
  );
}

export function TabsTrigger({
  className,
  ...props
}: ComponentProps<typeof TabsPrimitive.Trigger>) {
  const variant = useContext(TabsVariantContext);
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(
        variant === 'underline'
          ? 'inline-flex h-9 -mb-px cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap border-b-2 border-transparent px-0 text-sm font-medium text-muted-foreground transition-colors outline-none hover:text-foreground disabled:pointer-events-none disabled:opacity-45 data-[state=active]:border-primary data-[state=active]:font-semibold data-[state=active]:text-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2'
          : 'inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-sm px-3 text-xs font-medium text-muted-foreground transition-colors outline-none hover:text-foreground disabled:pointer-events-none disabled:opacity-45 data-[state=active]:bg-card data-[state=active]:font-semibold data-[state=active]:text-foreground data-[state=active]:shadow-xs focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-1',
        className,
      )}
      {...props}
    />
  );
}

export function TabsContent({
  className,
  ...props
}: ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn('flex-1 outline-none', className)}
      {...props}
    />
  );
}
