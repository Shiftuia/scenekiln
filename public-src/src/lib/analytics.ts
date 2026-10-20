/**
 * Product analytics client (PostHog EU), hosted edition only.
 * Nothing in this module runs unless init() is called, and
 * App.tsx only calls it after settings.analyticsAvailable is true AND the
 * account's analytics_opt_in is explicitly true — see useAnalyticsConsent.ts.
 * Self-host builds never see analyticsAvailable=true (config.isHosted()
 * gate on the server), so this module is dead code there in practice, but
 * it is still never imported eagerly at module-eval time: posthog-js itself
 * is only require()'d inside init(), so a self-host bundle that somehow
 * reached this file still makes zero network requests before init() runs.
 */
import type posthogType from "posthog-js";

let posthogInstance: typeof posthogType | null = null;

export function isAnalyticsInitialized(): boolean {
  return posthogInstance !== null;
}

/**
 * Starts capturing. Idempotent — a second call (e.g. consent re-confirmed
 * on a later page load) is a no-op rather than double-initializing.
 * maskAllInputs + per-session text masking are set unconditionally: this is
 * not a user-configurable option, it's the privacy floor the task requires.
 */
export async function initAnalytics(key: string, host: string, distinctId: string): Promise<void> {
  if (posthogInstance) return;
  const { default: posthog } = await import("posthog-js");
  posthog.init(key, {
    api_host: host,
    autocapture: true,
    capture_pageview: true,
    disable_session_recording: false,
    session_recording: {
      maskAllInputs: true,
      maskTextSelector: "*",
      // Content panels (transcript, notes, cards, Ask answers) are additionally
      // marked ph-no-capture in markup so a masking-config regression here
      // can't un-hide them — belt and suspenders per the task's privacy floor.
    },
    persistence: "localStorage",
    // Pseudonymous only: identify() is always called with a hashed id, never email.
  });
  posthog.identify(distinctId);
  posthogInstance = posthog;
}

/** Withdrawing consent: stop capturing and drop any already-stored identifiers immediately. */
export function stopAnalytics(): void {
  if (!posthogInstance) return;
  posthogInstance.opt_out_capturing();
  posthogInstance.reset();
  posthogInstance = null;
}

export type AnalyticsEventName =
  | "session_recording_started"
  | "session_recording_stopped"
  | "scene_image_generated"
  | "knowledge_ask_used"
  | "knowledge_card_edited"
  | "tv_view_opened";

/**
 * Fires a named product event with technical-only properties — no transcript
 * text, names, questions, or campaign/character identifiers (task's content
 * privacy requirement). A no-op before init() so call sites never need to
 * check isAnalyticsInitialized() themselves.
 */
export function captureEvent(name: AnalyticsEventName, properties?: Record<string, string | number | boolean>): void {
  if (!posthogInstance) return;
  posthogInstance.capture(name, properties);
}
