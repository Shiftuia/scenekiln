import type { TextareaHTMLAttributes } from "react";
import { cn } from "../../lib/cn.js";

export function Textarea({ className, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={cn(
        "w-full rounded-md border border-surface-5 bg-surface-1 px-3 py-2 text-sm text-text-primary",
        "placeholder:text-text-faint",
        "focus-visible:border-accent",
        "transition-[border-color] duration-fast ease-standard",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}
