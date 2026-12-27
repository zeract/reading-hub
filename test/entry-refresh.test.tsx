// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ReadingDatabase } from "../src/main/database";
import { useEntryMutations } from "../src/renderer/use-entry-mutations";
import { useLibraryData } from "../src/renderer/use-library-data";
import type { EntryPageQuery } from "../src/shared/types";

it("bounds state refresh on a deep timeline and fills an unread vacancy without re-reading history", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const db = new ReadingDatabase(":memory:");
  const root = createRoot(document.createElement("div"));
  try {
    const source = db.createSource({ url: "https://example.org/feed", title: "Fixture", kind: "rss", pollingEnabled: true });
    const now = Date.now();
    db.saveEntries(Array.from({ length: 4001 }, (_, i) => ({
      id: String(i), title: "Card " + i, url: "https://example.org/" + i, canonicalUrl: "https://example.org/" + i,
      contentHash: String(i), sourceId: source.id, read: false, favorite: false, createdAt: now, publishedAt: now - i
    })));
    let pages = 0, rows = 0, sources = 0, counts = 0, revisions = 0;
    vi.stubGlobal("reader", {
      listSources: async () => { sources++; return db.listSources(); },
      getLibraryCounts: async () => { counts++; return db.getLibraryCounts(); },
      getLibraryRevision: async () => { revisions++; return db.getLibraryRevision(); },
      onLibraryChanged: db.onLibraryChanged.bind(db),
      listEntryPage: async (query: EntryPageQuery) => {
        pages++;
        const page = db.listEntryPage(query);
        rows += page.entries.length;
        return structuredClone(page);
      },
      markRead: (id: string, value: boolean) => db.write("markRead", id, value),
      markFavorite: (id: string, value: boolean) => db.write("markFavorite", id, value)
    });
    let library!: ReturnType<typeof useLibraryData>;
    let actions!: ReturnType<typeof useEntryMutations>;
    function Harness() {
      library = useLibraryData();
      actions = useEntryMutations({ onCommitted: library.applyEntryState, reload: library.reload, createErrorReporter: () => () => {} });
      return null;
    }
    await act(async () => root.render(<Harness />));
    await act(async () => library.selectLibrary("unread"));
    for (let i = 1; i < 40; i++) await act(async () => library.loadMoreEntries());
    expect(library.entries).toHaveLength(4000);
    const last = library.entries.at(-1)!;
    const first = library.entries[0];
    pages = rows = sources = counts = revisions = 0;
    for (let i = 0; i < 7; i++) {
      await act(async () => { await actions.updateEntry(last, "favorite", i % 2 === 0); });
    }
    expect({ pages, rows, sources, counts, revisions }).toEqual({ pages: 0, rows: 0, sources: 0, counts: 7, revisions: 0 });
    expect(library.libraryCounts.favorite).toBe(1);
    expect(library.entries.at(-1)?.favorite).toBe(true);
    pages = rows = sources = counts = revisions = 0;
    await act(async () => { await actions.updateEntry(last, "read", true); });
    expect(library.entries).toEqual(db.listEntries({ read: false, limit: 4000 }));
    expect(library.hasMoreEntries).toBe(false);
    expect(library.libraryCounts).toMatchObject({ unread: 4000, favorite: 1 });
    expect({ pages, rows, sources, counts, revisions }).toEqual({ pages: 1, rows: 1, sources: 0, counts: 1, revisions: 0 });
    expect(library.entries[0]).toBe(first);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    db.close();
  }
});
