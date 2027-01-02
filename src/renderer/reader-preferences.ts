export type ReaderPreset = "reading" | "compact";
export const MAPLE_WEIGHTS = [
  [100, "极细"], [200, "特细"], [300, "细体"], [400, "常规"],
  [500, "中等"], [600, "半粗"], [700, "粗体"], [800, "特粗"]
] as const;

export type ReaderPreferences = {
  preset: ReaderPreset;
  fontScale: number;
  fontFamily: "default" | "maple";
  mapleWeight: typeof MAPLE_WEIGHTS[number][0];
};

export const READER_PREFERENCES_KEY = "reading-hub.reader-preferences.v1";
export const DEFAULT_READER_PREFERENCES: ReaderPreferences = {
  preset: "reading", fontScale: 1, fontFamily: "default", mapleWeight: 400
};

export function parseReaderFont(value: unknown): ReaderPreferences["fontFamily"] {
  return value === "maple" ? "maple" : DEFAULT_READER_PREFERENCES.fontFamily;
}

export function parseMapleWeight(value: unknown): ReaderPreferences["mapleWeight"] {
  return MAPLE_WEIGHTS.find(([weight]) => weight === value)?.[0] ?? DEFAULT_READER_PREFERENCES.mapleWeight;
}

export function loadReaderPreferences(): ReaderPreferences {
  try {
    const stored = JSON.parse(window.localStorage.getItem(READER_PREFERENCES_KEY) || "{}") as Partial<ReaderPreferences>;
    const preset: ReaderPreset = stored.preset === "compact" ? "compact" : "reading";
    const fontScale = typeof stored.fontScale === "number" && stored.fontScale >= 0.85 && stored.fontScale <= 1.25
      ? stored.fontScale
      : DEFAULT_READER_PREFERENCES.fontScale;
    return { preset, fontScale, fontFamily: parseReaderFont(stored.fontFamily), mapleWeight: parseMapleWeight(stored.mapleWeight) };
  } catch {
    return DEFAULT_READER_PREFERENCES;
  }
}

export function saveReaderPreferences(preferences: ReaderPreferences): void {
  window.localStorage.setItem(READER_PREFERENCES_KEY, JSON.stringify(preferences));
}

export function adjustReaderFontScale(current: number, amount: number): number {
  return Math.min(1.25, Math.max(0.85, Number((current + amount).toFixed(2))));
}
