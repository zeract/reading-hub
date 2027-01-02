import { createContext, useCallback, useContext, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { adjustReaderFontScale, loadReaderPreferences, saveReaderPreferences, type FontTarget, type ReaderFont, type ReaderPreferences, type ReaderPreset } from "./reader-preferences";

function fontWeight(font: ReaderFont) {
  return font.fontFamily === "maple" ? font.mapleWeight : 400;
}

function codeFamily(font: ReaderFont) {
  return font.fontFamily === "maple" ? "var(--font-maple-face), var(--font-mono)" : "var(--font-mono)";
}

function usePreferencesController() {
  const [preferences, setPreferences] = useState(loadReaderPreferences);
  const current = useRef(preferences);
  const [saveFailed, setSaveFailed] = useState(false);
  const retrySave = useCallback(() => {
    try { saveReaderPreferences(current.current); setSaveFailed(false); }
    catch { setSaveFailed(true); }
  }, []);
  const update = useCallback(<K extends keyof ReaderPreferences>(key: K, value: ReaderPreferences[K]) => {
    if (current.current[key] === value) return;
    const next = { ...current.current, [key]: value };
    // Current-session state is authoritative even when persistence is unavailable.
    // Update synchronously so successive controls never lose an earlier change.
    current.current = next;
    setPreferences(next);
    retrySave();
  }, [retrySave]);
  const setPreset = useCallback((preset: ReaderPreset) => update("preset", preset), [update]);
  function updateFont<K extends keyof ReaderFont>(target: FontTarget, key: K, value: ReaderPreferences[K]) {
    if (target === "body") return update(key, value);
    const font = current.current[target];
    if (font[key] !== value) update(target, { ...font, [key]: value });
  }
  const setFontFamily = (family: ReaderFont["fontFamily"], target: FontTarget = "body") => updateFont(target, "fontFamily", family);
  const setMapleWeight = (weight: ReaderFont["mapleWeight"], target: FontTarget = "body") => updateFont(target, "mapleWeight", weight);
  const adjustFont = (amount: number, target: FontTarget = "body") => {
    const font = target === "body" ? current.current : current.current[target];
    updateFont(target, "fontScale", adjustReaderFontScale(font.fontScale, amount));
  };
  const { codeBlock, inlineCode, fontScale } = preferences;
  const typography = {
    "data-reader-font": preferences.fontFamily,
    "data-reader-preset": preferences.preset,
    style: {
      "--reader-font-scale": String(fontScale),
      "--reader-font-weight": fontWeight(preferences),
      "--font-reader-block": codeFamily(codeBlock),
      "--font-reader-inline": codeFamily(inlineCode),
      "--reader-block-weight": fontWeight(codeBlock),
      "--reader-inline-weight": fontWeight(inlineCode),
      // Existing relative units already include the prose scale. Replace only that factor.
      "--reader-block-ratio": codeBlock.fontScale / fontScale,
      "--reader-inline-ratio": inlineCode.fontScale / fontScale
    } as CSSProperties
  };
  return { preferences, typography, setPreset, setFontFamily, setMapleWeight, adjustFont, saveFailed, retrySave };
}

const PreferencesContext = createContext<ReturnType<typeof usePreferencesController> | undefined>(undefined);

/** One owner survives navigation between settings and reading. Merely mounting
 * either surface never rewrites storage; only user changes and retries save. */
export function ReaderPreferencesProvider({ children }: { children: ReactNode }) {
  const value = usePreferencesController();
  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}

export function useReaderPreferences() {
  const value = useContext(PreferencesContext);
  if (!value) throw new Error("Reading preferences require their application provider.");
  return value;
}

export function ReaderPreferenceStatus() {
  const { saveFailed, retrySave } = useReaderPreferences();
  return saveFailed ? <div className="reader-preference-status">
    <p role="status">排版已生效，但尚未保存到本机。</p>
    <button type="button" className="action-button" onClick={retrySave}>重试保存</button>
  </div> : null;
}
