import { useSettings } from "../hooks/useSettings.js";
import { useEdition } from "../hooks/useEdition.js";
import type { AnalyticsConsent } from "../hooks/useAnalyticsConsent.js";
import { useRecordingSession } from "../context/RecordingSessionContext.js";
import { CampaignSelector } from "../components/session/CampaignSelector.js";
import { AppearanceRosterCard } from "../components/settings/AppearanceRosterCard.js";
import { CampaignPhotoCard, CampaignLookCard } from "../components/settings/CampaignLookCards.js";
import { ModelSettingsCard } from "../components/settings/ModelSettingsCard.js";
import { TestModeCard } from "../components/settings/TestModeCard.js";
import { DisplayPreferencesCard } from "../components/settings/DisplayPreferencesCard.js";
import { CampaignTransferCard } from "../components/settings/CampaignTransferCard.js";
import { TrashCard } from "../components/settings/TrashCard.js";
import { AccountPrivacyCard } from "../components/settings/AccountPrivacyCard.js";
import { PricingCalculatorCard } from "../components/settings/PricingCalculatorCard.js";

/**
 * Campaign configuration not needed mid-session: appearance roster,
 * campaign photo, style prompt, GM name, model/recording settings, and
 * test mode (task 4) — ported from #panelChars/#panelLook/#panelSettings in
 * public/control/index.html.
 */
export default function SettingsTab({
  analyticsConsent,
  onSetAnalyticsOptIn,
}: {
  analyticsConsent: AnalyticsConsent | null;
  onSetAnalyticsOptIn: (optIn: boolean) => Promise<AnalyticsConsent>;
}) {
  const { campaigns, currentCampaignId, currentCampaign, selectCampaign, createCampaign, refreshCurrentCampaign, reloadCampaigns, serverState } =
    useRecordingSession();
  const { settings, save } = useSettings();
  const edition = useEdition();
  const sessionActive = serverState?.status === "RECORDING" || serverState?.status === "PAUSED";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-display text-2xl text-text-primary">Settings</h1>
        <CampaignSelector campaigns={campaigns} currentCampaignId={currentCampaignId} onSelect={(id) => void selectCampaign(id)} onCreate={createCampaign} />
      </div>

      {currentCampaignId && currentCampaign ? (
        <>
          <AppearanceRosterCard campaignId={currentCampaignId} campaign={currentCampaign} onUpdated={() => void refreshCurrentCampaign()} paidCallsEnabled={settings?.paidCallsEnabled ?? false} />
          <CampaignPhotoCard campaignId={currentCampaignId} campaign={currentCampaign} onUpdated={() => void refreshCurrentCampaign()} />
          <CampaignLookCard campaignId={currentCampaignId} campaign={currentCampaign} onUpdated={() => void refreshCurrentCampaign()} />
        </>
      ) : (
        <p className="text-sm text-text-faint">Select or create a campaign to configure it.</p>
      )}

      <CampaignTransferCard campaignId={currentCampaignId} settings={settings} onSave={save} onImported={async (id) => { await reloadCampaigns(); await selectCampaign(id); }} />
      <TrashCard campaignId={currentCampaignId} />
      <ModelSettingsCard settings={settings} onSave={save} />
      <TestModeCard settings={settings} sessionActive={sessionActive} onSave={save} />
      <DisplayPreferencesCard settings={settings} onSave={save} />
      {edition?.deploymentMode === "hosted" ? (
        <AccountPrivacyCard analyticsAvailable={edition?.analyticsAvailable} consent={analyticsConsent} onSetOptIn={onSetAnalyticsOptIn} />
      ) : (
        <>
          <p className="text-sm text-text-faint">Self-host: campaign data is stored on this machine. Use the campaign export above for a portable backup.</p>
          <PricingCalculatorCard />
        </>
      )}
    </div>
  );
}
