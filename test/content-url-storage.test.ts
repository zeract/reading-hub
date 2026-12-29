import Sqlite from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { withArticleDocument } from "../src/main/article-document";
import { contentNormalizer } from "../src/main/content-normalizer";
import { ReadingDatabase } from "../src/main/database";

const host = "https://example.org";
const source = (title: string) => ({ title, url: host + "/feed/" + title, kind: "rss" as const, pollingEnabled: true });
const legacy = [["/a", "/a"], ["/a//", "/a/"], ["/a///", "/a//"]].map(([path, key], i) => ({
  id: "old-" + i, url: host + path, key: host + key, read: i !== 0, favorite: i !== 1,
  publishedAt: Date.UTC(2024, 0, 1 + i), createdAt: Date.UTC(2025, 0, 1 + i)
}));

function openLibrary<T>(file: string, run: (db: ReadingDatabase) => T): T {
  const db = new ReadingDatabase(file);
  try { return run(db); } finally { db.close(); }
}

function seedLegacy(file: string, hidden: number | undefined, rows = legacy) {
  const sources = openLibrary(file, db => {
    const owner = db.createSource(source("original")), other = db.createSource(source("shared"));
    for (const row of rows) {
      const seed = contentNormalizer.normalize({ title: row.id, url: host + "/seed/" + row.id }, owner);
      db.saveEntries([{ ...seed, id: row.id, publishedAt: row.publishedAt, createdAt: row.createdAt }]);
      db.markRead(row.id, row.read);
      db.markFavorite(row.id, row.favorite);
      db.articles.save(row.id, withArticleDocument({
        entryId: row.id, url: row.url, title: row.id, renderProfile: "standard", contentHtml: "<p>Body " + row.id + "</p>"
      }));
    }
    return { owner, other };
  });
  // The current writer must never construct the historical keys under test.
  const raw = new Sqlite(file);
  try {
    const card = raw.prepare("UPDATE entries SET original_url=?, canonical_url=?, canonical_identity=? WHERE id=?");
    const origin = raw.prepare("UPDATE entry_origins SET original_url=? WHERE entry_id=?");
    for (const row of rows) {
      card.run(row.url, row.key, row.key, row.id);
      origin.run(row.url, row.id);
    }
    if (hidden !== undefined) {
      raw.prepare("INSERT INTO dismissed_contents(canonical_identity, dismissed_at) VALUES (?, 1)").run(rows[hidden].key);
    }
  } finally { raw.close(); }
  return sources;
}

