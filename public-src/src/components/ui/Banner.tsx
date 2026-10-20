import type { HTMLAttributes, ReactNode } from "react";
import { AlertTriangle, Info } from "lucide-react";
import { cn } from "../../lib/cn.js";

export type BannerTone = "info" | "warning" | "error" | "loud";

interface BannerProps extends HTMLAttributes<HTMLDivElement> {
  tone?: BannerTone;
  icon?: ReactNode;
}

const TONE_CLASSES: Record<BannerTone, string> = {
  info: "bg-surface-3 border-surface-5 text-text-muted",
  warning: "bg-state-paused/10 border-state-paused/50 text-state-paused",
  error: "bg-state-error/10 border-state-error/50 text-state-error",
  /* "loud" is task 4's non-dismissible test-mode banner: unmissable, distinct from any real state colour. */
  loud: "bg-ember text-text-primary border-ember-strong shadow-glow-ember font-semibold",
};

const DEFAULT_ICON: Record<BannerTone, ReactNode> = {
  info: <Info className="h-4 w-4 shrink-0" />,
  warning: <AlertTriangle className="h-4 w-4 shrink-0" />,
  error: <AlertTriangle className="h-4 w-4 shrink-0" />,
  loud: <AlertTriangle className="h-4 w-4 shrink-0" />,
};

export function Banner({ tone = "info", icon, className, children, ...props }: BannerProps) {
  return (
    <div
      role={tone === "error" || tone === "loud" ? "alert" : "status"}
      className={cn(
        "flex items-center gap-2 rounded-md border px-4 py-2 text-sm",
        TONE_CLASSES[tone],
        className,
      )}
      {...props}
    >
      {icon ?? DEFAULT_ICON[tone]}
      <span>{children}</span>
    </div>
  );
}
