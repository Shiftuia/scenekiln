import { useEffect } from "react";
import type { ReactElement } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { CheckCircle2, XCircle, Info } from "lucide-react";
import { cn } from "../../lib/cn.js";

export type ToastTone = "info" | "success" | "error";

export interface ToastData {
  id: string;
  tone: ToastTone;
  message: string;
}

const TONE_ICON: Record<ToastTone, ReactElement> = {
  info: <Info className="h-4 w-4 shrink-0 text-accent" />,
  success: <CheckCircle2 className="h-4 w-4 shrink-0 text-state-success" />,
  error: <XCircle className="h-4 w-4 shrink-0 text-state-error" />,
};

const TONE_BORDER: Record<ToastTone, string> = {
  info: "border-surface-5",
  success: "border-state-success/50",
  error: "border-state-error/50",
};

interface ToastProps extends ToastData {
  onDismiss: (id: string) => void;
  durationMs?: number;
}

function Toast({ id, tone, message, onDismiss, durationMs = 4000 }: ToastProps) {
  useEffect(() => {
    const t = setTimeout(() => onDismiss(id), durationMs);
    return () => clearTimeout(t);
  }, [id, durationMs, onDismiss]);

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 12, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.97 }}
      transition={{ duration: 0.2 }}
      className={cn(
        "flex items-center gap-2 rounded-md border bg-surface-3 px-4 py-2.5 text-sm text-text-primary shadow-raised-2",
        TONE_BORDER[tone],
      )}
    >
      {TONE_ICON[tone]}
      {message}
    </motion.div>
  );
}

/** Fixed bottom-right stack. Render once near the app root and feed it a toast list from state. */
export function ToastStack({
  toasts,
  onDismiss,
}: {
  toasts: ToastData[];
  onDismiss: (id: string) => void;
}) {
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex flex-col gap-2">
      <AnimatePresence>
        {toasts.map((t) => (
          <div key={t.id} className="pointer-events-auto">
            <Toast {...t} onDismiss={onDismiss} />
          </div>
        ))}
      </AnimatePresence>
    </div>
  );
}