// 42cb955, b1617b7, 72a3299
it.each([0, 1, 2])("keeps adjacent v1 keys independent through replay, rollback and restart (dismissed %i)", hidden => {
  const dir = mkdtempSync(join(tmpdir(), "reading-hub-url-"));
  const file = join(dir, "library.sqlite");
  try {
    const { owner, other } = seedLegacy(file, hidden);
    const visible = legacy.filter((_, i) => i !== hidden).map(row => row.id);
    openLibrary(file, db => {
      const replay = () => {
        for (const from of [other, owner]) {
          const batch = legacy.map(row => {
            const item = contentNormalizer.normalize({ url: row.url, title: from.title + row.id }, from);
            expect(db.getPublishedAtByCanonicalUrl(item.canonicalUrl)).toBe(row.publishedAt);
            expect(db.articles.hasOriginalForUrl(item.canonicalUrl)).toBe(true);
            return item;
          });
          expect(db.saveEntriesWithReport(batch.reverse(), { identityNamespaces: [] }))
            .toEqual({ inserted: 0, identityConflicts: 0 });
        }
        expect(db.listEntries(other.id).map(row => row.id).sort()).toEqual(visible);
      };
      const revision = db.getLibraryRevision();
      expect(() => db.writeTransaction(() => {
        replay();
        db.restoreEntry(legacy[hidden].id);
        const adjacent = contentNormalizer.normalize({ title: "New neighbor", url: host + "/a////" }, owner);
        expect(db.saveEntries([adjacent])).toBe(1);
        throw new Error("rollback fixture");
      })).toThrow("rollback fixture");
      expect(db.getLibraryRevision()).toBe(revision);
      expect(db.listEntries(other.id)).toEqual([]);
      expect(db.listEntries(owner.id).map(row => row.title).sort()).toEqual(visible);
      db.writeTransaction(replay);
    });
    openLibrary(file, db => {
      expect(db.listEntries().map(row => row.id).sort()).toEqual(visible);
      expect(db.listEntries({ dismissed: true }).map(row => row.id)).toEqual([legacy[hidden].id]);
      for (const row of legacy) {
        const dismissed = row === legacy[hidden];
        const entry = db.listEntries({ dismissed }).find(item => item.id === row.id)!;
        expect(entry).toMatchObject({
          url: row.url, canonicalUrl: row.url, canonicalIdentity: row.url, sourceId: owner.id, read: row.read, favorite: row.favorite,
          title: dismissed ? row.id : owner.title + row.id, publishedAt: row.publishedAt, createdAt: row.createdAt
        });
        expect(entry.origins!.map(origin => origin.sourceId).sort())
          .toEqual(dismissed ? [owner.id] : [owner.id, other.id].sort());
        for (const origin of entry.origins!) expect(origin.originalUrl).toBe(row.url);
        expect(db.articles.read(row.id, "", true)?.contentHtml).toContain("Body " + row.id);
      }
    });
    const raw = new Sqlite(file, { readonly: true });
    try {
      expect(raw.prepare("SELECT id, canonical_url, canonical_identity FROM entries ORDER BY id").all())
        .toEqual(legacy.map(row => ({ id: row.id, canonical_url: row.key, canonical_identity: row.key })));
      expect(raw.prepare("SELECT * FROM dismissed_contents").all())
        .toEqual([{ canonical_identity: legacy[hidden].key, dismissed_at: 1 }]);
    } finally { raw.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A v1 key can coincide with the canonical URL of a different, as yet unseen path.
it.each([
  ["//", "/", "/"],
  ["/", "/", "//"],
  ["/a///", "/a//", "/a//"],
  ["/a///?source=one#/post/", "/a//?source=one#/post/", "/a//?source=one#/post/"]
].flatMap(([path, key, neighbor]) => [true, false].map(hidden => ({ path, key, neighbor, hidden }))))(
  "isolates old $path from new $neighbor before and after unsubscribe (old dismissed $hidden)",
  ({ path, key, neighbor, hidden }) => {
    const dir = mkdtempSync(join(tmpdir(), "reading-hub-mixed-url-"));
    const file = join(dir, "library.sqlite");
    try {
      const old = { ...legacy[0], key: host + key, url: host + path };
      const { owner, other } = seedLegacy(file, hidden ? 0 : undefined, [old]);
      const oldReplay = contentNormalizer.normalize({ url: old.url, title: old.id }, owner);
      const incoming = { url: host + neighbor, title: "new", publishedAt: Date.UTC(2023, 2, 1) };
      const fresh = contentNormalizer.normalize(incoming, other);
      openLibrary(file, db => {
        expect(db.getPublishedAtByCanonicalUrl(fresh.canonicalUrl)).toBeUndefined();
        expect(db.articles.hasOriginalForUrl(fresh.canonicalUrl)).toBe(false);
        expect(db.saveEntries([fresh])).toBe(1);
        expect(db.articles.hasOriginalForUrl(fresh.canonicalUrl)).toBe(false);
        expect(db.articles.save(fresh.id, withArticleDocument({
          ...incoming, entryId: fresh.id, renderProfile: "standard", contentHtml: "<p>New body</p>"
        }))).toBe(true);
      });
      const replayFresh = (db: ReadingDatabase) => {
        expect(db.saveEntriesWithReport([contentNormalizer.normalize(incoming, other)]))
          .toEqual({ inserted: 0, identityConflicts: 0 });
        expect(db.listEntries(other.id)).toMatchObject([{ id: fresh.id, url: fresh.url,
          canonicalUrl: fresh.canonicalUrl, canonicalIdentity: fresh.canonicalIdentity }]);
        expect(db.getPublishedAtByCanonicalUrl(fresh.canonicalUrl)).toBe(incoming.publishedAt);
        expect(db.articles.hasOriginalForUrl(fresh.canonicalUrl)).toBe(true);
        expect(db.articles.read(fresh.id, "", true)?.contentHtml).toContain("New body");
      };
      openLibrary(file, db => {
        expect(db.saveEntries([oldReplay])).toBe(0);
        replayFresh(db);
        expect(db.listEntries({ dismissed: true }).map(row => row.id)).toEqual(hidden ? [old.id] : []);
        expect(db.listEntries({ sourceId: owner.id, dismissed: hidden }).map(row => row.id)).toEqual([old.id]);
        expect(db.getPublishedAtByCanonicalUrl(oldReplay.canonicalUrl)).toBe(old.publishedAt);
        expect(db.articles.hasOriginalForUrl(oldReplay.canonicalUrl)).toBe(true);
        expect(db.articles.read(old.id, "", true)?.contentHtml).toContain("Body " + old.id);
        db.dismissEntry(fresh.id);
        expect(db.saveEntries([contentNormalizer.normalize(incoming, other)])).toBe(0);
        expect(db.getEntry(fresh.id)).toBeUndefined();
        expect(Boolean(db.getEntry(old.id))).toBe(!hidden);
        db.restoreEntry(fresh.id);
        db.deleteSource(owner.id);
      });
      openLibrary(file, db => {
        expect(db.getPublishedAtByCanonicalUrl(oldReplay.canonicalUrl)).toBeUndefined();
        expect(db.articles.hasOriginalForUrl(oldReplay.canonicalUrl)).toBe(false);
        expect(db.articles.read(old.id)).toBeUndefined();
        replayFresh(db);
        expect(db.listEntries().map(row => row.id)).toEqual([fresh.id]);
        expect(db.listEntries({ dismissed: true })).toEqual([]);
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
);

it("keeps distinct root paths and repeated slashes independent of insertion order on a fresh library", () => {
  const paths = ["/", "//", "///", "/a", "/a/", "/a//", "/a///"];
  for (let start = 0; start < paths.length; start++) for (const step of [1, 3]) {
    const order = paths.map((_, i) => paths[(start + i * step) % paths.length]);
    openLibrary(":memory:", db => {
      const owner = db.createSource(source("fresh"));
      const ids = new Map<string, string>();
      for (const path of [...order, ...order.slice().reverse()]) {
        const key = path === "/a/" ? "/a" : path;
        const item = contentNormalizer.normalize({ title: key, url: host + path }, owner);
        const expected = ids.get(key) ?? item.id;
        const saved: string[] = [];
        expect(db.saveEntries([item], {
          identityNamespaces: [], onSaved: (_, id) => { saved.push(id); }
        }), path).toBe(ids.has(key) ? 0 : 1);
        expect(saved).toEqual([expected]);
        ids.set(key, expected);
      }
      expect(db.listEntries().map(row => row.id).sort()).toEqual([...ids.values()].sort());
    });
  }
});

it("does not re-normalize a legacy path when removing Scour delivery parameters", () => {
  const dir = mkdtempSync(join(tmpdir(), "reading-hub-legacy-wrapper-"));
  const file = join(dir, "library.sqlite");
  try {
    const base = "https://scour.ing/r/rss/https%3A%2F%2Fexample.org%2Farticle";
    const rows = legacy.map(row => ({ ...row, key: row.key.replace(host, base), url: row.url.replace(host, base) }));
    const { owner } = seedLegacy(file, 1, rows);
    openLibrary(file, db => {
      expect(db.repairScourRedirectEntries(owner.id)).toBe(0);
      expect(db.listEntries().map(row => row.id).sort()).toEqual([rows[0].id, rows[2].id]);
      expect(db.listEntries({ dismissed: true }).map(row => row.id)).toEqual([rows[1].id]);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("keeps the dismissal on its original wrapper during legacy delivery-key repair", () => {
  const dir = mkdtempSync(join(tmpdir(), "reading-hub-url-upgrade-"));
  const file = join(dir, "library.sqlite");
  try {
    const base = "https://scour.ing/r/rss/https%3A%2F%2Fexample.org%2Farticle";
    const rows = legacy.map((row, index) => {
      const delivery = index === 1 ? "?delivery=previous" : "";
      return { ...row, url: row.url.replace(host, base) + delivery, key: row.key.replace(host, base) + delivery };
    });
    const { owner } = seedLegacy(file, 1, rows);
    const raw = new Sqlite(file);
    try { raw.prepare("DELETE FROM schema_migrations WHERE version=7").run(); }
    finally { raw.close(); }
    for (let restart = 0; restart < 2; ++restart) openLibrary(file, db => {
      const replay = rows.map(row => contentNormalizer.normalize({ url: row.url.split("?")[0] + "?delivery=now", title: row.id }, owner));
      expect(db.saveEntriesWithReport(replay)).toEqual({ inserted: 0, identityConflicts: 0 });
      expect(db.listEntries().map(row => row.id).sort()).toEqual([rows[0].id, rows[2].id]);
      expect(db.listEntries({ dismissed: true })).toMatchObject([{ id: rows[1].id, canonicalUrl: base + "/a//" }]);
    });
    const checked = new Sqlite(file, { readonly: true });
    try { expect(checked.prepare("SELECT count(*) FROM dismissed_contents").pluck().get()).toBe(1); }
    finally { checked.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
