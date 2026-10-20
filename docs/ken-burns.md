# Ken Burns motion — decision doc

Spike for the Ken Burns spike (parent the parent Ken Burns card). No feature code in this task.

## 1. Current image rendering (as of this audit)

There is no Ken Burns pan/zoom anywhere in the app today. What exists:

**Preview surfaces (3, all `object-fit: cover` — crop-to-fill, never letterbox):**
- `SessionTab.tsx:203` — "Current scene" thumbnail, `max-h-48 w-full object-cover`. Width is the panel width, height capped at 12rem — aspect ratio varies with viewport.
- `SessionInspector.tsx:81` — past-session chunk thumbnail strip, `h-16 w-16 object-cover`. Fixed 1:1 square, so a 16:9 source is center-cropped to a square today, with no user control over the crop.
- `PartyStrip.tsx:28` / `CharacterTabs.tsx:37` / `CharacterEditor.tsx:150` / `HeaderCard.tsx:33` — character portrait crops (`object-cover`, various fixed square sizes). Same shape as the chunk strip; out of scope for the recap use case but shares the same primitive if ever motion-enabled.

**Fullscreen viewer:**
- `components/ui/ImageViewer.tsx:88` — `<img ... className="max-h-full max-w-full object-contain">` inside a `fixed inset-0` overlay. `object-contain` = letterboxed, shows the whole image, never crops. Framer Motion only animates the overlay's fade-in/out (opacity), not the image itself.
- `public/tv/index.html:24-41` — the standalone TV display (separate page, not part of the React app). Has the *only* existing zoom-like effect: a one-shot `scale(1.03)→scale(1.0)` + blur + opacity reveal transition on image load, 1.1s, centered, no pan, no loop. This is a reveal transition, not Ken Burns, and is out of scope (different surface, not part of preview/fullscreen per the task).

**Source image resolution/aspect ratio** (confirmed in the image-resolution audit, not re-derived here): every generated scene image is requested at `aspectRatio: "16:9"` from OpenRouter (`src/pipeline/chunk-processor.ts:259,279`, `src/image/provider.ts:8`), no server-side resize of the output, no thumbnail/derivative generation. Actual pixel dimensions are whatever `flux.2-pro` returns for a 16:9 request — un-audited but assume ≥1920×1080 in practice; the image-resolution audit recommends standardizing on 3840×2160 if/when resolution ever becomes a lever the app controls.

## 2. CSS vs canvas

Recommendation: **CSS transforms, driven by the Web Animations API (`element.animate()`), not `@keyframes`/canvas.**

