import type { ReactNode } from "react";
import { cn } from "../../lib/cn.js";

interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}

export function EmptyState({ icon, title, description, action, className }: EmptyStateProps) {
  return (
    <div className={cn("flex flex-col items-center gap-2 rounded-lg border border-dashed border-surface-4 px-6 py-10 text-center", className)}>
      {icon && <div className="text-text-faint">{icon}</div>}
      <p className="font-display text-base text-text-primary">{title}</p>
      {description && <p className="max-w-sm text-sm text-text-muted">{description}</p>}
      {action}
    </div>
  );
}
