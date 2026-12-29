import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withArticleDocument } from "../src/main/article-document";
import { ArticleLibrary } from "../src/main/article-library";
import { ArticleReader } from "../src/main/article-reader";
import { contentHash, identityContentHash } from "../src/main/content-hash";
import { contentNormalizer } from "../src/main/content-normalizer";
import { ReadingDatabase } from "../src/main/database";
import type { PublicHttpClient } from "../src/main/http";
import * as workerModule from "../src/main/storage-worker-client";
import { MAX_FUTURE_PUBLICATION_SKEW_MS } from "../src/shared/publication-date";
import type { ReaderArticle } from "../src/shared/types";
import { storageWorkerFixture } from "./helpers/storage-worker-fixture";

const { StorageWorkerClient } = storageWorkerFixture(workerModule);
const collected = Date.UTC(2023, 2, 14);
const publishedAt = collected - 123_456;
const card = { url: "https://example.org/article", title: "Card", summary: "Short summary" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0)) await close();
});

function fixture(options: { worker?: boolean; hash?: string; known?: number } = {}) {
  const directory = options.worker ? mkdtempSync(join(tmpdir(), "original-date-")) : undefined;
  const file = directory ? join(directory, "library.sqlite") : ":memory:";
  const db = new ReadingDatabase(file);
  const source = db.createSource({ url: "https://example.org/", title: "Example", pollingEnabled: true, kind: "generic" });
  const item = contentNormalizer.normalize({ ...card, publishedAt: options.known }, source);
  db.saveEntries([{ ...item, createdAt: collected, contentHash: options.hash ?? item.contentHash }]);
  const entry = db.getEntry(item.id)!;
  const original = (patch: Partial<ReaderArticle> = {}) => withArticleDocument({
    entryId: entry.id, title: "Original", url: entry.url, contentHtml: "<p>Original text</p>",
    renderProfile: "standard", publishedAt, ...patch
  });
  const http = { getText: vi.fn() } as unknown as PublicHttpClient;
  const reader = new ArticleReader(http, { render: vi.fn() });
  const library = new ArticleLibrary(db, reader, http, directory ? new StorageWorkerClient(file) : undefined);
  cleanups.push(async () => {
    await library.close();
    db.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  return { db, source, entry, original, reader, library };
}

it("presents a later card date with an undated saved page without changing its snapshot", async () => {
  const { db, source, entry, original, library } = fixture();
  db.articles.save(entry.id, original({ publishedAt: undefined }));
  db.saveEntries([contentNormalizer.normalize({ ...card, publishedAt }, source)]);
  const saved = db.articles.read(entry.id);
  expect(saved?.publishedAt).toBeUndefined();
  expect((await library.read(db.getEntry(entry.id)!, source)).publishedAt).toBe(publishedAt);
  expect(db.articles.read(entry.id)).toEqual(saved);
});

it("publishes one committed timeline change from a background original saved by the worker", async () => {
  const { db, entry, library, reader, original } = fixture({ worker: true });
  db.markRead(entry.id, true);
  db.markFavorite(entry.id, true);
  const before = db.getEntry(entry.id)!;
  const revision = db.getLibraryRevision();
  const notified = vi.fn(() => [db.getEntry(entry.id)?.publishedAt, db.articles.acquisitionState(entry), db.articles.hasOriginal(entry.id)]);
  db.onLibraryChanged(notified);
  db.articles.enqueue(entry.id);
  vi.spyOn(reader, "read").mockResolvedValue(original());
  await library.start();
  await library["worker"];
  expect(notified).toHaveBeenCalledExactlyOnceWith(revision + 1);
  expect(notified).toHaveReturnedWith([publishedAt, "done", true]);
  expect(db.getEntry(entry.id)).toEqual({ ...before, publishedAt, contentHash: contentHash({ ...card, publishedAt }) });
  expect(db.listEntryPage({ publishedOnly: true }).entries.map(row => row.id)).toEqual([entry.id]);
});

it.each(["inline", "recovery"])("publishes the original date after a successful %s commit", async mode => {
  const { db, entry, library, reader, original } = fixture();
  db.articles.enqueue(entry.id);
  db.articles.finishAcquisition(entry.id, "http_403");
  const notify = vi.fn();
  db.onLibraryChanged(notify);
  const signal = new AbortController().signal;
  if (mode === "inline") {
    vi.spyOn(reader, "importInlineOriginal").mockResolvedValue(original({ contentMode: "article" }));
    const version = await library.inlineOriginalVersion(entry);
    await library.saveInlineOriginal(entry, version!, { url: entry.url, html: "" }, signal);
  } else {
    vi.spyOn(reader, "readOriginalOnce").mockResolvedValue(original());
    await library.recoverExcerpt(entry, signal);
  }
  expect(db.getEntry(entry.id)?.publishedAt).toBe(publishedAt);
  expect(notify).toHaveBeenCalledExactlyOnceWith(db.getLibraryRevision());
});

it.each([identityContentHash(card.url, card), "custom"])("preserves a non-metadata hash (%s)", hash => {
  const { db, entry, original } = fixture({ hash });
  db.articles.save(entry.id, original());
  expect(db.getEntry(entry.id)).toMatchObject({ publishedAt, contentHash: hash });
});

it.each([0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, collected + MAX_FUTURE_PUBLICATION_SKEW_MS + 1])(
  "keeps the original without using an invalid date (%s)", date => {
    const { db, entry, original } = fixture();
    expect(db.articles.save(entry.id, original({ publishedAt: date }))).toBe(true);
    expect(db.getEntry(entry.id)).toEqual(entry);
  }
);

it("also applies the current clock limit if local time moved backwards", () => {
  const { db, entry, original } = fixture();
  vi.spyOn(Date, "now").mockReturnValue(publishedAt - MAX_FUTURE_PUBLICATION_SKEW_MS - 1);
  expect(db.articles.save(entry.id, original())).toBe(true);
  expect(db.getEntry(entry.id)).toEqual(entry);
});

it("ignores other documents, mismatched identities, redirects and losing versions", () => {
  const { db, entry, original } = fixture();
  const base = db.articles.documentVersion(entry)!;
  db.articles.save(entry.id, original({ contentMode: "feed_body" }));
  db.articles.save(entry.id, original(), "en");
  db.articles.save(entry.id, original({ entryId: "other" }));
  db.articles.save(entry.id, original({ url: card.url + "/different" }));
  expect(db.articles.commitRead(entry, "", base, original(), true)).toBe("current");
  expect(db.getEntry(entry.id)).toEqual(entry);
  db.deleteSource(entry.sourceId);
  expect(db.articles.commitRead(entry, "", base, original(), true)).toBe("stale");
  expect(db.getEntry(entry.id)).toBeUndefined();
});

it("preserves a date supplied by sync while the original was loading", async () => {
  const { db, entry, source, library, reader, original } = fixture();
  vi.spyOn(reader, "read").mockImplementationOnce(async () => {
    db.saveEntries([contentNormalizer.normalize({ ...card, publishedAt: publishedAt - 1 }, source)]);
    return original();
  });
  await library.read(entry, source);
  expect(db.getEntry(entry.id)).toMatchObject({ publishedAt: publishedAt - 1, contentHash: contentHash({ ...card, publishedAt: publishedAt - 1 }) });
});

it("keeps a known publication time without notifying or reordering the timeline", async () => {
  const { db, entry, source, library, reader, original } = fixture({ known: publishedAt - 1 });
  const revision = db.getLibraryRevision();
  const notify = vi.fn();
  db.onLibraryChanged(notify);
  vi.spyOn(reader, "read").mockResolvedValue(original());
  await library.read(entry, source);
  expect(db.articles.hasOriginal(entry.id)).toBe(true);
  expect(db.getEntry(entry.id)).toEqual(entry);
  expect(db.getLibraryRevision()).toBe(revision);
  expect(notify).not.toHaveBeenCalled();
});

it("does not save or publish a cancelled original", async () => {
  const { db, entry, source, library, reader, original } = fixture();
  const controller = new AbortController();
  vi.spyOn(reader, "read").mockImplementationOnce(async () => { controller.abort(); return original(); });
  const notify = vi.fn();
  db.onLibraryChanged(notify);
  await expect(library.read(entry, source, { signal: controller.signal })).rejects.toThrow();
  await library.close();
  expect(db.getEntry(entry.id)).toEqual(entry);
  expect(db.articles.hasOriginal(entry.id)).toBe(false);
  expect(notify).not.toHaveBeenCalled();
});

it("rolls back the date, hash, document, task and notification if the worker cannot finish the transaction", async () => {
  const { db, entry, source, library, reader, original } = fixture({ worker: true });
  db.articles.enqueue(entry.id);
  db["db"].exec(`CREATE TRIGGER reject_completion BEFORE UPDATE OF state ON article_acquisitions
    WHEN NEW.state='done' AND (SELECT published_at FROM entries WHERE id=NEW.entry_id) IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
  const revision = db.getLibraryRevision();
  const notify = vi.fn();
  db.onLibraryChanged(notify);
  vi.spyOn(reader, "read").mockResolvedValue(original());
  await expect(library.read(entry, source)).rejects.toThrow();
  expect(db.getEntry(entry.id)).toEqual(entry);
  expect(db.articles.hasOriginal(entry.id)).toBe(false);
  expect(db.articles.acquisitionState(entry)).toBe("pending");
  expect(db.getLibraryRevision()).toBe(revision);
  expect(notify).not.toHaveBeenCalled();
});
