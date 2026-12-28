import type { Entry, EntryListQuery, EntryPage, EntryPageCursor, EntryPageQuery, TodayGroup } from "../shared/types";

/** A small page keeps the three-column desktop layout responsive on large feeds. */
export const ENTRY_PAGE_SIZE = 100;

export function firstEntryPageQuery(query: EntryListQuery): EntryPageQuery {
  const overview = query.collectedToday && !query.sourceId && !query.search;
  return { ...query, ...(overview ? { todayGroup: "preview" } : {}), pageSize: ENTRY_PAGE_SIZE };
}

export function nextEntryPageQuery(query: EntryListQuery, cursor: EntryPageCursor): EntryPageQuery {
  return { ...firstEntryPageQuery(query), cursor };
}

/** Re-read the visible range through bounded IPC pages instead of retaining stale history. */
export async function readLoadedEntryPages(
  query: EntryListQuery,
  pageCount: number,
  readPage: (query: EntryPageQuery) => Promise<EntryPage>,
  isCurrent: () => boolean
): Promise<(EntryPage & { pageCount: number }) | undefined> {
  const pages: EntryPage[] = [];
  let cursor: EntryPageCursor | undefined;
  let loaded = 0;
  do {
    if (!isCurrent()) return undefined;
    const page = await readPage(cursor ? nextEntryPageQuery(query, cursor) : firstEntryPageQuery(query));
    if (!isCurrent()) return undefined;
    pages.push(page);
    cursor = page.nextCursor;
    loaded += 1;
  } while (cursor && loaded < pageCount);
  return { ...combineEntryPages(pages), pageCount: loaded };
}

/** Merge once per refresh. A source that moved between page reads must
 * not acquire two headers or reintroduce a stale preview after expansion. */
export function combineEntryPages(pages: EntryPage[]): EntryPage {
  const entries: Entry[] = [];
  const seen = new Set<string>();
  const groups = new Map<string, TodayGroup>();
  for (const page of pages) {
    for (const entry of page.entries) {
      if (seen.has(entry.id) || groups.has(entry.sourceId)) continue;
      seen.add(entry.id);
      entries.push(entry);
    }
    for (const group of page.todayGroups ?? []) {
      if (!groups.has(group.sourceId)) groups.set(group.sourceId, group);
    }
  }
  const todayTotal = pages[0]?.todayTotal;
  return { entries, nextCursor: pages.at(-1)?.nextCursor, ...(pages[0]?.todayGroups ? { todayGroups: [...groups.values()] } : {}),
    ...(todayTotal !== undefined ? { todayTotal } : {}) };
}

/**
 * Adjacent pages can overlap when content arrives between IPC requests.
 * Preserve their order and retain only one instance of each content card.
 */
export function mergeEntryPages(first: Entry[], second: Entry[]): Entry[] {
  return combineEntryPages([{ entries: first }, { entries: second }]).entries;
}
