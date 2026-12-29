// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLibraryData } from "../src/renderer/use-library-data";
import { saveSourceAttention } from "../src/renderer/source-attention";
import type { Entry, EntryPage, EntryPageQuery } from "../src/shared/types";

let library: ReturnType<typeof useLibraryData>;
let root: Root;
let container: HTMLDivElement;
let records: Entry[];
let listPage: ReturnType<typeof vi.fn>;
function Harness() { library = useLibraryData(); return null; }

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  records = Array.from({ length: 205 }, (_, index) => ({
    id: String(index), title: String(index), sourceId: "source", url: `https://example.com/${index}`,
    canonicalUrl: `https://example.com/${index}`, contentHash: String(index),
    read: false, favorite: false, createdAt: Date.now()
  }));
  listPage = vi.fn(async (query: EntryPageQuery): Promise<EntryPage> => {
    const filtered = records.filter(entry => (query.read === undefined || entry.read === query.read)
      && (query.favorite === undefined || entry.favorite === query.favorite));
    const start = query.cursor ? filtered.findIndex((entry) => entry.id === query.cursor!.id) + 1 : 0;
    const entries = filtered.slice(start, start + (query.pageSize ?? 100));
    const last = entries.at(-1);
    return { entries, nextCursor: last && start + entries.length < filtered.length
      ? { id: last.id, observedAt: last.createdAt, createdAt: last.createdAt } : undefined };
  });
  Object.defineProperty(window, "reader", { configurable: true, value: {
    getLibraryRevision: vi.fn(async () => 0),
    onLibraryChanged: vi.fn(() => () => undefined),
    listSources: vi.fn(async () => []),
    listEntryPage: listPage,
    getLibraryCounts: vi.fn(async () => ({ unread: 0, favorite: 0, today: 0 }))
  } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root.render(<Harness />); });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("library read-model", () => {
  it("absorbs only the acknowledged revision and preserves a newer notification while counts are pending", async () => {
    vi.useFakeTimers();
    let notify!: (revision: number) => void;
    vi.mocked(window.reader.onLibraryChanged).mockImplementation(listener => { notify = listener; return () => undefined; });
    await act(async () => library.selectSource("revision"));
    await act(async () => library.loadMoreEntries());
    listPage.mockClear();
    const commit = { entryId: records[0].id, field: "read" as const, value: true, revision: 1 };
    records[0] = { ...records[0], read: true };
    await act(async () => {
      notify(1);
      library.applyEntryState(commit.entryId, commit.field, true);
      await library.reload(commit);
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(listPage).not.toHaveBeenCalled();
    let finish!: () => void;
    vi.mocked(window.reader.getLibraryCounts).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ unread: 0, favorite: 1, today: 0 });
    }));
    let pending!: Promise<void>;
    await act(async () => {
      library.applyEntryState(commit.entryId, "favorite", true);
      pending = library.reload({ ...commit, field: "favorite", revision: 2 });
      notify(3);
      notify(2);
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(listPage).not.toHaveBeenCalled();
    vi.mocked(window.reader.getLibraryRevision).mockResolvedValue(3);
    records[0] = { ...records[0], favorite: true, title: "Synced" };
    await act(async () => { finish(); await pending; await vi.advanceTimersByTimeAsync(200); });
    expect(listPage).toHaveBeenCalledTimes(2);
    expect(library.entries[0]).toMatchObject({ title: "Synced", favorite: true, read: true });
  });

  it("uses the full loaded query for a revision gap or an insertion into favorites, and one row for a removal", async () => {
    records = records.map(entry => ({ ...entry, favorite: true }));
    await act(async () => library.selectLibrary("favorite"));
    await act(async () => library.loadMoreEntries());
    listPage.mockClear();
    const commit = { entryId: records[23].id, field: "favorite" as const, value: false, revision: 1 };
    records[23] = { ...records[23], favorite: false };
    await act(async () => {
      library.applyEntryState(commit.entryId, commit.field, false);
      await library.reload(commit);
    });
    expect(listPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ favorite: true, pageSize: 1, cursor: expect.objectContaining({ id: "199" }) }));
    expect(library.entries).toEqual(records.filter(entry => entry.favorite).slice(0, 200));
    listPage.mockClear();
    vi.mocked(window.reader.getLibraryRevision).mockResolvedValue(2);
    records[23] = { ...records[23], favorite: true };
    await act(async () => library.reload({ ...commit, value: true, revision: 2 }));
    expect(listPage).toHaveBeenCalledTimes(2);
    expect(library.entries).toEqual(records.slice(0, 200));
    listPage.mockClear();
    records.splice(80, 1);
    vi.mocked(window.reader.getLibraryRevision).mockResolvedValue(4);
    await act(async () => library.reload({ ...commit, field: "read", revision: 4 }));
    expect(listPage).toHaveBeenCalledTimes(2);
    expect(library.entries).toEqual(records.slice(0, 200));
  });

  it("retains committed flags after counts fail and cannot accept an old refill after navigation", async () => {
    const commit = { entryId: records[0].id, field: "read" as const, value: true, revision: 1 };
    vi.mocked(window.reader.getLibraryCounts).mockRejectedValueOnce(new Error("counts unavailable"));
    await act(async () => {
      library.applyEntryState(commit.entryId, commit.field, true);
      await expect(library.reload(commit)).rejects.toThrow("counts unavailable");
    });
    expect(library.entries[0].read).toBe(true);
    expect(library.libraryCountsStale).toBe(true);
    expect(library.entryLoadFailed).toBe(true);
    await act(async () => library.selectLibrary("unread"));
    expect(library.libraryCountsStale).toBe(false);
    let finish!: (value: EntryPage) => void;
    listPage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    let pending!: Promise<void>;
    await act(async () => {
      library.applyEntryState(commit.entryId, commit.field, true);
      pending = library.reload(commit);
    });
    await act(async () => library.selectSource("other"));
    const current = library.entries;
    await act(async () => { finish({ entries: [{ ...records[0], id: "obsolete" }] }); await pending; });
    expect(library.entries).toBe(current);
    expect(library.activeSourceId).toBe("other");
  });

  it("owns page failure without invalidating existing cards or counts and retries the same cursor", async () => {
    const before = library.entries;
    listPage.mockRejectedValueOnce(new Error("Next page unavailable"));
    await act(async () => library.loadMoreEntries());
    const failedQuery = listPage.mock.lastCall![0];
    expect(library.paginationError).toBe("Next page unavailable");
    expect(library.reloadError).toBeUndefined();
    expect(library.entryLoadFailed).toBe(false);
    expect(library.libraryCountsStale).toBe(false);
    expect(library.entries).toBe(before);
    expect(library.hasMoreEntries).toBe(true);
    expect(library.loadingMoreEntries).toBe(false);
    await act(async () => library.loadMoreEntries());
    expect(listPage.mock.lastCall![0]).toEqual(failedQuery);
    expect(library.entries).toHaveLength(200);
    expect(library.paginationError).toBeUndefined();
  });

  it.each(["refresh", "navigation"])("clears page failure after %s replaces its query result", async (action) => {
    listPage.mockRejectedValueOnce(new Error("Next page unavailable"));
    await act(async () => library.loadMoreEntries());
    expect(library.paginationError).toBe("Next page unavailable");
    await act(async () => action === "refresh" ? library.reload() : library.selectSource("other"));
    expect(library.paginationError).toBeUndefined();
  });

  // 7bb2474, bf9991c
  it.each(["refresh", "navigation", "search", "unmount"].flatMap(action => [true, false].map(fail => ({ action, fail }))))
  ("ignores a delayed page after $action (failure=$fail)", async ({ action, fail }) => {
    const page = Promise.withResolvers<EntryPage>();
    listPage.mockReturnValueOnce(page.promise);
    let loading!: Promise<void>;
    await act(async () => { loading = library.loadMoreEntries(); });
    await act(async () => {
      if (action === "refresh") await library.reload();
      else if (action === "navigation") library.selectSource("other");
      else if (action === "search") library.setEntrySearch("replacement");
      else root.render(null);
    });
    const previous = library.entries;
    await act(async () => {
      if (fail) page.reject(new Error("Obsolete page failure"));
      else page.resolve({ entries: records.slice(100) });
      await loading;
    });
    expect(library.entries).toBe(previous);
    expect(library.paginationError).toBeUndefined();
    expect(library.reloadError).toBeUndefined();
  });

  it("keeps failed counts stale through notice dismissal and retry until a successful read", async () => {
    expect(library.libraryCountsStale).toBe(false);
    listPage.mockRejectedValueOnce(new Error("List unavailable"));
    await act(async () => { await library.reload().catch(() => undefined); });
    expect(library.libraryCountsStale).toBe(true);
    await act(async () => library.clearReloadError());
    expect(library.libraryCountsStale).toBe(true);
    let finish!: (page: EntryPage) => void;
    listPage.mockImplementationOnce(() => new Promise<EntryPage>((resolve) => { finish = resolve; }));
    let retried!: Promise<void>;
    await act(async () => { retried = library.reload(); });
    expect(library.loadingEntries).toBe(true);
    expect(library.libraryCountsStale).toBe(true);
    await act(async () => { finish({ entries: records.slice(0, 100) }); await retried; });
    expect(library.libraryCountsStale).toBe(false);
  });

  it("retains a committed flag in visible cards when the following refresh fails", async () => {
    const original = library.entries;
    const apply = library.applyEntryState;
    listPage.mockRejectedValueOnce(new Error("List unavailable"));
    await act(async () => {
      library.applyEntryState(original[0].id, "favorite", true);
      await expect(library.reload()).rejects.toThrow("List unavailable");
    });
    expect(library.entries[0]).toEqual({ ...original[0], favorite: true });
    expect(library.entries[1]).toBe(original[1]);
    expect(original[0].favorite).toBe(false);
    expect(library.entryLoadFailed).toBe(true);
    expect(library.applyEntryState).toBe(apply);
  });

  it("merges independent committed fields and leaves absent or unchanged entries alone", async () => {
    const before = library.entries;
    await act(async () => {
      library.applyEntryState("missing", "read", true);
      library.applyEntryState(before[0].id, "favorite", false);
    });
    expect(library.entries).toBe(before);
    await act(async () => {
      library.applyEntryState(before[0].id, "read", true);
      library.applyEntryState(before[0].id, "favorite", true);
      library.applyEntryState(before[1].id, "favorite", true);
    });
    expect(library.entries[0]).toMatchObject({ read: true, favorite: true });
    expect(library.entries[1]).toMatchObject({ read: false, favorite: true });
    expect(library.entries[2]).toBe(before[2]);
  });

  it("rejects a pre-write list response and reconciles with the next successful read", async () => {
    let finishOld!: (page: EntryPage) => void;
    listPage.mockImplementationOnce(() => new Promise<EntryPage>((resolve) => { finishOld = resolve; }));
    await act(async () => { void library.reload(); });
    const oldEntries = library.entries;
    listPage.mockRejectedValueOnce(new Error("Temporary read failure"));
    await act(async () => {
      library.applyEntryState(oldEntries[0].id, "read", true);
      await library.reload().catch(() => undefined);
    });
    await act(async () => finishOld({ entries: oldEntries }));
    expect(library.entries[0].read).toBe(true);
    // A later authoritative read may contain changes made elsewhere; local
    // patches must not become a permanent overlay that hides them.
    await act(async () => library.reload());
    expect(library.entries[0].read).toBe(false);
    expect(library.entryLoadFailed).toBe(false);
  });

  it("keeps loading active until the current query finishes despite an older completion", async () => {
    let finishOld!: (page: EntryPage) => void;
    let finishCurrent!: (page: EntryPage) => void;
    listPage.mockImplementationOnce(() => new Promise<EntryPage>((resolve) => { finishOld = resolve; }));
    await act(async () => { void library.reload(); });
    expect(library.loadingEntries).toBe(true);
    listPage.mockImplementationOnce(() => new Promise<EntryPage>((resolve) => { finishCurrent = resolve; }));
    await act(async () => library.selectSource("next"));
    await act(async () => finishOld({ entries: [] }));
    expect(library.loadingEntries).toBe(true);
    await act(async () => finishCurrent({ entries: [] }));
    expect(library.loadingEntries).toBe(false);
  });
  // 2b65f10
  it.each(["current query", "中文", " a%_b "])("uses the current selection after navigating and searching %s", async text => {
    await act(async () => library.selectSource("previous"));
    const afterMutation = library.reload;
    await act(async () => library.selectSource("current"));
    await act(async () => library.setEntrySearch(text));
    await act(async () => afterMutation());
    expect(library.activeSourceId).toBe("current");
    expect(listPage.mock.lastCall?.[0]).toMatchObject({ sourceId: "current", search: text });
  });

  it("uses a navigation accepted earlier in the same batch for refresh", async () => {
    listPage.mockClear();
    await act(async () => { library.selectSource("next"); await library.reload(); });
    expect(listPage.mock.calls.every(([query]) => query.sourceId === "next")).toBe(true);
    expect(listPage.mock.lastCall?.[0]).toMatchObject({ sourceId: "next" });
  });

  it("applies a retained search callback to the current library view", async () => {
    const search = library.setEntrySearch;
    await act(async () => library.selectLibrary("favorite"));
    await act(async () => search("latest"));
    expect(library.libraryView).toBe("favorite");
    expect(listPage.mock.lastCall?.[0]).toMatchObject({ favorite: true, search: "latest" });
  });

  it("does not clear a different source when an older unsubscribe completes", async () => {
    await act(async () => library.selectSource("previous"));
    const clear = library.clearActiveSource;
    await act(async () => library.selectSource("current"));
    await act(async () => library.setEntrySearch("draft"));
    await act(async () => clear("previous"));
    expect(library.activeSourceId).toBe("current"); expect(library.entrySearch).toBe("draft");
    await act(async () => clear("current"));
    expect(library.activeSourceId).toBeUndefined(); expect(library.entrySearch).toBe("");
  });

  it("defaults to the local collection day and performs no idle full reload", async () => {
    expect(library.libraryView).toBe("today");
    expect(listPage.mock.lastCall?.[0]).toMatchObject({ collectedToday: true });
    vi.useFakeTimers();
    await act(async () => library.selectSource("for-timer"));
    listPage.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
    expect(listPage).not.toHaveBeenCalled();
  });

  it("coalesces mutation notifications and removes listeners when unmounted", async () => {
    vi.useFakeTimers();
    let notify!: (revision: number) => void;
    const unsubscribe = vi.fn();
    vi.mocked(window.reader.onLibraryChanged).mockImplementation((listener) => { notify = listener; return unsubscribe; });
    await act(async () => library.selectSource("notifications"));
    listPage.mockClear();
    await act(async () => { notify(1); notify(2); await vi.advanceTimersByTimeAsync(100); });
    expect(listPage).toHaveBeenCalledTimes(1);
    await act(async () => library.selectSource("next"));
    expect(unsubscribe).toHaveBeenCalled();
  });

  it("refreshes today's query boundary after midnight", async () => {
    await act(async () => library.selectLibrary("today"));
    const before = listPage.mock.lastCall![0];
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(before.endAt + 1));
    await act(async () => library.reload());
    expect(listPage.mock.lastCall?.[0].startAt).toBe(before.endAt);
  });

  it("does not apply an older refresh after navigating to another source", async () => {
    let resolve!: (page: EntryPage) => void;
    listPage.mockImplementationOnce(() => new Promise<EntryPage>((release) => { resolve = release; }));
    let refreshing!: Promise<void>;
    await act(async () => { refreshing = library.reload(); });
    await act(async () => library.selectSource("other"));
    await act(async () => { resolve({ entries: [{ ...records[0], id: "stale" }] }); await refreshing; });
    expect(library.activeSourceId).toBe("other");
    expect(library.entries.some((entry) => entry.id === "stale")).toBe(false);
  });

  it("revalidates loaded history so deleted and filtered cards do not reappear", async () => {
    await act(async () => library.selectLibrary("unread"));
    await act(async () => library.loadMoreEntries());
    expect(library.entries).toHaveLength(200);
    records = records.filter((entry) => entry.id !== "130");
    records = records.map((entry) => entry.id === "150" ? { ...entry, read: true } : entry);
    await act(async () => library.reload());
    expect(library.entries).toHaveLength(200);
    expect(library.entries.some((entry) => entry.id === "130" || entry.id === "150")).toBe(false);
    expect(library.entries.at(-1)?.id).toBe("201");
  });

  it("discards an older page request after an authoritative refresh", async () => {
    let resolve!: (page: EntryPage) => void;
    listPage.mockImplementationOnce(() => new Promise<EntryPage>((release) => { resolve = release; }));
    let loading!: Promise<void>;
    await act(async () => { loading = library.loadMoreEntries(); });
    records = records.filter((entry) => entry.id !== "150");
    await act(async () => library.reload());
    await act(async () => { resolve({ entries: [{ ...records[0], id: "150" }] }); await loading; });
    expect(library.entries.some((entry) => entry.id === "150")).toBe(false);
    expect(library.loadingMoreEntries).toBe(false);
  });

  it("retains visible cards and exposes a retryable reload error, then clears it on success", async () => {
    listPage.mockRejectedValueOnce(new Error("IPC temporarily unavailable"));
    await act(async () => { await expect(library.reload()).rejects.toThrow("IPC temporarily unavailable"); });
    expect(library.entries).toHaveLength(100);
    expect(library.reloadError).toBe("IPC temporarily unavailable");
    expect(library.loadingEntries).toBe(false);
    expect(library.entryLoadFailed).toBe(true);
    await act(async () => library.clearReloadError());
    expect(library.reloadError).toBeUndefined(); expect(library.entryLoadFailed).toBe(true);
    await act(async () => library.reload());
    expect(library.reloadError).toBeUndefined();
    expect(library.entryLoadFailed).toBe(false);
  });
});

