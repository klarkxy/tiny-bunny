import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';
import { type ComponentPropsWithoutRef, forwardRef } from 'react';
import { cn } from '@/lib/utils';

export const buttonVariants = cva(
  "inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-sm border font-medium transition-[background-color,color,border-color,opacity,filter] outline-none select-none disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 [&_svg]:shrink-0 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-2",
  {
    variants: {
      variant: {
        primary:
          'border-primary bg-primary text-primary-foreground hover:brightness-105',
        default:
          'border-primary bg-primary text-primary-foreground hover:brightness-105',
        secondary:
          'border-line-strong bg-card text-foreground hover:bg-secondary hover:text-foreground',
        outline:
          'border-line-strong bg-card text-foreground hover:bg-secondary hover:text-foreground',
        ghost:
          'border-transparent bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground',
        soft: 'border-transparent bg-accent text-accent-foreground hover:bg-primary hover:text-primary-foreground',
        destructive:
          'border-destructive/40 bg-card text-destructive hover:bg-destructive/10 hover:text-destructive',
        'destructive-solid':
          'border-destructive bg-destructive text-destructive-foreground hover:brightness-105',
        link: 'border-transparent bg-transparent px-0 text-primary underline-offset-4 hover:bg-transparent hover:text-primary hover:underline',
      },
      size: {
        default: 'h-8 min-h-8 px-3 text-sm',
        sm: 'h-7 min-h-7 px-2.5 text-xs [&_svg:not([class*="size-"])]:size-3.5',
        xs: 'h-7 min-h-[24px] min-w-[24px] px-2 text-xs [&_svg:not([class*="size-"])]:size-3.5',
        icon: 'size-8 min-h-8 p-0',
        'icon-sm': 'size-7 min-h-7 p-0 [&_svg:not([class*="size-"])]:size-3.5',
        'icon-xs':
          'size-[24px] min-h-[24px] min-w-[24px] p-0 [&_svg:not([class*="size-"])]:size-3.5',
      },
    },
    defaultVariants: {
      variant: 'secondary',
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
