import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EntryListQuery, LibraryCounts, Source } from "../shared/types";
import { changeTodayGroup, overviewGroups, restoreTodayGroups, type LibraryPage } from "./today-overview";
import { ENTRY_PAGE_SIZE, combineEntryPages, mergeEntryPages, nextEntryPageQuery, readLoadedEntryPages } from "./entry-pagination";
import { errorMessage } from "./errors";
import { entryQueryForLibrary, type LibraryView } from "./library-view";
import { groupSources } from "./source-groups";
import { todayAttention } from "./source-attention";
import { isSameLibrarySelection, type LibrarySelection } from "./source-selection";
import type { EntryCommit } from "./use-entry-mutations";

const EMPTY_LIBRARY_COUNTS: LibraryCounts = { unread: 0, favorite: 0, today: 0 };

/**
 * Keeps the read-model and navigation query in one place. The app shell owns
 * workflow state (dialogs, notices and the selected reader entry), while this
 * hook guarantees that out-of-order IPC results cannot replace newer results.
 */
export function useLibraryData() {
  const [sources, setSources] = useState<Source[]>([]);
  const [page, setPage] = useState<LibraryPage>({ entries: [] });
  const { entries, nextCursor: nextEntryCursor } = page;
  // Keep the accepted rows and keyset cursor together. A retained write
  // callback can finish before React has rendered the preceding commit.
  const accepted = useRef(page);
  const accept = useCallback((next: LibraryPage) => {
    accepted.current = next;
    setPage(next);
  }, []);
  const [libraryCounts, setLibraryCounts] = useState<LibraryCounts>(EMPTY_LIBRARY_COUNTS);
  const [libraryCountsStale, setLibraryCountsStale] = useState(true);
  const [loadingMoreEntries, setLoadingMoreEntries] = useState(false);
  const [reloadError, setReloadError] = useState<string>();
  const [paginationError, setPaginationError] = useState<string>();
  const [entryLoadState, setEntryLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [selection, setSelection] = useState<LibrarySelection>({ view: "today", search: "" });
  const { sourceId: activeSourceId, view: libraryView, search: entrySearch } = selection;
  // Navigation owns one complete query scope. Keep its accepted value
  // available before React renders so retained callbacks cannot reload an
  // obsolete source, filter, or search after an asynchronous mutation.
  const currentSelection = useRef(selection);
  const reloadSequence = useRef(0);
  const pageGeneration = useRef(0);
  const loadedPageCount = useRef(1);
  const loadedQuery = useRef<EntryListQuery | undefined>(undefined);
  const loadingMore = useRef(false);
  const reloading = useRef(false);
  const lastRevision = useRef<number | undefined>(undefined);

  // Called only after a successful write, before reload invalidates in-flight
  // reads. Keep visible cards current even if that follow-up read fails.
  const applyEntryState = useCallback((entryId: string, field: "read" | "favorite", value: boolean) => {
    const { entries } = accepted.current;
    const index = entries.findIndex((entry) => entry.id === entryId);
    if (index < 0 || entries[index][field] === value) return;
    const next = [...entries];
    next[index] = { ...entries[index], [field]: value };
    accept({ ...accepted.current, entries: next });
  }, [accept]);

  const reload = useCallback(async (commit?: EntryCommit) => {
    const sequence = ++reloadSequence.current;
    const generation = ++pageGeneration.current;
    const isCurrent = () => sequence === reloadSequence.current && generation === pageGeneration.current;
    // Recompute today's range on refresh, including when the app stays open overnight.
    const current = currentSelection.current;
    const query = entryQueryForLibrary(current.view, current.sourceId, new Date(), current.search);
    if (query.collectedToday && !query.sourceId && !query.search) {
      const choices = todayAttention();
      if (choices) query.todayAttention = choices;
    }
    const sameQuery = JSON.stringify(query) === JSON.stringify(loadedQuery.current);
    const pageCount = sameQuery ? loadedPageCount.current : 1;
    // Only a contiguous single flag change can reuse the loaded prefix.
    // Entering a filter may insert anywhere in the sort order. Gaps, concurrent
    // reads and changed scopes also need the authoritative paginated snapshot.
    const incremental = commit && sameQuery && !reloading.current && !loadingMore.current
      && lastRevision.current !== undefined && commit.revision === lastRevision.current + 1
      && query[commit.field] !== commit.value;
    reloading.current = true;
    setEntryLoadState("loading");
    loadingMore.current = false;
    setLoadingMoreEntries(false);
    try {
      if (incremental) {
        const { entries, nextCursor } = accepted.current;
        const remove = query[commit.field] !== undefined && entries.some(entry => entry.id === commit.entryId);
        // A keyset cursor remains valid even if its row just left the filter.
        const [counts, tail] = await Promise.all([
          window.reader.getLibraryCounts(),
          remove && nextCursor ? window.reader.listEntryPage({ ...query, cursor: nextCursor, pageSize: 1 }) : undefined
        ]);
        if (!isCurrent()) return;
        if (remove) {
          const remaining = entries.filter(entry => entry.id !== commit.entryId);
          const next = tail ? mergeEntryPages(remaining, tail.entries) : remaining;
          loadedPageCount.current = Math.max(1, Math.ceil(next.length / ENTRY_PAGE_SIZE));
          accept({ entries: next, nextCursor: tail?.nextCursor });
          setPaginationError(undefined);
        }
        lastRevision.current = commit.revision;
        setLibraryCounts(counts);
        setEntryLoadState("ready");
        return;
      }
      const revision = await window.reader.getLibraryRevision?.();
      if (!isCurrent()) return;
      const [nextSources, nextPage, nextLibraryCounts] = await Promise.all([
        window.reader.listSources(),
        readLoadedEntryPages(query, pageCount, (page) => window.reader.listEntryPage(page), isCurrent),
        window.reader.getLibraryCounts()
      ]);
      if (!isCurrent() || !nextPage) return;
      const refreshed = await restoreTodayGroups(query, nextPage, () => sameQuery ? accepted.current : nextPage, isCurrent);
      if (!isCurrent() || !refreshed) return;
      lastRevision.current = revision;
      loadedPageCount.current = nextPage.pageCount;
      loadedQuery.current = query;
      setSources(nextSources);
      accept(refreshed);
      setLibraryCounts(nextLibraryCounts);
      setLibraryCountsStale(false);
      setReloadError(undefined);
      setPaginationError(undefined);
      setEntryLoadState("ready");
    } catch (error) {
      if (!isCurrent()) return;
      lastRevision.current = undefined;
      setReloadError(errorMessage(error));
      setLibraryCountsStale(true);
      setEntryLoadState("error");
      throw error;
    } finally {
      if (isCurrent()) reloading.current = false;
    }
  }, [accept]);

  useEffect(() => {
    // reload owns the visible error state; unattended ticks must not reject globally.
    void reload().catch(() => undefined);
    let active = true;
    let targetRevision: number | undefined;
    let refreshBoundary = false;
    let changeTimer: number | undefined;
    const refreshChanged = () => {
      if (!active) return;
      changeTimer = undefined;
      if (reloading.current || loadingMore.current) { changeTimer = window.setTimeout(refreshChanged, 150); return; }
      // A successful explicit reload may already have satisfied this notification.
      if (refreshBoundary || targetRevision !== undefined && (lastRevision.current === undefined || targetRevision > lastRevision.current)) {
        refreshBoundary = false; targetRevision = undefined; void reload().catch(() => undefined);
      } else targetRevision = undefined;
    };
    const unsubscribe = window.reader.onLibraryChanged?.((revision) => {
      if (lastRevision.current !== undefined && revision <= lastRevision.current) return;
      targetRevision = Math.max(targetRevision ?? revision, revision);
      if (changeTimer === undefined) changeTimer = window.setTimeout(refreshChanged, 100);
    });
    const timer = window.setInterval(() => {
      if (reloading.current || loadingMore.current) return;
      void Promise.resolve(window.reader.getLibraryRevision?.()).then((revision) => {
        if (!active) return;
        const midnightChanged = libraryView === "today" && loadedQuery.current?.endAt !== undefined && Date.now() >= loadedQuery.current.endAt;
        if (revision !== lastRevision.current || midnightChanged || lastRevision.current === undefined) {
          if (revision !== undefined) targetRevision = Math.max(targetRevision ?? revision, revision);
          refreshBoundary ||= midnightChanged || revision === undefined; refreshChanged();
        }
      }).catch(() => undefined);
    }, 60_000);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.clearTimeout(changeTimer);
      unsubscribe?.();
      reloadSequence.current += 1;
      pageGeneration.current += 1;
    };
  }, [reload, selection]);

  const resetEntryPages = useCallback(() => {
    pageGeneration.current += 1;
    loadedPageCount.current = 1;
    loadedQuery.current = undefined;
    reloading.current = false;
    loadingMore.current = false;
    setLoadingMoreEntries(false);
    accept({ entries: [] });
    setEntryLoadState("loading");
    setReloadError(undefined);
    setPaginationError(undefined);
  }, [accept]);

  const navigateLibrary = useCallback((requested: LibrarySelection) => {
    const current = currentSelection.current;
    if (isSameLibrarySelection(current, requested)) {
      // A repeated click leaves React state unchanged, so the query effect
      // will not run. Keep the current list visible while its refresh starts.
      void reload().catch(() => undefined);
      return;
    }
    currentSelection.current = requested;
    resetEntryPages();
    setSelection(requested);
  }, [reload, resetEntryPages]);

  const selectSource = useCallback((sourceId?: string) => {
    navigateLibrary({ view: "all", sourceId, search: "" });
  }, [navigateLibrary]);

  const selectLibrary = useCallback((view: LibraryView) => {
    navigateLibrary({ view, sourceId: undefined, search: "" });
  }, [navigateLibrary]);

  const setEntrySearch = useCallback((search: string) => {
    const current = currentSelection.current;
    if (search === current.search) return;
    navigateLibrary({ ...current, search });
  }, [navigateLibrary]);

  const loadMoreEntries = useCallback(async () => {
    const cursor = accepted.current.nextCursor;
    const query = loadedQuery.current;
    if (!cursor || !query || loadingMore.current || reloading.current) return;
    const generation = pageGeneration.current;
    loadingMore.current = true;
    setLoadingMoreEntries(true);
    try {
      const nextPage = await window.reader.listEntryPage(nextEntryPageQuery(query, cursor));
      if (generation !== pageGeneration.current) return;
      accept({ ...combineEntryPages([accepted.current, nextPage]), expanded: accepted.current.expanded });
      loadedPageCount.current += 1;
      setPaginationError(undefined);
    } catch (error) {
      // A failed next page leaves the loaded snapshot and cursor intact.
      // Its error belongs to this query, never to a global mutation notice.
      if (generation === pageGeneration.current) setPaginationError(errorMessage(error));
    } finally {
      if (generation === pageGeneration.current) {
        loadingMore.current = false;
        setLoadingMoreEntries(false);
      }
    }
  }, [accept]);

  const clearActiveSource = useCallback((sourceId: string) => {
    const current = currentSelection.current;
    if (current.sourceId !== sourceId) return;
    navigateLibrary({ view: current.view, sourceId: undefined, search: "" });
  }, [navigateLibrary]);

  const changeGroup = useCallback((id: string, toggle: boolean) => {
    const query = loadedQuery.current;
    if (!query?.collectedToday || !accepted.current.todayGroups) return;
    return changeTodayGroup(query, id, toggle, () => accepted.current, accept);
  }, [accept]);
  // Show the preview immediately. Continue priority sources one bounded
  // local page at a time, including groups reached by outer pagination.
  useEffect(() => {
    if (entryLoadState !== "ready" || !page.todayGroups || page !== accepted.current) return;
    for (const group of page.todayGroups) {
      if (!group.priority || !group.nextCursor) continue;
      const state = page.expanded?.get(group.sourceId);
      if (state?.loading) return;
      if (state && (!state.cursor || state.error)) continue;
      void changeGroup(group.sourceId, false);
      return;
    }
  }, [page, entryLoadState, changeGroup]);

  const today = useMemo(() => page.todayGroups ? {
    total: page.todayTotal ?? libraryCounts.today,
    groups: overviewGroups(page),
    toggle: (id: string) => changeGroup(id, true),
    loadMore: (id: string) => changeGroup(id, false)
  } : undefined, [page, libraryCounts.today, changeGroup]);

  const sourceById = useMemo(() => new Map(sources.map((source) => [source.id, source])), [sources]);
  const activeSource = activeSourceId ? sourceById.get(activeSourceId) : undefined;
  const sourceGroups = useMemo(() => groupSources(sources), [sources]);

  return {
    sources,
    today,
    entries,
    hasMoreEntries: Boolean(nextEntryCursor),
    loadingMoreEntries,
    loadingEntries: entryLoadState === "loading",
    entryLoadFailed: entryLoadState === "error",
    reloadError,
    paginationError,
    clearReloadError: () => setReloadError(undefined),
    libraryCounts,
    libraryCountsStale,
    activeSourceId,
    libraryView,
    entrySearch,
    sourceById,
    activeSource,
    sourceGroups,
    applyEntryState,
    reload,
    loadMoreEntries,
    selectSource,
    selectLibrary,
    setEntrySearch,
    clearActiveSource
  };
}
