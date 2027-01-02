export type ReaderPreset = "reading" | "compact";
export const MAPLE_WEIGHTS = [
  [100, "极细"], [200, "特细"], [300, "细体"], [400, "常规"],
  [500, "中等"], [600, "半粗"], [700, "粗体"], [800, "特粗"]
] as const;

export type ReaderFont = {
  fontScale: number;
  fontFamily: "default" | "maple";
  mapleWeight: typeof MAPLE_WEIGHTS[number][0];
};

export type FontTarget = "body" | "codeBlock" | "inlineCode";
export type ReaderPreferences = ReaderFont & {
  preset: ReaderPreset;
  codeBlock: ReaderFont;
  inlineCode: ReaderFont;
};

export const READER_PREFERENCES_KEY = "reading-hub.reader-preferences.v1";
const defaultFont: ReaderFont = { fontScale: 1, fontFamily: "default", mapleWeight: 400 };
export const DEFAULT_READER_PREFERENCES: ReaderPreferences = {
  preset: "reading", ...defaultFont, codeBlock: { ...defaultFont }, inlineCode: { ...defaultFont }
};

export function parseReaderFont(value: unknown): ReaderFont["fontFamily"] {
  return value === "maple" ? "maple" : defaultFont.fontFamily;
}

export function parseMapleWeight(value: unknown): ReaderFont["mapleWeight"] {
  return MAPLE_WEIGHTS.find(([weight]) => weight === value)?.[0] ?? defaultFont.mapleWeight;
}

function readFont(value: Partial<ReaderFont> | undefined, legacyScale = 1): ReaderFont {
  // Before separate controls, both kinds of code used the saved prose scale.
  if (value === undefined) return { ...defaultFont, fontScale: legacyScale };
  const scale = value?.fontScale;
  return {
    fontFamily: parseReaderFont(value?.fontFamily),
    mapleWeight: parseMapleWeight(value?.mapleWeight),
    fontScale: typeof scale === "number" && scale >= .85 && scale <= 1.25 ? scale : defaultFont.fontScale
  };
}

export function loadReaderPreferences(): ReaderPreferences {
  try {
    const stored = JSON.parse(window.localStorage.getItem(READER_PREFERENCES_KEY) || "{}") as Partial<ReaderPreferences>;
    const preset: ReaderPreset = stored.preset === "compact" ? "compact" : "reading";
    const body = readFont(stored);
    return {
      preset, ...body,
      codeBlock: readFont(stored.codeBlock, body.fontScale),
      inlineCode: readFont(stored.inlineCode, body.fontScale)
    };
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
