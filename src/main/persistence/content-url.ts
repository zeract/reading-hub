import { canonicalizeContentUrl, isScourRssRedirectUrl, legacyTrackedContentUrl, legacyTrackedQueryKey } from "../../shared/url";

// A storage-only escape for a key already owned by another article. Never
// use it as a network address, a provider identity or a subscription key.
const OLD_COLLISION = "url-v2:";
const COLLISION = "url-v3:";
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
  if (row.canonical_url.startsWith(COLLISION)) return row.canonical_url.slice(COLLISION.length);
  const displaced = row.canonical_url.startsWith(OLD_COLLISION);
  const key = displaced ? row.canonical_url.slice(OLD_COLLISION.length) : row.canonical_url;
  // The old form serializer could even lose the entire query (e.g. ?utm_a&).
  if (!SLASH_PATH.test(key) && !row.original_url.includes("?")) return key;
  try {
    const original = canonicalizeContentUrl(row.original_url);
    if (original === key) return key;
    // A provider may deliberately use a different canonical URL. Require
    // the exact historical projection, including evidence of a tracker.
    const prior = legacyTrackedContentUrl(row.original_url);
    if (prior === key || (!displaced && legacyUrlKey(prior) === key)) return original;
  } catch { /* Unknown historical identities remain unchanged. */ }
  return key;
}

function queryCandidates(canonical: string): string[] {
  if (!canonical.includes("?")) return [canonical];
  const old = legacyTrackedQueryKey(canonical);
  return old === canonical ? [canonical] : [canonical, old];
}

/** V1 language keys also lost the route and one trailing slash. Never write
 * to either legacy namespace or trust a hit without checking the snapshot. */
export function legacyLanguageKeys(canonical: string, language: string): string[] {
  const addresses = queryCandidates(canonical);
  return [
    ...addresses.map(url => JSON.stringify([url, language, 2])),
    ...addresses.map(url => JSON.stringify([legacyUrlKey(url).split("#", 1)[0], language]))
  ];
}

/** A single form key can name many different URLs. Always check its owner.
 * V2 escapes were only written for slash collisions, after path normalization.
 * V3 is disjoint from both namespaces and remains reachable after deletion
 * of the previous occupant, including a displaced URL without a query. */
export function resolveArticleUrl<T extends Stored>(
  canonical: string, find: (key: string) => T | undefined,
  first?: (key: string, displaced: string) => T | undefined
) {
  const displacedKey = COLLISION + canonical;
  const direct = first ? first(canonical, displacedKey) : find(canonical) ?? find(displacedKey);
  if (direct) {
    if (articleUrlFromRow(direct) === canonical) return { key: direct.canonical_url, row: direct };
    const displaced = find(displacedKey);
    if (displaced) return { key: displacedKey, row: displaced };
  }
  if (canonical.includes("?") || SLASH_PATH.test(canonical)) {
    const candidates = new Set<string>();
    for (const address of queryCandidates(canonical)) {
      candidates.add(address);
      if (SLASH_PATH.test(address)) {
        candidates.add(legacyUrlKey(address));
        candidates.add(OLD_COLLISION + address);
      }
    }
    candidates.delete(canonical);
    for (const key of candidates) {
      const row = find(key);
      if (row && articleUrlFromRow(row) === canonical) return { key, row };
    }
  }
  return { key: direct ? displacedKey : canonical, row: undefined };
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
