import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

// Card thumbnails and legacy standalone covers are the two metadata URLs
// assigned directly to Chromium. The article media loader can read local
// bytes immediately and does not depend on this signal.
const Verified = createContext(true);

export function StartupMedia({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let active = true;
    void window.reader.whenLibraryReady().then(() => {
      if (active) setReady(true);
    }, () => { /* The host owns the startup error and shutdown. */ });
    return () => { active = false; };
  }, []);
  return <Verified.Provider value={ready}>{children}</Verified.Provider>;
}

export function MetadataImage({ src, ...props }: { src: string; className?: string; loading?: "lazy" }) {
  const ready = useContext(Verified);
  return <img {...props} src={ready || /^(data|blob):/i.test(src) ? src : undefined} alt="" />;
}
