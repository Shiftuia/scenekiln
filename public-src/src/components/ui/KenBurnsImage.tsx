import { useEffect, useRef } from "react";
import { cn } from "../../lib/cn.js";
import { useKenBurns, type KenBurnsOptions, type KenBurnsHandle } from "../../hooks/useKenBurns.js";

export interface KenBurnsImageProps extends KenBurnsOptions {
  alt: string;
  /** Applied to the outer overflow-hidden container. */
  className?: string;
  /** Applied to the <img> itself (e.g. object-position for cover crops). */
  imgClassName?: string;
  onHandle?: (handle: KenBurnsHandle) => void;
}

/**
 * Thin wrapper around useKenBurns for the common case: an <img> filling its
 * container. Container gets overflow-hidden automatically; caller controls
 * size via className (fixed dimensions or aspect-ratio) so no layout shift
 * is introduced regardless of motion state.
 */
export function KenBurnsImage({ alt, className, imgClassName, onHandle, ...opts }: KenBurnsImageProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const handle = useKenBurns(imgRef, containerRef, opts);

  useEffect(() => {
    onHandle?.(handle);
  }, [handle, onHandle]);

  const objectFit = opts.fit === "contain" ? "object-contain" : "object-cover";

  return (
    <div ref={containerRef} className={cn("relative overflow-hidden", className)}>
      <img
        ref={imgRef}
        src={opts.src}
        alt={alt}
        className={cn("h-full w-full", objectFit, imgClassName)}
        style={{ willChange: handle.isStatic ? undefined : "transform" }}
      />
    </div>
  );
}
