import { isRecruitmentUrl } from "../content-eligibility";
import { articleUrlFromRow, resolveArticleUrl, withoutScourDeliveryQuery } from "./content-url";
import { rekeyDismissedContent } from "./dismissed-content";
import type Database from "better-sqlite3";
import type { Source } from "../../shared/types";
import { canonicalizeContentUrl, isTaxonomyUrl, isZhihuBusinessPromotionUrl } from "../../shared/url";

type SqliteDatabase = Database.Database;

type RepairEntryRow = {
  id: string;
  source_id: string;
  canonical_url: string;
  original_url: string;
  title: string;
  author: string | null;
  published_at: number | null;
  summary: string | null;
  image_url: string | null;
  content_hash: string;
  is_read: number;
  is_favorite: number;
  created_at: number;
  ingestion_kind: "current" | "history";
  observed_at: number | null;
  provider_id: string | null;
  external_id: string | null;
  canonical_identity: string | null;
  provider_label: string | null;
};

type SourceEntryRow = Pick<RepairEntryRow, "id" | "source_id">;

/**
 * Removes content belonging to one source while preserving a shared content
 * row whenever another source still owns an origin.  All legacy repair tasks
 * use the same ownership-preserving primitive.
 */
export function removeEntriesForSourceOrigins(database: SqliteDatabase, sourceId: string, matches: SourceEntryRow[], preserveSaved = true): number {
  if (!matches.length) return 0;
  const protectedEntry = database.prepare(`SELECT id FROM entries WHERE id = ? AND (is_favorite = 1 OR EXISTS (SELECT 1 FROM dismissed_contents WHERE canonical_identity = COALESCE(entries.canonical_identity, entries.canonical_url)))`);
  let removed = 0;
  const alternate = database.prepare("SELECT source_id FROM entry_origins WHERE entry_id = ? AND source_id != ? ORDER BY observed_at ASC LIMIT 1");
  const assign = database.prepare("UPDATE entries SET source_id = ? WHERE id = ?");
  const removeOrigin = database.prepare("DELETE FROM entry_origins WHERE entry_id = ? AND source_id = ?");
  const removeContent = database.prepare("DELETE FROM entries WHERE id = ? AND NOT EXISTS (SELECT 1 FROM entry_origins WHERE entry_origins.entry_id = entries.id)");
  database.transaction(() => {
    for (const entry of matches) {
      if (preserveSaved && protectedEntry.get(entry.id)) continue;
      removed += 1;
      const fallback = alternate.get(entry.id, sourceId) as { source_id: string } | undefined;
      if (entry.source_id === sourceId && fallback) assign.run(fallback.source_id, entry.id);
      removeOrigin.run(entry.id, sourceId);
      removeContent.run(entry.id);
    }
  })();
  return removed;
}

export function deleteRecruitmentEntries(database: SqliteDatabase, sourceId: string): number {
  const candidates = database.prepare(`SELECT DISTINCT e.id, e.source_id, o.original_url FROM entries e
    JOIN entry_origins o ON o.entry_id = e.id WHERE o.source_id = ?`).all(sourceId) as Array<SourceEntryRow & { original_url: string }>;
  return removeEntriesForSourceOrigins(database, sourceId, candidates.filter((entry) => isRecruitmentUrl(entry.original_url)));
}

/** Only called after an automatic source has yielded a real multi-post list. */
export function deleteSupersededSourcePage(database: SqliteDatabase, source: Source): number {
  const identity = canonicalizeContentUrl(source.url);
  const candidates = database.prepare(`SELECT DISTINCT e.id, e.source_id, o.original_url FROM entries e
    JOIN entry_origins o ON o.entry_id = e.id WHERE o.source_id = ? AND e.title = ?`)
    .all(source.id, source.title) as Array<SourceEntryRow & { original_url: string }>;
  return removeEntriesForSourceOrigins(database, source.id, candidates.filter(entry => {
    try { return canonicalizeContentUrl(entry.original_url) === identity; }
    catch { return false; }
  }));
}

