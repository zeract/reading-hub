import { canonicalizeContentUrl, isScourRssRedirectUrl } from "../../shared/url";

// A storage-only escape for a key already owned by another article. Never
// use it as a network address, a provider identity or a subscription key.
const COLLISION = "url-v2:";
// Fast negative check for canonical HTTP(S) URLs. Ignore all query and route
// characters, which may themselves contain slash-terminated paths.
const SLASH_PATH = /^https?:\/\/[^?#]*\/(?:[?#]|$)/;
type Stored = { canonical_url: string; original_url: string };

/** Only for looking up old keys. Never use this projection to compare URLs. */
export function legacyUrlKey(canonical: string): string {
  if (!SLASH_PATH.test(canonical)) return canonical;
  const url = URL.parse(canonical);
  if (!url?.pathname.endsWith("//")) return canonical;
  url.pathname = url.pathname.slice(0, -1);
  return url.href;
}

export function articleUrlFromRow(row: Stored): string {
  const key = row.canonical_url;
  if (key.startsWith(COLLISION)) return key.slice(COLLISION.length);
  // A non-root historical key is shorter only if it still ends in '/'.
  if (!SLASH_PATH.test(key)) return key;
  try {
    const original = canonicalizeContentUrl(row.original_url);
    if (original !== key && legacyUrlKey(original) === key) return original;
  } catch { /* Unknown historical identities remain unchanged. */ }
  return key;
}

/** Resolve both reads and writes by indexed point lookups. A legacy key is
 * evidence only together with its original URL. The ordinary path stays at
 * one lookup and a displaced row remains reachable after its neighbor goes. */
export function resolveArticleUrl<T extends Stored>(canonical: string, find: (key: string) => T | undefined) {
  const direct = find(canonical);
  if (direct && articleUrlFromRow(direct) === canonical) return { key: canonical, row: direct };
  if (direct || SLASH_PATH.test(canonical)) {
    const old = legacyUrlKey(canonical);
    if (old !== canonical) {
      const legacy = find(old);
      if (legacy && articleUrlFromRow(legacy) === canonical) return { key: old, row: legacy };
    }
    const key = COLLISION + canonical;
    const row = find(key);
    if (row || direct) return { key, row };
  }
  return { key: canonical, row: undefined };
}

/** Preserve provider-defined identities, including the historic url: spelling. */
export function translateUrlIdentity(identity: string, from: string, to: string): string {
  if (from === to) return identity;
  if (identity === from) return to;
  return identity === "url:" + from ? "url:" + to : identity;
}

/** A stored key has already had its path normalized. A delivery-parameter
 * repair must never strip a second slash from either a card or its tombstone. */
export function withoutScourDeliveryQuery(key: string): string | undefined {
  const url = URL.parse(key);
  if (!url?.search || !isScourRssRedirectUrl(url)) return;
  url.search = "";
  return url.href;
}
