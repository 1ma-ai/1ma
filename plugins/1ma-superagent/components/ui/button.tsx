import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../../lib/utils";
import { CONTROL_HOVER_TRANSITION } from "./motion.js";

const FILLED_BUTTON_ELEVATION_CLASS =
  "shadow-[0_1px_2px_0_rgb(0_0_0/5%)] shadow-foreground/24 not-disabled:inset-shadow-[0_1px_rgb(255_255_255/16%)] [:active,[aria-pressed=true],[data-state=open]]:inset-shadow-[0_1px_rgb(0_0_0/8%)] [:disabled,:active,[aria-pressed=true],[data-state=open]]:shadow-none";

const buttonVariants = cva(
  `inline-flex cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-md in-data-composer-card:rounded-full text-sm font-medium ${CONTROL_HOVER_TRANSITION} focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_[data-icon-root]]:pointer-events-none [&_[data-icon-root]]:size-4 [&_[data-icon-root]]:shrink-0`,
  {
    variants: {
      variant: {
        default: `bg-foreground text-background hover:bg-foreground/90 ${FILLED_BUTTON_ELEVATION_CLASS}`,
        destructive:
          "bg-destructive text-destructive-foreground shadow-[0_1px_2px_0_rgb(0_0_0/5%)] shadow-destructive/24 not-disabled:inset-shadow-[0_1px_rgb(255_255_255/16%)] hover:bg-destructive/90 [:active,[aria-pressed=true],[data-state=open]]:inset-shadow-[0_1px_rgb(0_0_0/8%)] [:disabled,:active,[aria-pressed=true],[data-state=open]]:shadow-none",
        outline:
          "relative border border-input bg-transparent shadow-xs before:pointer-events-none before:absolute before:inset-0 before:rounded-[inherit] not-disabled:not-active:not-aria-pressed:not-data-[state=open]:before:shadow-[0_1px_rgb(0_0_0/4%)] hover:bg-state-hover hover:text-foreground dark:not-disabled:before:shadow-[0_-1px_rgb(255_255_255/2%)] dark:not-disabled:not-active:not-aria-pressed:not-data-[state=open]:before:shadow-[0_-1px_rgb(255_255_255/6%)] [:disabled,:active,[aria-pressed=true],[data-state=open]]:shadow-none",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        ghost:
          "hover:bg-state-hover hover:text-foreground aria-pressed:bg-state-active aria-pressed:text-foreground aria-pressed:hover:bg-state-active data-[state=open]:bg-state-active data-[state=open]:text-foreground data-[state=open]:hover:bg-state-active",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default: "h-9 px-4 py-2",
        sm: "h-8 px-3 text-xs",
        lg: "h-10 px-8",
        icon: "h-9 w-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export interface ButtonProps
  extends
    Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "title">,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";

export { Button, buttonVariants, FILLED_BUTTON_ELEVATION_CLASS };
