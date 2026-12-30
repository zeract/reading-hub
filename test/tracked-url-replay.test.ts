import Sqlite from "better-sqlite3";
import { buildSync } from "esbuild";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withArticleDocument } from "../src/main/article-document";
import { contentNormalizer } from "../src/main/content-normalizer";
import { ReadingDatabase } from "../src/main/database";
import { StorageWorkerClient } from "../src/main/storage-worker-client";
import type { Entry, ReaderArticle, Source } from "../src/shared/types";

const dir = mkdtempSync(join(tmpdir(), "tracked-url-replay-"));
const script = join(dir, "worker.cjs");
const base = "https://example.org/article?";
beforeAll(() => {
  symlinkSync(resolve("node_modules"), join(dir, "node_modules"), "dir");
  buildSync({ entryPoints: [resolve("src/main/storage-worker.ts")], bundle: true, platform: "node",
    format: "cjs", external: ["better-sqlite3"], outfile: script });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function body(entry: Entry): ReaderArticle {
  return withArticleDocument({ entryId: entry.id, title: entry.title, url: entry.url, contentMode: "feed_body",
    renderProfile: "standard", contentHtml: "<p>Feed " + entry.title + "</p>" });
}

async function session(file: string, run: (db: ReadingDatabase, worker: StorageWorkerClient) => Promise<void>) {
  const db = new ReadingDatabase(file);
  const worker = new StorageWorkerClient(file, script);
  try { await run(db, worker); }
  finally { try { await worker.close(); } finally { db.close(); } }
}

function commit(db: ReadingDatabase, worker: StorageWorkerClient, source: Source, entries: Entry[], cursor: string, failLast = false) {
  return worker.database("commitSync", {
    source: db.getSource(source.id)!, subscription: db.getSubscriptionForSource(source.id)!,
    identityNamespaces: [], maintain: false, accepted: entries,
    outcome: { entries, etag: cursor, checkpoint: { cursor } },
    bodies: entries.map((entry, i) => [entry.url, failLast && i === entries.length - 1
      ? { ...body(entry), document: undefined } : body(entry)])
  });
}

// A form-serialized key is only a lookup candidate. The original URL tells us
// whether its owner meant a space, a literal plus, a bare flag or an empty value.
it.each([
  ["space", "q=a%20b", "q=a+b", "q=a+b"],
  ["flag", "draft", "draft=", "draft="],
  ["repeat", "v=%2f&v=~", "v=%2F&v=%7E", "v=%2F&v=%7E"],
  ["plus-owner", "q=a+b", "q=a+b", "q=a%20b"]
])("keeps legacy and neighboring Feed entries independent across worker restarts (%s)", async (name, original, oldKey, other) => {
  const file = join(dir, name + ".sqlite");
  const setup = new ReadingDatabase(file);
  const feed = (id: string) => setup.createSource({ url: "https://example.org/feed/" + id, title: id, kind: "rss", pollingEnabled: true });
  const owner = feed("owner"), shared = feed("shared");
  const ownerSub = setup.getSubscriptionForSource(owner.id)!, sharedSub = setup.getSubscriptionForSource(shared.id)!;
  const legacyUrl = base + "utm_source=old&" + original;
  const seed = contentNormalizer.normalize({ url: base + "seed", title: "Seed" }, owner);
  try {
    setup.saveEntries([seed]);
    setup.articles.save(seed.id, body({ ...seed, url: legacyUrl }));
    setup.markRead(seed.id, true);
    setup.markFavorite(seed.id, true);
    setup.saveCheckpoint(ownerSub.id, { cursor: "seed" });
  } finally { setup.close(); }

  // Simulate the on-disk state directly, independently of the current normalizer and upsert.
  const raw = new Sqlite(file);
  try {
    raw.prepare("UPDATE entries SET original_url=?,canonical_url=?,canonical_identity=? WHERE id=?")
      .run(legacyUrl, base + oldKey, base + oldKey, seed.id);
    raw.prepare("UPDATE entry_origins SET original_url=? WHERE entry_id=?").run(legacyUrl, seed.id);
  } finally { raw.close(); }

  const candidate = (source: Source, query: string, title: string) => contentNormalizer.normalize({
    url: base + query + "&utm_campaign=replay", title,
    publishedAt: Date.UTC(2024, 0, query === original ? 1 : 2)
  }, source);
  const neighbor = candidate(owner, other, "Other");
  const secondary = candidate(shared, other, "Shared neighbor");
  const checkLegacyKey = () => {
    const disk = new Sqlite(file, { readonly: true });
    try {
      expect(disk.prepare("SELECT original_url,canonical_url,canonical_identity FROM entries WHERE id=?").get(seed.id))
        .toEqual({ original_url: legacyUrl, canonical_url: base + oldKey, canonical_identity: base + oldKey });
    } finally { disk.close(); }
  };
  const check = (db: ReadingDatabase, id: string, query: string, saved: Entry) => {
    expect(db.getEntry(id)).toMatchObject({ canonicalUrl: base + query, canonicalIdentity: base + query,
      publishedAt: saved.publishedAt, read: id === seed.id, favorite: id === seed.id });
    expect(db.getPublishedAtByCanonicalUrl(base + query)).toBe(saved.publishedAt);
    expect(db.articles.read(id)).toMatchObject({ entryId: id, url: saved.url, document: body(saved).document });
  };

  await session(file, async (db, worker) => {
    const replay = candidate(owner, original, "Original");
    checkLegacyKey();
    await expect(commit(db, worker, owner, [neighbor, replay], "bad", true)).rejects.toThrow("正文结构无效");
    expect(db.listEntries().map(e => e.id)).toEqual([seed.id]);
    expect(db.getEntry(seed.id)).toMatchObject({ title: "Seed", url: legacyUrl, read: true, favorite: true });
    expect(db.articles.read(seed.id)?.document).toEqual(body(seed).document);
    expect(db.articles.read(neighbor.id)).toBeUndefined();
    expect(db.getCheckpoint(ownerSub.id)?.cursor).toBe("seed");
    expect(db.getSource(owner.id)?.etag).toBeUndefined();
    expect(db.getCollectionKind(owner.id)).toBe("initial");
    expect(await commit(db, worker, owner, [replay, neighbor], "first")).toMatchObject({ inserted: 1 });
    check(db, seed.id, original, replay);
    check(db, neighbor.id, other, neighbor);
    checkLegacyKey();
  });

  await session(file, async (db, worker) => {
    expect(db.getCheckpoint(ownerSub.id)?.cursor).toBe("first");
    expect(db.getSource(owner.id)?.etag).toBe("first");
    expect(db.getCollectionKind(owner.id)).toBe("live");
    const again = candidate(owner, original, "Replayed");
    const updated = candidate(owner, other, "Updated neighbor");
    expect(await commit(db, worker, owner, [updated, again], "second")).toMatchObject({ inserted: 0 });
    check(db, seed.id, original, again);
    check(db, neighbor.id, other, updated);
    expect(await commit(db, worker, shared, [secondary], "shared")).toMatchObject({ inserted: 0 });
    expect(db.listEntries(shared.id).map(e => e.id)).toEqual([neighbor.id]);
    expect(db.getEntry(neighbor.id)?.origins?.map(o => o.sourceId).sort()).toEqual([owner.id, shared.id].sort());
    expect(db.getEntry(neighbor.id)?.title).toBe(updated.title);
    check(db, seed.id, original, again);
    check(db, neighbor.id, other, secondary);
    expect(db.getCheckpoint(ownerSub.id)?.cursor).toBe("second");
    checkLegacyKey();
    await worker.database("deleteSource", owner.id);
  });

  // The row previously occupying the neighbor's key has gone. A repeat
  // must still find the surviving article, including its existing Feed body.
  await session(file, async (db, worker) => {
    expect(db.getEntry(seed.id)).toBeUndefined();
    expect(db.articles.read(seed.id)).toBeUndefined();
    expect(db.getPublishedAtByCanonicalUrl(base + original)).toBeUndefined();
    expect(db.getEntry(neighbor.id)?.sourceId).toBe(shared.id);
    check(db, neighbor.id, other, secondary);
    expect(db.getCheckpoint(sharedSub.id)?.cursor).toBe("shared");
    const final = contentNormalizer.normalize({
      url: base + other, title: "Final neighbor", publishedAt: secondary.publishedAt
    }, shared);
    expect(await commit(db, worker, shared, [final], "final")).toMatchObject({ inserted: 0 });
    expect(db.listEntries().map(e => e.id)).toEqual([neighbor.id]);
    check(db, neighbor.id, other, final);
    expect(db.getCheckpoint(sharedSub.id)?.cursor).toBe("final");
  });
});