it("does not reload the loaded range twice when an explicit reload already satisfies a notification",async()=>{
 vi.useFakeTimers();let notify!:(revision:number)=>void;
 vi.mocked(window.reader.onLibraryChanged).mockImplementation(listener=>{notify=listener;return ()=>undefined;});
 await act(async()=>library.selectSource("one-refresh"));
 await act(async()=>library.loadMoreEntries());await act(async()=>library.loadMoreEntries());
 vi.mocked(window.reader.getLibraryRevision).mockResolvedValue(1);listPage.mockClear();
 await act(async()=>{notify(1);await library.reload();await vi.advanceTimersByTimeAsync(300);});
 expect(listPage).toHaveBeenCalledTimes(3);expect(library.entries).toHaveLength(205);
});
it("retains a newer notification when an older poll response completes later",async()=>{
 vi.useFakeTimers();let notify!:(revision:number)=>void;
 vi.mocked(window.reader.onLibraryChanged).mockImplementation(listener=>{notify=listener;return ()=>undefined;});
 vi.mocked(window.reader.getLibraryRevision).mockResolvedValue(5);
 await act(async()=>library.selectSource("revision-order"));
 let finish!:(revision:number)=>void;
 vi.mocked(window.reader.getLibraryRevision).mockImplementationOnce(()=>new Promise(resolve=>finish=resolve));
 await act(async()=>{await vi.advanceTimersByTimeAsync(60_000);});
 listPage.mockClear();vi.mocked(window.reader.getLibraryRevision).mockResolvedValue(6);
 await act(async()=>{notify(6);finish(5);await vi.advanceTimersByTimeAsync(200);});
 expect(listPage).toHaveBeenCalledTimes(1);
});
it("refreshes again for a newer revision received during the current reload and can recover after failure",async()=>{
 vi.useFakeTimers();let notify!:(revision:number)=>void;
 vi.mocked(window.reader.onLibraryChanged).mockImplementation(listener=>{notify=listener;return ()=>undefined;});
 await act(async()=>library.selectSource("during-reload"));
 vi.mocked(window.reader.getLibraryRevision).mockResolvedValue(1);
 let finish!:(page:EntryPage)=>void;listPage.mockImplementationOnce(()=>new Promise(resolve=>finish=resolve));
 let pending!:Promise<void>;await act(async()=>{pending=library.reload();});
 await act(async()=>{notify(2);await vi.advanceTimersByTimeAsync(100);});
 vi.mocked(window.reader.getLibraryRevision).mockResolvedValue(2);listPage.mockClear();
 await act(async()=>{finish({entries:records.slice(0,100)});await pending;await vi.advanceTimersByTimeAsync(200);});
 expect(listPage).toHaveBeenCalledTimes(1);
 listPage.mockRejectedValueOnce(new Error("temporary"));vi.mocked(window.reader.getLibraryRevision).mockResolvedValue(3);
 await act(async()=>{notify(3);await vi.advanceTimersByTimeAsync(100);});expect(library.entryLoadFailed).toBe(true);
 await act(async()=>{notify(3);await vi.advanceTimersByTimeAsync(100);});expect(library.entryLoadFailed).toBe(false);
});