| | CSS transform (WAAPI) | Canvas |
|---|---|---|
| CPU/GPU cost, N images on screen | Compositor-only (`transform`/`opacity` don't trigger layout or paint); cheap with the whole chunk strip animating at once. | Each canvas needs its own JS-driven or WebGL redraw loop; N canvases redrawing simultaneously costs real main-thread/GPU time for zero visual benefit over CSS here. |
| Smoothness on target device | The TV display runs plain Chromium on a modest home-server GPU — transform compositing is the cheapest possible animation primitive and is what the existing `img.layer` reveal already uses successfully. | Would need to justify the extra cost; nothing in the requirements (simple pan+zoom of a single `<img>`) needs canvas-only capability (masks, per-pixel effects, particle overlays). |
| Pause/resume/seek | `Animation.play()/.pause()/.currentTime/.playbackRate/.finished` — exactly the imperative handle the recap feature needs to scrub/sync playback to audio/narration timing. | Same is possible but you'd hand-roll it (rAF loop + manual elapsed-time tracking) for no capability gain. |
| Reuse for recap playback | Recap just calls `.play()` and can sync via `.currentTime`/`.playbackRate`, or drive multiple instances off one shared timeline (`document.timeline`) if scenes need lockstep motion. | Would require exporting an equivalent scrub API anyway — no reuse win. |
| Accessibility / semantics | Stays a real `<img>` — alt text, native lazy-loading, browser image cache all keep working unmodified. | Image must be decoded and drawn manually; alt text / native caching lost unless reimplemented. |

CSS/WAAPI wins on every axis that matters for this app; canvas buys nothing here and costs implementation complexity plus accessibility regressions. Reject canvas.

## 3. Crop safety — concrete numbers

The two rendering surfaces need slightly different baselines because one already crops (`cover`) and one doesn't (`contain`). The shared primitive must support both, parameterized by a `fit` prop.

**`fit="cover"` (preview strip, current-scene thumbnail, party/character portraits):**
`object-fit: cover` already guarantees the container is fully filled with no letterbox at scale 1.0 — that's the safe floor. Any *additional* zoom on top of that baseline only ever adds coverage, so the only failure mode is panning past the extra margin the zoom created.

- Baseline: image element sized to `cover` the container (not the built-in CSS `object-fit`, since we need to also translate it — computed manually as `scale = max(containerW/imgW, containerH/imgH)`).
- Zoom range: **scale 1.00 → 1.08** over the animation cycle (8% zoom-in).
- Extra margin created by that 8% zoom, symmetric per side: `(1.08 − 1.00) / 1.08 / 2 ≈ 3.7%` of container size, per axis.
- Pan range: **±3% of container dimension**, capped conservatively under the 3.7% theoretical max as a safety buffer against subpixel rounding — guarantees zero letterbox/empty edges at any point in the cycle regardless of the source image's exact aspect ratio (works whether the container is 1:1 like `SessionInspector` thumbnails or wide like `SessionTab`'s current-scene panel).
- Pan direction should be randomized per image (see §API below) but always bounded to that ±3% box in both X and Y.

**`fit="contain"` (fullscreen `ImageViewer`):**
Today's `contain` never crops — it's the "show the whole image" contract, which is worth preserving as the *default* fullscreen behavior. A letterboxed Ken Burns looks broken (zooming a boxed image just shrinks the bars, not cinematic), so:

- Recommendation: when Ken Burns is active in fullscreen, switch the fit baseline to `cover` (same math as above, scale 1.00→1.08, pan ±3%) — this matches what a real Ken Burns effect needs and is what recap playback will want (full-bleed motion, no black bars).
- Flag: this is a behavior change (fullscreen images can now have their edges cropped during motion, where today they never crop). If "never crop in fullscreen" is a hard requirement, the fallback is `contain` baseline with a much smaller zoom-only effect (**1.00→1.03**, matching the existing TV reveal scale, **no pan** — since `contain` has no exploitable margin to pan into without either cropping or re-introducing bars) — subtler, but zero risk of ever cropping the subject. Recommend the `cover` path; the fallback exists so this isn't a silent scope decision.

## 4. Reduced motion

