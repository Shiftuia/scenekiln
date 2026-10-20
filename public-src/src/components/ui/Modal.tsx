import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { IconButton } from "./IconButton.js";
import { entranceTransition } from "../../lib/motion.js";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}

/** Centered dialog with backdrop. Closes on Escape and backdrop click; traps nothing fancier than a focus-on-open. */
export function Modal({ open, onClose, title, children }: ModalProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  // Parents that re-render on live updates (SSE, polling) hand us a fresh
  // onClose closure each time. Keeping onClose out of the effect deps below
  // stops that churn from re-running focus-on-open and stealing focus back
  // from whatever the user is typing into (e.g. DeleteSessionDialog's input).
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCloseRef.current();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink-950/70 backdrop-blur-sm"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
          onClick={onClose}
        >
          <motion.div
            ref={panelRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label={title}
            onClick={(e) => e.stopPropagation()}
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            transition={entranceTransition}
            className="w-full max-w-md rounded-lg border border-surface-4 bg-surface-2 shadow-raised-2"
          >
            <div className="flex items-center justify-between border-b border-surface-4 px-4 py-3">
              <h2 className="font-display text-lg text-text-primary">{title}</h2>
              <IconButton icon={<X className="h-4 w-4" />} label="Close" onClick={onClose} />
            </div>
            <div className="p-4">{children}</div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
