import type { InputHTMLAttributes } from "react";
import { cn } from "../../lib/cn.js";

interface ToggleProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  label?: string;
}

/** Checkbox-backed switch — real form semantics, styled as a toggle track/thumb. */
export function Toggle({ label, className, id, ...props }: ToggleProps) {
  return (
    <label htmlFor={id} className={cn("inline-flex items-center gap-2 text-sm text-text-primary", className)}>
      <span className="relative inline-block h-6 w-11 shrink-0">
        <input id={id} type="checkbox" className="peer sr-only" {...props} />
        <span
          className={cn(
            "absolute inset-0 rounded-full bg-surface-4 transition-colors duration-fast ease-standard",
            "peer-checked:bg-accent peer-checked:shadow-glow-gold",
            "peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-gold-400",
            "peer-disabled:opacity-40",
          )}
        />
        <span
          className={cn(
            "absolute left-1 top-1 h-4 w-4 rounded-full bg-text-primary transition-transform duration-fast ease-standard",
            "peer-checked:translate-x-5",
          )}
        />
      </span>
      {label}
    </label>
  );
}
