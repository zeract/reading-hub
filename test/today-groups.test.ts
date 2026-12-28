import { describe, expect, it } from "vitest";
import { ReadingDatabase } from "../src/main/database";
import { parseEntryPageQuery } from "../src/main/ipc-validation";
import { firstEntryPageQuery } from "../src/renderer/entry-pagination";
import { entryQueryForLibrary } from "../src/renderer/library-view";
import type { Entry } from "../src/shared/types";

const today = new Date(2026, 10, 11, 10).getTime();
const range = entryQueryForLibrary("today", undefined, new Date(today));
const preview = firstEntryPageQuery(range);

function populate(db: ReadingDatabase, sizes: number[]) {
  return sizes.map((length, index) => {
    const source = db.createSource({ title: "Source " + index, url: "https://example.org/" + index, kind: "rss", pollingEnabled: true });
    const entries = Array.from({ length }, (_, row): Entry => {
      const id = index + "-" + row;
      const url = "https://example.org/" + id;
      return { id, url, canonicalUrl: url, sourceId: source.id, title: "Fixture " + id, read: false, favorite: false,
        createdAt: today, publishedAt: index % 2 ? undefined : today - index - Math.floor(row / 3) * 100,
        observedAt: today - row, contentHash: id };
    });
    db.saveEntries(entries);
    return source.id;
  });
}

describe("Today source previews", () => {
  it("pages complete groups and expands each in the same order as the full timeline without omissions or duplicates", () => {
    const db = new ReadingDatabase(":memory:");
    try {
      populate(db, [207, 4, 5, 6, 1, ...Array(23).fill(2)]);
      const all = db.listEntries(range);
      const sources = [...new Set(all.map(e => e.sourceId))];
      const groups: string[] = [], seen: string[] = [];
      let cursor;
      do {
        const page = db.listEntryPage(parseEntryPageQuery({ ...preview, cursor }));
        expect(page.entries.length).toBeLessThanOrEqual(100);
        for (const group of page.todayGroups!) {
          const { sourceId } = group;
          groups.push(sourceId);
          const expected = all.filter(entry => entry.sourceId === sourceId);
          const entries = page.entries.filter(entry => entry.sourceId === sourceId);
          expect(entries).toEqual(expected.slice(0, 5));
          expect(group.total).toBe(expected.length);
          let next = group.nextCursor;
          while (next) {
            const tail = db.listEntryPage(parseEntryPageQuery({ ...range, todayGroup: { sourceId }, pageSize: 100, cursor: next }));
            expect(tail.entries.length).toBeLessThanOrEqual(100);
            entries.push(...tail.entries);
            next = tail.nextCursor;
          }
          expect(entries).toEqual(expected);
          seen.push(...entries.map(entry => entry.id));
        }
        cursor = page.nextCursor;
      } while (cursor);
      expect(groups).toEqual(sources);
      expect(seen.sort()).toEqual(all.map(e => e.id).sort());
      expect(seen.length).toBe(db.getLibraryCounts(today).today);
    } finally { db.close(); }
  });

  it("keeps a low-volume source visible even when the first 100 posts have the same source, and search stays flat", () => {
    const db = new ReadingDatabase(":memory:");
    try {
      const [loud, quiet] = populate(db, [150, 1]);
      expect(db.listEntryPage(range).entries.every(entry => entry.sourceId === loud)).toBe(true);
      const grouped = db.listEntryPage(preview);
      expect(grouped.entries.map(entry => entry.sourceId)).toEqual([...Array(5).fill(loud), quiet]);
      expect(grouped.nextCursor).toBeUndefined();
      db.dismissEntry(grouped.entries[0].id);
      expect(db.listEntryPage(preview).todayGroups![0].total).toBe(149);
      for (const filter of [{ search: "Fixture" }, { sourceId: loud }]) {
        const page = db.listEntryPage(firstEntryPageQuery({ ...range, ...filter }));
        expect(page.todayGroups).toBeUndefined();
        expect(page.entries).toHaveLength(100);
      }
      expect(db.listEntryPage(firstEntryPageQuery(entryQueryForLibrary("today", undefined, new Date(today + 86400000))))).toEqual({
        entries: [], todayGroups: []
      });
    } finally { db.close(); }
  });

  it("includes all priority cards when the day fits, but never exceeds the requested budget", () => {
    const db = new ReadingDatabase(":memory:");
    try {
      const [first] = populate(db, [15, 9]);
      const query = { ...preview, todayAttention: { priority: [first], occasional: [] } };
      const full = db.listEntryPage({ ...query, pageSize: 24 });
      expect(full.entries).toHaveLength(20);
      expect(full.todayGroups![0].nextCursor).toBeUndefined();
      expect(full.todayGroups![1].nextCursor).toBeDefined();
      const bounded = db.listEntryPage({ ...query, pageSize: 10 });
      expect(bounded.entries).toHaveLength(10);
      expect(bounded.todayGroups![0].nextCursor).toBeDefined();
      expect(bounded.todayTotal).toBe(24);
    } finally { db.close(); }
  });

  it("projects attention before cursoring, without affecting collection, marks or explicit searches", () => {
    const db = new ReadingDatabase(":memory:");
    try {
      const ids = populate(db, [...Array(42).fill(6), 120]);
      const before = db.listEntries(range);
      const counts = db.getLibraryCounts(today);
      const priority = ids.slice(-1);
      const occasional = ids.slice(0, 21);
      const query = { ...preview, todayAttention: { priority, occasional } };
      const first = db.listEntryPage(parseEntryPageQuery(query));
      const second = db.listEntryPage(parseEntryPageQuery({ ...query, cursor: first.nextCursor }));
      const groups = [...first.todayGroups!, ...second.todayGroups!];
      const remaining = before.filter(e => !occasional.includes(e.sourceId));
      expect(groups.map(g => g.sourceId)).toEqual([...new Set(remaining.map(e => e.sourceId))]);
      expect(groups.filter(g => g.priority).map(g => g.sourceId)).toEqual(priority);
      expect(first.todayTotal).toBe(remaining.length);
      expect(second.todayTotal).toBe(first.todayTotal);
      expect(second.nextCursor).toBeUndefined();
      expect(db.listEntryPage({ ...query, todayGroup: { sourceId: occasional[0] } }).entries).toEqual([]);
      expect(db.listEntryPage({ ...preview, todayAttention: { priority: [], occasional: ids } })).toMatchObject({
        todayGroups: [], todayTotal: 0, entries: []
      });
      expect(db.listEntries({ ...range, search: "fixture" })).toEqual(before);
      expect(db.listEntries({ sourceId: occasional[0] })).toHaveLength(6);
      expect(db.getLibraryCounts(today)).toEqual(counts);
    } finally { db.close(); }
  });

  it.each([{ search: "term" }, { sourceId: "abc" }, { dismissed: true }, { read: false }, { collectedToday: false },
    { pageSize: 1 }, { todayGroup: "not-a-mode" }, { todayGroup: { sourceId: "" } }, { endAt: today + 2 * 86400000 },
    { todayAttention: { priority: ["abc"], occasional: ["abc"] } }, { todayAttention: { priority: [], occasional: [null] } },
    { todayAttention: { priority: "x" } }, { todayGroup: undefined, todayAttention: { priority: [], occasional: [] } }])(
    "does not allow a grouped query outside its contract %j", (extra) => {
      expect(() => parseEntryPageQuery({ ...preview, ...extra })).toThrow();
    }
  );
});
