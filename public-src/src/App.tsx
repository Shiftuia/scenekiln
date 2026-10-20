import { Suspense, useEffect } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import SessionTab from "./tabs/SessionTab.js";
import FactsTab from "./tabs/FactsTab.js";
import JourneyTab from "./tabs/JourneyTab.js";
import SettingsTab from "./tabs/SettingsTab.js";
import DesignShowcase from "./pages/DesignShowcase.js";
import { Banner } from "./components/ui/index.js";
import { useSettings } from "./hooks/useSettings.js";
import { useLegacyHashRedirect } from "./hooks/useLegacyHashRedirect.js";
import { useEdition } from "./hooks/useEdition.js";
import { useAnalyticsConsent } from "./hooks/useAnalyticsConsent.js";
import { AnalyticsConsentDialog } from "./components/session/AnalyticsConsentDialog.js";
import { initAnalytics, stopAnalytics } from "./lib/analytics.js";
import { RecordingSessionProvider, useRecordingSession } from "./context/RecordingSessionContext.js";
import { NavRecordingIndicator } from "./components/session/NavRecordingIndicator.js";
import { AppNavBar } from "./components/navigation/AppNavBar.js";

const ALL_TABS = [
  { path: "session", label: "Session" },
  { path: "facts", label: "Knowledge", flags: ["knowledgeGraphEnabled", "knowledgeCardsEnabled", "knowledgeNotesEnabled"] as const },
  { path: "journey", label: "Journey", flags: ["journeyEnabled"] as const },
  { path: "settings", label: "Settings" },
] as const;

const SHOW_DESIGN_SYSTEM = import.meta.env.DEV;

export default function App() {
  useLegacyHashRedirect();
  const { settings } = useSettings();
  const testMode = !!settings?.testMode;
  // undefined (settings not loaded yet) must not show the banner — only a
  // confirmed false from the server should.
  const paidCallsDisabled = settings?.paidCallsEnabled === false;
  // Knowledge defaults visible until settings load; Journey defaults hidden
  // until its explicit opt-in is confirmed by the server.
  const tabs = ALL_TABS.filter((tab) => tab.path === "journey"
    ? settings?.journeyEnabled === true
    : !("flags" in tab) || tab.flags.some((flag) => settings?.[flag] !== false));

  // Product analytics: hooks/dialog only
  // fetch/render at all when the server reports a key is configured — a
  // self-host build or a hosted one without POSTHOG_KEY never calls
  // GET /api/account/analytics-consent. Sourced from /api/edition, not
  // useSettings() — GET /api/settings is operator-only and 403s for a
  // hosted account (security-route-registry.ts), so it never carries these
  // fields there.
  const edition = useEdition();
  const analyticsAvailable = !!edition?.analyticsAvailable;
  const { consent, setOptIn } = useAnalyticsConsent(analyticsAvailable);
  const showAnalyticsConsentDialog = analyticsAvailable && consent?.optIn === null;

  useEffect(() => {
    if (!analyticsAvailable || !consent || !edition?.posthogKey) return;
    if (consent.optIn === true) void initAnalytics(edition.posthogKey, edition.posthogHost ?? "https://eu.i.posthog.com", consent.distinctId);
    else stopAnalytics();
  }, [analyticsAvailable, consent, edition]);

  return (
    <div className={`min-h-screen bg-surface-0 text-text-primary ${testMode ? "ring-4 ring-inset ring-ember" : ""}`}>
      {/* Task 4: non-dismissible whenever test mode is on, so a screenshot is unambiguous about which mode produced it. */}
      {testMode && (
        <Banner tone="loud" className="rounded-none justify-center">
          TEST MODE — every model call is using cheap test-mode models, not production. Turn it off in Settings when done.
        </Banner>
      )}
      {paidCallsDisabled && (
        <Banner tone="loud" className="rounded-none justify-center">
          Recording and images are switched off on this server. Ask whoever runs it to enable paid calls.
        </Banner>
      )}
      <RecordingSessionProvider>
        <AppNavBar
          tabs={tabs}
          recordingIndicator={<NavBarRecordingIndicator />}
          showDesignSystem={SHOW_DESIGN_SYSTEM}
        />
        <main className="mx-auto w-full max-w-[1800px] p-6">
        {/*
          Each <Route> element only exists in the tree while its path
          matches — react-router mounts it on activation and unmounts it on
          navigation away, satisfying the lazy-mount contract task 5 depends
          on (a React Flow canvas must not keep its physics simulation
          running underneath a live recording session on another tab).
        */}
        <Suspense fallback={null}>
          <Routes>
            <Route path="/" element={<Navigate to="/session" replace />} />
            <Route path="/session" element={<SessionTab />} />
            <Route path="/facts" element={<FactsTab />} />
            <Route path="/journey" element={settings?.journeyEnabled === true ? <JourneyTab /> : <p role="status">Journey is disabled.</p>} />
            <Route path="/settings" element={<SettingsTab analyticsConsent={consent} onSetAnalyticsOptIn={setOptIn} />} />
            {SHOW_DESIGN_SYSTEM && <Route path="/design" element={<DesignShowcase />} />}
            <Route path="*" element={<Navigate to="/session" replace />} />
          </Routes>
        </Suspense>
      </main>
      </RecordingSessionProvider>
      {showAnalyticsConsentDialog && (
        // No onClose-triggered decision: closing via Escape/backdrop must not
        // silently count as "Decline" — only the dialog's own two buttons
        // record an answer. Leaving it unanswered just re-shows it next load.
        <AnalyticsConsentDialog open={true} onClose={() => {}} onDecide={(optIn) => setOptIn(optIn).then(() => undefined)} />
      )}
    </div>
  );
}

/** Thin wrapper so App itself doesn't need to be inside the provider to read it. */
function NavBarRecordingIndicator() {
  const { serverState, engineState, togglePauseResume, stopRecording } = useRecordingSession();
  return (
    <NavRecordingIndicator
      state={serverState}
      engine={engineState}
      onPauseResume={() => void togglePauseResume()}
      onStop={() => void stopRecording()}
    />
  );
}
