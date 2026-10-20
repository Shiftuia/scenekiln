import { useEffect, useRef, type TouchEvent } from "react";
import { X, ChevronLeft, ChevronRight } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { IconButton } from "./IconButton.js";

interface ImageViewerProps {
  images: string[];
  index: number;
  open: boolean;
  onClose: () => void;
  onIndexChange: (index: number) => void;
  alt?: string;
}

const SWIPE_THRESHOLD_PX = 40;

/**
 * Fullscreen image overlay: F/Esc keyboard, tap/swipe touch, arrow-key + swipe nav for
 * multi-image sets. `images` must already be final render URLs (memoize any cache-buster
 * upstream — recomputing it here would re-trigger a fetch on every render).
 */
export function ImageViewer({ images, index, open, onClose, onIndexChange, alt }: ImageViewerProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);
  const touchStartX = useRef<number | null>(null);
  const hasMultiple = images.length > 1;

  const goPrev = () => onIndexChange((index - 1 + images.length) % images.length);
  const goNext = () => onIndexChange((index + 1) % images.length);

  useEffect(() => {
    if (!open) return;
    previouslyFocused.current = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return;
      if (e.key === "Escape") onClose();
      else if (hasMultiple && e.key === "ArrowLeft") goPrev();
      else if (hasMultiple && e.key === "ArrowRight") goNext();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = previousOverflow;
      previouslyFocused.current?.focus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, onClose, index, images.length, hasMultiple]);

  function onTouchStart(e: TouchEvent) {
    touchStartX.current = e.touches[0].clientX;
  }
  function onTouchEnd(e: TouchEvent) {
    if (touchStartX.current === null || !hasMultiple) return;
    const dx = e.changedTouches[0].clientX - touchStartX.current;
    touchStartX.current = null;
    if (Math.abs(dx) < SWIPE_THRESHOLD_PX) return;
    if (dx > 0) goPrev();
    else goNext();
  }

  return (
    <AnimatePresence>
      {open && images[index] && (
        <motion.div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-ink-950/90"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
          onClick={onClose}
          onTouchStart={onTouchStart}
          onTouchEnd={onTouchEnd}
        >
          <div
            ref={panelRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label={alt || "Image viewer"}
            className="relative flex h-full w-full items-center justify-center p-4"
            onClick={(e) => e.stopPropagation()}
          >
            <img src={images[index]} alt={alt || ""} className="max-h-full max-w-full object-contain" />
            <IconButton icon={<X className="h-5 w-5" />} label="Close" onClick={onClose} className="absolute right-4 top-4 bg-ink-950/50" />
            {hasMultiple && (
              <>
                <IconButton icon={<ChevronLeft className="h-6 w-6" />} label="Previous image" onClick={goPrev} className="absolute left-4 top-1/2 -translate-y-1/2 bg-ink-950/50" />
                <IconButton icon={<ChevronRight className="h-6 w-6" />} label="Next image" onClick={goNext} className="absolute right-4 top-1/2 -translate-y-1/2 bg-ink-950/50" />
              </>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
