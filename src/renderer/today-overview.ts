import { TODAY_PREVIEW_SIZE } from "../shared/today";
import type { EntryListQuery, EntryPage, EntryPageCursor } from "../shared/types";
import { ENTRY_PAGE_SIZE, mergeEntryPages } from "./entry-pagination";
import { errorMessage } from "./errors";

export interface TodayOverview {
  total: number;
  groups: Map<string, { total: number; priority?: boolean; expanded: boolean; hasMore: boolean; loading: boolean; error?: string }>;
  toggle(sourceId: string): void;
  loadMore(sourceId: string): void;
  selectSource(sourceId: string): void;
}

type Expansion = { pages: number; cursor?: EntryPageCursor; loading?: boolean; error?: string };
export type LibraryPage = EntryPage & { expanded?: Map<string, Expansion> };

export function overviewGroups(page: LibraryPage): TodayOverview["groups"] {
  const result: TodayOverview["groups"] = new Map();
  for (const { sourceId, total, priority } of page.todayGroups ?? []) {
    const state = page.expanded?.get(sourceId);
    result.set(sourceId, { total, priority, expanded: !!state, hasMore: !!state?.cursor, loading: !!state?.loading, error: state?.error });
  }
  return result;
}

function updateExpansion(page: LibraryPage, sourceId: string, state: Expansion): LibraryPage {
  const expanded = new Map(page.expanded);
  expanded.set(sourceId, state);
  return { ...page, expanded };
}

function collapse(page: LibraryPage, sourceId: string): LibraryPage {
  const expanded = new Map(page.expanded);
  expanded.delete(sourceId);
  let shown = 0;
  const entries = page.entries.filter(entry => entry.sourceId !== sourceId || ++shown <= TODAY_PREVIEW_SIZE);
  return { ...page, entries, expanded };
}

/** Expanding a group does not advance the outer page cursor. Commit against
 * the latest entries (marks or another group can change during the request). */
export async function changeTodayGroup(
  query: EntryListQuery, sourceId: string, toggle: boolean,
  read: () => LibraryPage, accept: (page: LibraryPage) => void
): Promise<void> {
  const page = read();
  const group = page.todayGroups?.find(item => item.sourceId === sourceId);
  if (!group?.nextCursor || (toggle && group.priority)) return;
  const current = page.expanded?.get(sourceId);
  if (toggle && current) return accept(collapse(page, sourceId));
  const cursor = current ? current.cursor : group.nextCursor;
  if (current?.loading || !cursor) return;
  const request = { cursor, pages: current?.pages ?? 0, loading: true };
  accept(updateExpansion(page, sourceId, request));
  try {
    const tail = await window.reader.listEntryPage({ ...query, todayGroup: { sourceId }, cursor, pageSize: ENTRY_PAGE_SIZE });
    const latest = read();
    if (latest.expanded?.get(sourceId) !== request) return;
    const start = latest.entries.findIndex(entry => entry.sourceId === sourceId);
    if (start < 0) return;
    let end = start + 1;
    while (latest.entries[end]?.sourceId === sourceId) end++;
    const entries = mergeEntryPages(latest.entries.slice(0, end), [...tail.entries, ...latest.entries.slice(end)]);
    accept(updateExpansion({ ...latest, entries }, sourceId, { cursor: tail.nextCursor, pages: request.pages + 1 }));
  } catch (error) {
    const latest = read();
    if (latest.expanded?.get(sourceId) !== request) return;
    accept(updateExpansion(latest, sourceId, { cursor, pages: request.pages, error: errorMessage(error) }));
  }
}

/** A refreshed preview invalidates old group cursors. Only re-read the
 * requested depths, sequentially, then publish the coherent list at once. */
export async function restoreTodayGroups(
  query: EntryListQuery, preview: EntryPage, previous: () => LibraryPage, isCurrent: () => boolean
): Promise<LibraryPage | undefined> {
  if (!preview.todayGroups) return preview;
  let next: LibraryPage = preview;
  const expanded = previous().expanded;
  if (!expanded?.size) return next;
  for (const [id, state] of expanded) {
    // Library notifications may refresh successful pages, but must not act
    // as an explicit retry for an automatically expanded source.
    const paused = state.error && preview.todayGroups.find(group => group.sourceId === id && group.priority)?.nextCursor;
    const pages = paused ? state.pages : Math.max(1, state.pages + Number(Boolean(state.loading)));
    for (let i = 0; i < pages && isCurrent(); i++) {
      await changeTodayGroup(query, id, false, () => next, page => { next = page; });
      const loaded = next.expanded?.get(id);
      if (!loaded?.cursor || loaded.error) break;
    }
    if (paused) {
      const loaded = next.expanded?.get(id) ?? { pages: 0, cursor: paused };
      if (loaded.cursor && !loaded.error) next = updateExpansion(next, id, { ...loaded, error: state.error });
    }
  }
  if (!isCurrent()) return;
  // A click may have changed the requested depths during the refresh.
  return previous().expanded === expanded ? next : restoreTodayGroups(query, preview, previous, isCurrent);
}
