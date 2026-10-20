import type { JourneyEventKind, JourneyTheme } from "../../lib/types.js";

/** All per-theme visual choices live here — never inferred from genre, never hardcoded in components ("theme — everything from the theme config, not from component code"). */
export interface JourneyThemeConfig {
  /** Route ribbon stroke. */
  routeColor: string;
  routeWidth: number;
  routeDash?: string;
  /** "cubic" = smooth catmull-rom-like curve (neutral/fantasy); "jagged" = angular segments (cyberpunk). */
  routeStyle: "cubic" | "jagged";
  backgroundColor: string;
  medallionShape: "circle" | "seal" | "hex";
  medallionBorderColor: string;
  fontFamily: string;
  labelColor: string;
  /** SVG path fragments (viewBox 0..24) per event-leg icon, keyed by the closed JourneyEventKind vocabulary. */
  icons: Record<JourneyEventKind, string>;
}

const SHARED_ICONS: Record<JourneyEventKind, string> = {
  fight: "M6 6l12 12M18 6L6 18", // crossed blades
  danger: "M12 3l9 16H3z", // warning triangle
  meeting: "M8 12a3 3 0 106 0 3 3 0 00-6 0zM4 20c0-3 3-5 8-5s8 2 8 5", // two figures
  discovery: "M12 3v6M12 15v6M3 12h6M15 12h6", // compass ticks
  other: "M12 8v5M12 16h.01", // plain marker
};

export const JOURNEY_THEMES_CONFIG: Record<JourneyTheme, JourneyThemeConfig> = {
  neutral: {
    routeColor: "#8a8f98",
    routeWidth: 3,
    routeStyle: "cubic",
    backgroundColor: "#f4f4f5",
    medallionShape: "circle",
    medallionBorderColor: "#c4c8cf",
    fontFamily: "inherit",
    labelColor: "#3f3f46",
    icons: SHARED_ICONS,
  },
  fantasy: {
    routeColor: "#a1673a",
    routeWidth: 4,
    routeDash: "1 6",
    routeStyle: "cubic",
    backgroundColor: "#f2e6cd",
    medallionShape: "seal",
    medallionBorderColor: "#8a5a2b",
    fontFamily: "\"Cinzel\", serif",
    labelColor: "#4a2f12",
    icons: SHARED_ICONS,
  },
  cyberpunk: {
    routeColor: "#00e5ff",
    routeWidth: 3,
    routeStyle: "jagged",
    backgroundColor: "#0a0a12",
    medallionShape: "hex",
    medallionBorderColor: "#ff2a6d",
    fontFamily: "monospace",
    labelColor: "#e5f9ff",
    icons: SHARED_ICONS,
  },
};
