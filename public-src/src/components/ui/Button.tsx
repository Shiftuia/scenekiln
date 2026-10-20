import type { ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/cn.js";

export type ButtonVariant = "primary" | "record" | "secondary" | "ghost" | "destructive";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
}

/*
 * variant="record" is visually distinct from "primary": it is deliberately
 * larger-weight (used for the transport's main record control, operated
 * under time pressure) while "primary" is the general call-to-action.
 */
const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "bg-accent text-ink-950 hover:bg-accent-strong hover:shadow-glow-gold active:scale-[0.98] disabled:bg-surface-4 disabled:text-text-faint",
  record:
    "bg-state-recording text-text-primary font-semibold hover:shadow-glow-error active:scale-[0.98] disabled:bg-surface-4 disabled:text-text-faint",
  secondary:
    "bg-surface-3 text-text-primary border border-surface-5 hover:bg-surface-4 active:scale-[0.98] disabled:opacity-50",
  ghost: "bg-transparent text-text-muted hover:bg-surface-3 hover:text-text-primary disabled:opacity-40",
  destructive:
    "bg-transparent text-state-error border border-state-error/50 hover:bg-state-error/10 hover:shadow-glow-error disabled:opacity-40",
};

export function Button({ variant = "primary", className, ...props }: ButtonProps) {
  return (
    <button
      className={cn(
        "inline-flex items-center justify-center gap-2 rounded-md px-4 py-2 text-sm font-medium",
        "transition-[background-color,box-shadow,transform] duration-fast ease-standard",
        "disabled:cursor-not-allowed disabled:shadow-none disabled:active:scale-100",
        VARIANT_CLASSES[variant],
        className,
      )}
      {...props}
    />
  );
}