export function deleteTaxonomyEntries(database: SqliteDatabase, sourceId: string): number {
  // Do not encode taxonomy detection as broad SQL `LIKE '%/archives/%'`.
  // Scientific Spaces uses `/archives/<article-id>` for real posts, so that
  // legacy heuristic could erase valid content during a one-time cleanup.
  // This scan is deliberately source-scoped and runs only during migration;
  // use the same URL classifier as live generic extraction.
  const matches = (database
    .prepare("SELECT id, source_id, original_url FROM entries WHERE source_id = ?")
    .all(sourceId) as Array<SourceEntryRow & { original_url: string }>)
    .filter((entry) => isTaxonomyUrl(entry.original_url));
  return removeEntriesForSourceOrigins(database, sourceId, matches);
}

/** Removes legacy Zhihu ideas and bare question activity kept by older builds. */
export function deleteUnsupportedZhihuFollowEntries(database: SqliteDatabase, sourceId: string): number {
  const matches = database.prepare(`SELECT id, source_id FROM entries WHERE source_id = ? AND (
    original_url LIKE 'https://www.zhihu.com/pin/%' OR
    (original_url LIKE 'https://www.zhihu.com/question/%' AND original_url NOT LIKE '%/answer/%')
  )`).all(sourceId) as SourceEntryRow[];
  return removeEntriesForSourceOrigins(database, sourceId, matches);
}

/** Removes legacy sponsored Follow cards while retaining authored posts. */
export function deletePromotedZhihuFollowEntries(database: SqliteDatabase, sourceId: string): number {
  const candidates = database.prepare("SELECT id, source_id, original_url FROM entries WHERE source_id = ?")
    .all(sourceId) as Array<SourceEntryRow & { original_url: string }>;
  const matches = candidates.filter((entry) => isZhihuBusinessPromotionUrl(entry.original_url));
  return removeEntriesForSourceOrigins(database, sourceId, matches);
}

/**
 * Older builds treated per-delivery Scour redirect parameters as part of a
 * card URL. Merge only rows that resolve to the same RSS redirect wrapper;
 * read/favorite state and every source origin survive the consolidation.
 */
