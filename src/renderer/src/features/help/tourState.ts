export const tourSteps = [
  { id: "overview", title: "Check your network", text: "See whether your selected network is online and check its status at a glance. The network switcher above the sidebar shows which site you are viewing.", target: "[data-tour-status]" },
  { id: "network", title: "Trace a device", text: "Hover over or focus a connected device to trace its path to the gateway. Click or press Space to pin the path, or double-click or press Enter for details.", target: "[data-tour-client], [data-tour-map]" },
  { id: "internet", title: "Read your internet usage", text: "Data usage separates downloads from uploads. Per hour shows when activity peaks and Per day shows the trend. Usage may be unavailable on some networks.", target: "[data-place='data-usage'] > div:first-child" },
  { id: "signal", title: "Find weak Wi-Fi", text: "Look in Weakest connections for the eero, band, and measured signal. A dBm value closer to zero means stronger Wi-Fi. The Help button lets you return to this guide anytime.", target: "[data-tour-weakest], [data-slot='signal-hero'] h2" },
] as const;

export type TourStep = typeof tourSteps[number]["id"];
export type TourMode = "live" | "demo";
export type TourProgress =
  | { status: "new" | "skipped" | "complete" }
  | { status: "paused"; step: TourStep };

export const TOUR_KEY = "eero-network-app:tour:v1";

type SavedTour = Partial<Record<TourMode, TourProgress>>;

export function parseTour(raw: string | null): SavedTour {
  if (raw === null) return {};
  const saved: unknown = JSON.parse(raw);
  if (typeof saved !== "object" || saved === null || Array.isArray(saved)) throw new Error("Invalid tour progress");
  const progress: SavedTour = {};
  for (const mode of ["live", "demo"] as const) {
    if (!(mode in saved)) continue;
    const value = (saved as Record<string, unknown>)[mode];
    if (typeof value !== "object" || value === null || !("status" in value)) throw new Error("Invalid tour state");
    if (value.status === "paused") {
      if (!("step" in value)) throw new Error("Missing tour step");
      const step = tourSteps.find(({ id }) => value.step === id);
      progress[mode] = step ? { status: "paused", step: step.id } : { status: "skipped" };
    } else if (value.status === "new" || value.status === "skipped" || value.status === "complete") {
      progress[mode] = { status: value.status };
    } else throw new Error("Unknown tour state");
  }
  return progress;
}

export function initTour(firstLaunch: boolean, storage?: Pick<Storage, "getItem" | "setItem">) {
  try {
    const store = storage ?? window.localStorage;
    if (firstLaunch && store.getItem(TOUR_KEY) === null) {
      const progress: SavedTour = { live: { status: "new" }, demo: { status: "new" } };
      store.setItem(TOUR_KEY, JSON.stringify(progress));
    }
  } catch {
    // A view with unavailable storage keeps manual replay available.
  }
}

export function readTour(mode: TourMode): TourProgress | undefined {
  try {
    return parseTour(localStorage.getItem(TOUR_KEY))[mode];
  } catch {
    return undefined;
  }
}

export function saveTour(mode: TourMode, progress: TourProgress) {
  try {
    let saved: SavedTour;
    try { saved = parseTour(localStorage.getItem(TOUR_KEY)); } catch { saved = {}; }
    localStorage.setItem(TOUR_KEY, JSON.stringify({ ...saved, [mode]: progress }));
  } catch {
    // The current run still holds progress in memory.
  }
}
