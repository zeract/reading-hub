import { createContext, useCallback, useContext, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { adjustReaderFontScale, loadReaderPreferences, saveReaderPreferences, type ReaderPreferences, type ReaderPreset } from "./reader-preferences";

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
  const setFontFamily = (family: ReaderPreferences["fontFamily"]) => update("fontFamily", family);
  const setMapleWeight = (weight: ReaderPreferences["mapleWeight"]) => update("mapleWeight", weight);
  const adjustFont = useCallback((amount: number) => update("fontScale", adjustReaderFontScale(current.current.fontScale, amount)), [update]);
  const typography = {
    "data-reader-font": preferences.fontFamily,
    "data-reader-preset": preferences.preset,
    style: {
      "--reader-font-scale": String(preferences.fontScale),
      "--reader-font-weight": preferences.fontFamily === "maple" ? preferences.mapleWeight : 400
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
