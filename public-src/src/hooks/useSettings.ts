import { useCallback, useEffect, useState } from "react";
import { getJson, patchJson } from "../lib/api.js";
import type { GlobalSettings } from "../lib/types.js";

/** Ported from loadSettings()/saveSettingsBtn wiring in public/control/index.html. */
export function useSettings() {
  const [settings, setSettings] = useState<GlobalSettings | null>(null);

  const reload = useCallback(async () => {
    const s = await getJson<GlobalSettings>("/api/settings");
    setSettings(s);
    return s;
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const save = useCallback(
    async (patch: Partial<GlobalSettings>) => {
      const res = await patchJson("/api/settings", patch);
      await reload();
      return res;
    },
    [reload],
  );

  return { settings, reload, save };
}