export function repairScourRedirectEntries(database: SqliteDatabase, sourceId: string): number {
  const sourceRows = database.prepare(`SELECT id, source_id, canonical_url, original_url, title, author, published_at, summary, image_url,
    content_hash, is_read, is_favorite, created_at, observed_at, provider_id, provider_label, external_id, canonical_identity, ingestion_kind
    FROM entries WHERE source_id = ?`).all(sourceId) as RepairEntryRow[];
  const findByCanonicalUrl = database.prepare(`SELECT id, source_id, canonical_url, original_url, title, author, published_at, summary, image_url,
    content_hash, is_read, is_favorite, created_at, observed_at, provider_id, provider_label, external_id, canonical_identity, ingestion_kind
    FROM entries WHERE canonical_url = ?`);
  const repairs = sourceRows.flatMap(row => {
    const key = withoutScourDeliveryQuery(row.canonical_url);
    if (!key) return [];
    const logical = articleUrlFromRow({ ...row, canonical_url: key });
    const resolved = resolveArticleUrl(logical, url => findByCanonicalUrl.get(url) as RepairEntryRow | undefined);
    return [{ row, canonicalUrl: resolved.key }];
  });
  if (!repairs.length) return 0;

  const groups = new Map<string, RepairEntryRow[]>();
  for (const repair of repairs) {
    const group = groups.get(repair.canonicalUrl) ?? [];
    group.push(repair.row);
    groups.set(repair.canonicalUrl, group);
  }
  const originsForEntry = database.prepare(`SELECT source_id, provider_id, provider_label, external_id, original_url, observed_at
    FROM entry_origins WHERE entry_id = ?`);
  const insertOrigin = database.prepare(`INSERT OR IGNORE INTO entry_origins
    (entry_id, source_id, provider_id, provider_label, external_id, original_url, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const facetsForOrigin = database.prepare(`SELECT facet_id FROM entry_origin_facets
    WHERE entry_id = ? AND source_id = ? AND provider_id = ? AND external_id = ?`);
  const insertOriginFacet = database.prepare(`INSERT OR IGNORE INTO entry_origin_facets
    (entry_id, source_id, provider_id, external_id, facet_id) VALUES (?, ?, ?, ?, ?)`);
  const deleteOrigins = database.prepare("DELETE FROM entry_origins WHERE entry_id = ?");
  const deleteEntry = database.prepare("DELETE FROM entries WHERE id = ?");
  const updateWinner = database.prepare(`UPDATE entries SET canonical_url = ?, canonical_identity = ?,
    is_read = ?, is_favorite = ?, author = ?, published_at = ?, summary = ?, image_url = ?, created_at = ?, observed_at = ?, ingestion_kind = ? WHERE id = ?`);
  const originOwner = database.prepare("SELECT source_id FROM entry_origins WHERE entry_id = ? ORDER BY observed_at ASC LIMIT 1");
  const updateOwner = database.prepare("UPDATE entries SET source_id = ? WHERE id = ?");

  database.transaction(() => {
    for (const [canonicalUrl, candidates] of groups) {
      const existing = findByCanonicalUrl.get(canonicalUrl) as RepairEntryRow | undefined;
      const rows = existing && !candidates.some((candidate) => candidate.id === existing.id)
        ? [...candidates, existing]
        : candidates;
      const winner = choosePreferredEntry(rows);
      const losers = rows.filter((row) => row.id !== winner.id);
      for (const loser of losers) {
        for (const origin of originsForEntry.all(loser.id) as Array<{ source_id: string; provider_id: string; provider_label: string | null; external_id: string; original_url: string; observed_at: number }>) {
          insertOrigin.run(winner.id, origin.source_id, origin.provider_id, origin.provider_label, origin.external_id, origin.original_url, origin.observed_at);
          for (const facet of facetsForOrigin.all(loser.id, origin.source_id, origin.provider_id, origin.external_id) as Array<{ facet_id: string }>) {
            insertOriginFacet.run(winner.id, origin.source_id, origin.provider_id, origin.external_id, facet.facet_id);
          }
        }
        deleteOrigins.run(loser.id);
        deleteEntry.run(loser.id);
      }
      const state = mergeEntryState(rows, winner);
      updateWinner.run(canonicalUrl, canonicalUrl, state.read, state.favorite, state.author, state.publishedAt, state.summary, state.imageUrl, state.createdAt, state.observedAt, state.ingestionKind, winner.id);
      rekeyDismissedContent(database, rows.flatMap((row) => [row.canonical_identity ?? row.canonical_url, row.canonical_url]), canonicalUrl);
      const owner = originOwner.get(winner.id) as { source_id: string } | undefined;
      if (owner) updateOwner.run(owner.source_id, winner.id);
    }
  })();
  return repairs.length;
}

/** Repairs legacy generic cards whose article link was saved as the source homepage. */
export function repairGenericHomepageEntryUrls(database: SqliteDatabase, source: Source): number {
  if (source.kind !== "generic") return 0;
  let sourceUrl: URL;
  try {
    sourceUrl = new URL(canonicalizeContentUrl(source.url));
  } catch {
    return 0;
  }
  const candidates = database.prepare(`SELECT id, canonical_url, original_url, canonical_identity FROM entries WHERE source_id = ?`)
    .all(source.id) as Array<Pick<RepairEntryRow, "id" | "canonical_url" | "original_url" | "canonical_identity">>;
  const updateEntry = database.prepare("UPDATE entries SET canonical_url = ?, original_url = ?, canonical_identity = ? WHERE id = ?");
  const updateOrigin = database.prepare("UPDATE entry_origins SET original_url = ? WHERE entry_id = ? AND source_id = ?");
  const find = database.prepare<[string, string], Pick<RepairEntryRow, "canonical_url" | "original_url">>(
    "SELECT canonical_url, original_url FROM entries WHERE canonical_url = ? AND id != ?");
  const usedCanonicalUrls = new Set<string>();
  const repairs = candidates.flatMap((entry) => {
    if (!entry.canonical_identity || entry.canonical_identity === entry.canonical_url) return [];
    try {
      const cardUrl = new URL(articleUrlFromRow(entry));
      const target = canonicalizeContentUrl(entry.canonical_identity);
      const targetUrl = new URL(target);
      const isSourceHomepage = cardUrl.origin === sourceUrl.origin && cardUrl.pathname === sourceUrl.pathname;
      if (!isSourceHomepage || targetUrl.origin !== sourceUrl.origin || target === sourceUrl.toString() || usedCanonicalUrls.has(target)) return [];
      const resolved = resolveArticleUrl(target, key => find.get(key, entry.id));
      if (resolved.row || resolved.key !== target) return [];
      usedCanonicalUrls.add(target);
      return [{ id: entry.id, target, previous: [entry.canonical_identity, entry.canonical_url] }];
    } catch {
      return [];
    }
  });
  if (!repairs.length) return 0;
  database.transaction(() => {
    for (const repair of repairs) {
      updateEntry.run(repair.target, repair.target, repair.target, repair.id);
      updateOrigin.run(repair.target, repair.id, source.id);
      rekeyDismissedContent(database, repair.previous, repair.target);
    }
  })();
  return repairs.length;
}

function choosePreferredEntry(entries: RepairEntryRow[]): RepairEntryRow {
  // State has explicit precedence. Adding epoch milliseconds to quality scores
  // let a newer observation overwhelm even a saved or previously read card.
  return [...entries].sort((left, right) =>
    right.is_favorite - left.is_favorite
    || right.is_read - left.is_read
    || Number(Boolean(right.published_at)) - Number(Boolean(left.published_at))
    || (right.summary?.length ?? 0) - (left.summary?.length ?? 0)
    || Number(Boolean(right.image_url)) - Number(Boolean(left.image_url))
    || (right.observed_at ?? right.created_at) - (left.observed_at ?? left.created_at)
    || left.id.localeCompare(right.id)
  )[0]!;
}

function mergeEntryState(entries: RepairEntryRow[], preferred: RepairEntryRow): {
  read: number;
  favorite: number;
  author: string | null;
  publishedAt: number | null;
  summary: string | null;
  imageUrl: string | null;
  createdAt: number;
  observedAt: number;
  ingestionKind: "current" | "history";
} {
  const earliest = [...entries].sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))[0]!;
  const first = <T>(value: (entry: RepairEntryRow) => T | null | undefined): T | null => entries.map(value).find((item): item is T => item !== null && item !== undefined) ?? null;
  const longest = (value: (entry: RepairEntryRow) => string | null): string | null => entries
    .map(value)
    .filter((item): item is string => Boolean(item))
    .sort((left, right) => right.length - left.length)[0] ?? null;
  return {
    read: Number(entries.some((entry) => Boolean(entry.is_read))),
    favorite: Number(entries.some((entry) => Boolean(entry.is_favorite))),
    author: preferred.author ?? first((entry) => entry.author),
    publishedAt: preferred.published_at ?? first((entry) => entry.published_at),
    summary: longest((entry) => entry.summary),
    imageUrl: preferred.image_url ?? first((entry) => entry.image_url),
    createdAt: Math.min(...entries.map((entry) => entry.created_at)),
    ingestionKind: earliest.ingestion_kind,
    observedAt: Math.min(...entries.map((entry) => entry.observed_at ?? entry.created_at))
  };
}
