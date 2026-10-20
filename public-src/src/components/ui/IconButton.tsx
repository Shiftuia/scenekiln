import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "../../lib/cn.js";

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: ReactNode;
  label: string;
}

/** Icon-only button; `label` is required and becomes aria-label + title (accessibility floor). */
export function IconButton({ icon, label, className, ...props }: IconButtonProps) {
  return (
    <button
      aria-label={label}
      title={label}
      className={cn(
        "inline-flex h-9 w-9 items-center justify-center rounded-md text-text-muted",
        "hover:bg-surface-3 hover:text-accent-strong active:scale-95",
        "transition-[background-color,color,transform] duration-fast ease-standard",
        "disabled:cursor-not-allowed disabled:opacity-40",
        className,
      )}
      {...props}
    >
      {icon}
    </button>
  );
}