describe("Today source continuations", () => {
  function parts(sourceId: string, rows: Entry[]): EntryPage {
    const entries = rows.slice(0, 5);
    const last = entries.at(-1)!;
    return { entries, todayGroups: [{ sourceId, total: rows.length, ...(rows.length > 5 ? {
      nextCursor: { id: last.id, createdAt: last.createdAt, observedAt: last.createdAt }
    } : {}) }] };
  }

  async function grouped() {
    const other = { ...records[0], sourceId: "other", id: "other" };
    listPage.mockImplementation(async (query: EntryPageQuery) => {
      if (query.todayGroup === "preview") {
        if (query.todayAttention?.occasional.includes("source")) return { ...parts("other", [other]), todayTotal: 1 };
        const first = parts("source", records);
        if (query.todayAttention?.priority.includes("source")) first.todayGroups![0].priority = true;
        const second = parts("other", [other]);
        return { entries: [...first.entries, other], todayGroups: [...first.todayGroups!, ...second.todayGroups!] };
      }
      if (query.todayGroup?.sourceId === "source") {
        const start = records.findIndex(entry => entry.id === query.cursor?.id) + 1;
        const entries = records.slice(start, start + 100);
        const last = entries.at(-1)!;
        return { entries, nextCursor: start + entries.length < records.length
          ? { id: last.id, createdAt: last.createdAt, observedAt: last.createdAt } : undefined };
      }
      return { entries: records.filter(entry => entry.id === query.search) };
    });
    vi.mocked(window.reader.getLibraryCounts).mockImplementation(async () => ({ unread: 0, favorite: 0, today: records.length + 1 }));
    await act(async () => library.reload());
  }

  it("streams priority groups in bounded pages, resets a changed projection, and keeps search and unread independent", async () => {
    try {
      await grouped();
      saveSourceAttention("source", "priority");
      listPage.mockClear();
      await act(async () => library.reload());
      expect(library.entries).toHaveLength(206);
      expect(listPage.mock.calls.map(([query]) => query.cursor?.id)).toEqual([undefined, "4", "104"]);
      expect(library.today!.groups.get("source")).toMatchObject({ priority: true, hasMore: false });
      await act(async () => library.today!.toggle("source"));
      expect(library.entries).toHaveLength(206);
      saveSourceAttention("source", "occasional");
      await act(async () => library.reload());
      expect(library.entries.map(e => e.id)).toEqual(["other"]);
      expect(library.today!.total).toBe(1);
      await act(async () => library.setEntrySearch("34"));
      expect(library.entries[0].id).toBe("34");
      expect(listPage.mock.lastCall![0].todayAttention).toBeUndefined();
      await act(async () => library.selectLibrary("unread"));
      expect(listPage.mock.lastCall![0].todayAttention).toBeUndefined();
      saveSourceAttention("source", "normal");
      await act(async () => library.selectLibrary("today"));
      expect(library.entries).toHaveLength(6);
    } finally { localStorage.clear(); }
  });

  it.each([0, 1])("stops on a failed priority continuation after %i pages, even across a refresh", async pages => {
    try {
      await grouped();
      saveSourceAttention("source", "priority");
      const read = listPage.getMockImplementation()!;
      listPage.mockClear();
      for (let i = 0; i <= pages; i++) listPage.mockImplementationOnce(read);
      listPage.mockRejectedValueOnce(new Error("disk busy"));
      await act(async () => library.reload());
      expect(library.today!.groups.get("source")?.error).toBe("disk busy");
      expect(listPage).toHaveBeenCalledTimes(pages + 2);
      expect(library.entries).toHaveLength(6 + pages * 100);
      listPage.mockClear();
      records = records.slice(1); // The new preview and all subsequent cursors shifted.
      await act(async () => library.reload());
      expect(library.today!.groups.get("source")?.error).toBe("disk busy");
      expect(listPage).toHaveBeenCalledTimes(1 + pages);
      expect(library.entries).toHaveLength(6 + pages * 100);
      await act(async () => library.today!.loadMore("source"));
      expect(listPage.mock.calls[1 + pages][0].cursor.id).toBe(String(5 + 100 * pages));
      expect(library.entries).toHaveLength(205);
      expect(library.today!.groups.get("source")?.error).toBeUndefined();
    } finally { localStorage.clear(); }
  });

  it("rebuilds just the expanded depth against a fresh preview, preserves marks, and releases overflow on collapse", async () => {
    await grouped();
    expect(library.entries).toHaveLength(6);
    expect(library.today?.total).toBe(206);
    await act(async () => library.today!.toggle("source"));
    expect(library.entries).toHaveLength(106);
    expect(library.entries.at(-1)?.id).toBe("other");
    const id = "66";
    await act(async () => library.applyEntryState(id, "favorite", true));
    expect(library.entries.find(entry => entry.id === id)?.favorite).toBe(true);
    expect(library.today?.groups.get("source")).toMatchObject({ expanded: true, hasMore: true });
    records = records.filter(entry => entry.id !== "0" && entry.id !== "66");
    listPage.mockClear();
    await act(async () => library.reload());
    expect(listPage).toHaveBeenCalledTimes(2);
    expect(listPage.mock.lastCall?.[0].cursor.id).toBe("5");
    expect(library.entries).toHaveLength(106);
    expect(library.entries.some(entry => entry.id === id)).toBe(false);
    await act(async () => library.today!.loadMore("source"));
    expect(library.entries).toHaveLength(204);
    expect(library.today?.groups.get("source")?.hasMore).toBe(false);
    await act(async () => library.today!.toggle("source"));
    expect(library.entries.map(e => e.id)).toEqual(["1", "2", "3", "4", "5", "other"]);
  });

  it("keeps a retry scoped to its group and prevents late responses from undoing a collapse or replacing search", async () => {
    await grouped();
    listPage.mockRejectedValueOnce(new Error("storage unavailable"));
    await act(async () => library.today!.toggle("source"));
    expect(library.today?.groups.get("source")?.error).toBe("storage unavailable");
    expect(library.entries).toHaveLength(6);
    await act(async () => library.today!.loadMore("source"));
    expect(library.entries).toHaveLength(106);
    expect(library.today?.groups.get("source")?.error).toBeUndefined();
    for (const action of ["collapse", "search"]) {
      let finish!: (page: EntryPage) => void;
      listPage.mockImplementationOnce(() => new Promise<EntryPage>(resolve => { finish = resolve; }));
      let pending!: Promise<void> | undefined;
      await act(async () => { pending = library.today!.loadMore("source"); });
      await act(async () => action === "collapse" ? library.today!.toggle("source") : library.setEntrySearch("170"));
      await act(async () => { finish({ entries: [records[106]] }); await pending; });
      expect(library.entries.some(entry => entry.id === "106")).toBe(false);
      if (action === "collapse") await act(async () => library.today!.toggle("source"));
    }
    expect(library.today).toBeUndefined();
    expect(library.entries.map(e => e.id)).toEqual(["170"]);
  });

  it("drops expanded depths on the next local day", async () => {
    await grouped();
    const tomorrow = listPage.mock.lastCall![0].endAt;
    await act(async () => library.today!.toggle("source"));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(tomorrow + 1));
    await act(async () => library.reload());
    expect(library.today?.groups.get("source")?.expanded).toBe(false);
    expect(library.entries).toHaveLength(6);
  });
});