- `public-src/src/index.css:238-247` already has a global `@media (prefers-reduced-motion: reduce)` block that zeroes `animation-duration`/`transition-duration`/`scroll-behavior` for everything — but this only affects **CSS** animations/transitions declared via CSS properties.
- WAAPI's `element.animate()` calls are **not** covered by that media query — a JS-driven animation keeps running at full duration even with the OS preference set, unless explicitly checked in JS. This is a real gap the new primitive must close itself: check `window.matchMedia('(prefers-reduced-motion: reduce)').matches` at mount and via its `change` event, and skip calling `.animate()` entirely when true (render the static `cover`/`contain` baseline frame, centered, no motion) rather than relying on the CSS block.
- No settings toggle exists anywhere in the app today for display/motion preferences — `GlobalSettings` (`lib/types.ts:46`) only has model/recording/session config fields, and `SettingsTab.tsx` only has campaign cards + `ModelSettingsCard` + `TestModeCard`. This needs a new field and a new small settings card, following the exact same pattern as those two:
  - Add `imageMotionEnabled?: boolean` (default `true`) to `GlobalSettings` (both `src/types.ts` and the frontend mirror `public-src/src/lib/types.ts`, per the existing hand-sync convention noted in that file's header comment).
  - Persist via the existing `PATCH /api/settings` → `SettingsStore.update()` path (no new endpoint needed).
  - New card, e.g. `DisplayPreferencesCard.tsx` in `components/settings/`, rendered in `SettingsTab.tsx` alongside `ModelSettingsCard`/`TestModeCard` — a single toggle: "Image motion (Ken Burns)".
  - Precedence: **OS preference wins toward off.** Effective-enabled = `settings.imageMotionEnabled && !osReducedMotion`. The toggle can turn motion off even when the OS allows it, but can never turn it on when the OS says reduce.

## 5. Proposed API sketch

```ts
// hooks/useKenBurns.ts
interface KenBurnsOptions {
  src: string;                    // seeds the deterministic random start/end transform
  fit?: "cover" | "contain";      // default "cover"
  durationMs?: number;            // default 20000 (one direction of the ping-pong)
  zoomRange?: [number, number];   // default [1.00, 1.08]; contain fallback uses [1.00, 1.03]
  panRangePct?: number;           // default 3 (±% of container dimension); contain fallback uses 0
  enabled?: boolean;              // settings-toggle value; combined with prefers-reduced-motion internally
}

interface KenBurnsHandle {
  play(): void;
  pause(): void;
  readonly playing: boolean;
}

function useKenBurns(imgRef: RefObject<HTMLImageElement>, containerRef: RefObject<HTMLElement>, opts: KenBurnsOptions): KenBurnsHandle;

// components/ui/KenBurnsImage.tsx — thin wrapper for the common case
interface KenBurnsImageProps extends Omit<KenBurnsOptions, never> {
  alt: string;
  className?: string;   // applied to the outer (overflow-hidden) container
}
function KenBurnsImage(props: KenBurnsImageProps): JSX.Element;
```

Behavior contract:
- Seeds pan direction and start/end anchor point from a hash of `src` (`imageId`/URL) so the same image always moves the same way within a session (stable, non-jarring on re-render) but different images don't all move identically.
- Internally uses `element.animate()` with a two-keyframe (or ping-pong via `direction: "alternate", iterations: Infinity`) transform animation on the `<img>`, container has `overflow: hidden` and fixed aspect ratio via CSS, matching each surface's existing sizing (`h-16 w-16`, `max-h-48 w-full`, fullscreen `inset-0`).
- `enabled=false` (from settings) or `prefers-reduced-motion: reduce` → never calls `.animate()`; renders the static baseline frame (scale 1.0, no translate) matching current behavior exactly (`cover` baseline = today's `object-cover` look for previews and party/character portraits; `contain` baseline = today's fullscreen look).
- `play()`/`pause()` map directly onto `Animation.play()`/`.pause()`; recap playback drives instances externally by holding the returned handle (or, for tighter sync, by pulling the `Animation` object itself — the hook should expose `animationRef.current` if callers need `.currentTime`/`.playbackRate`).

## Summary

- CSS via Web Animations API, not canvas.
- Preview surfaces: cover baseline, zoom 1.00→1.08, pan ±3%.
- Fullscreen: recommend switching to cover baseline with the same 1.00→1.08 / ±3% (flagged as a crop-behavior change); fallback is contain baseline with zoom-only 1.00→1.03, no pan, if "never crop in fullscreen" is a hard requirement — needs a maintainer call.
- Reduced motion: existing CSS media query does not cover WAAPI; primitive must check `matchMedia` itself. New `imageMotionEnabled` setting needed (doesn't exist today); OS preference always wins toward off.
- Shared `useKenBurns` hook / `KenBurnsImage` component per the sketch above, reused unmodified by the later recap playback feature via its play/pause (and animation-handle) API.
