import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'group relative inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg text-sm font-medium ring-offset-background transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 active:translate-y-px overflow-hidden',
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm',

        destructive:
          'bg-destructive text-destructive-foreground hover:bg-destructive/90 shadow-sm',

        outline:
          'border border-border bg-background text-foreground hover:bg-secondary hover:border-foreground/20',

        secondary:
          'bg-secondary text-secondary-foreground border border-border/60 hover:bg-secondary/80',

        ghost:
          'hover:bg-secondary hover:text-foreground',

        link:
          'text-primary underline-offset-4 hover:underline rounded-none',

        glass:
          'bg-background/85 backdrop-blur-md border border-border text-foreground hover:bg-background shadow-sm',
      },

      size: {
        default:
          'h-10 px-4 py-2',

        sm:
          'h-9 rounded-lg px-3.5 text-xs',

        lg:
          'h-11 rounded-lg px-6 text-sm font-medium',

        xl:
          'h-12 rounded-lg px-8 text-base font-medium',

        icon:
          'h-10 w-10 rounded-lg',
      },
    },

    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  }
);


export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  loading?: boolean;
}


const Button = React.forwardRef<
  HTMLButtonElement,
  ButtonProps
>(
(
  {
    className,
    variant,
    size,
    asChild = false,
    loading = false,
    children,
    disabled,
    ...props
  },
  ref
) => {

  const classes = cn(
    buttonVariants({
      variant,
      size,
    }),
    className
  );


  if (asChild) {
    return (
      <Slot
        ref={ref}
        className={classes}
        {...props}
      >
        {children}
      </Slot>
    );
  }


  return (
    <button
      ref={ref}
      disabled={disabled || loading}
      className={classes}
      {...props}
    >
      {variant === 'default' && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 -translate-x-full bg-gradient-to-r from-transparent via-white/25 to-transparent transition-transform duration-700 ease-out group-hover:translate-x-full"
        />
      )}

      {loading && (
        <Loader2 className="h-4 w-4 animate-spin" />
      )}

      <span className="relative z-[1] inline-flex items-center gap-2">
        {children}
      </span>

    </button>
  );

});


Button.displayName = "Button";


export {
  Button,
  buttonVariants
};