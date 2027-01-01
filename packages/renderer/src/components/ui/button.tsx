import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';
import { type ComponentPropsWithoutRef, forwardRef } from 'react';
import { cn } from '@/lib/utils';

export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] text-[13px] font-medium transition-[background-color,color,border-color,opacity,box-shadow] outline-none select-none disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-3.5 [&_svg]:shrink-0 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-2",
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground shadow-xs hover:bg-primary/90 hover:text-primary-foreground',
        secondary:
          'border border-border bg-secondary text-secondary-foreground hover:bg-accent hover:text-accent-foreground',
        outline:
          'border border-border bg-card text-foreground hover:bg-secondary hover:text-foreground',
        ghost:
          'bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground',
        soft: 'bg-accent text-accent-foreground hover:bg-primary hover:text-primary-foreground',
        destructive:
          'bg-destructive text-destructive-foreground hover:bg-destructive/90 hover:text-destructive-foreground',
        link: 'bg-transparent px-0 text-primary underline-offset-4 hover:bg-transparent hover:text-primary hover:underline',
      },
      size: {
        default: 'h-8 min-h-8 px-3 py-1.5',
        sm: 'h-7 min-h-7 rounded-[8px] px-2.5 text-xs',
        xs: 'h-[24px] min-h-[24px] min-w-[24px] rounded-[7px] px-2 text-xs',
        icon: 'size-8 min-h-8 p-0',
        'icon-sm': 'size-7 min-h-7 rounded-[8px] p-0',
        'icon-xs': 'size-[24px] min-h-[24px] min-w-[24px] rounded-[6px] p-0',
      },
    },
    defaultVariants: {
      variant: 'outline',
      size: 'default',
    },
  },
);

export type ButtonProps = ComponentPropsWithoutRef<'button'> &
  VariantProps<typeof buttonVariants> & {
    readonly asChild?: boolean;
  };

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  function Button(
    { className, variant, size, asChild = false, type = 'button', ...props },
    ref,
  ) {
    const Comp = asChild ? Slot.Root : 'button';
    return (
      <Comp
        ref={ref}
        data-slot="button"
        type={asChild ? undefined : type}
        className={cn(buttonVariants({ variant, size }), className)}
        {...props}
      />
    );
  },
);
