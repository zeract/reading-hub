import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withArticleDocument } from "../src/main/article-document";
import { contentNormalizer } from "../src/main/content-normalizer";
import { ReadingDatabase } from "../src/main/database";
import { responseValidators } from "../src/main/response-validators";
import * as workerModule from "../src/main/storage-worker-client";
import type { SyncCommitBatch } from "../src/main/sync-commit";
import type { Entry, EntryPageCursor, Source } from "../src/shared/types";
import { storageWorkerFixture } from "./helpers/storage-worker-fixture";

const { StorageWorkerClient } = storageWorkerFixture(workerModule);
const newSource = (title: string) => ({ title, url: "https://example.org/feed/" + title, kind: "rss" as const, pollingEnabled: true });
const card = (source: Source, title: string) => contentNormalizer.normalize({ url: "https://example.org/post/" + title, title }, source);
const body = ({ id, url, title }: Entry) => withArticleDocument({
  entryId: id, url, title, contentHtml: "<p>Article body</p>", renderProfile: "standard"
});
const databases: ReadingDatabase[] = [];
function library() {
  const db = new ReadingDatabase(":memory:");
  databases.push(db);
  return db;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

// 42cb955, 4d37978, 72a3299
it("matches a first-owner model for counters, filters and every page of either timeline order", () => {
  const db = library();
  const [a, b] = ["left", "right"].map(name => db.createSource(newSource(name)));
  const midnight = new Date(2026, 5, 15).getTime();
  db.beginLibrarySession(midnight);
  const model = Array.from({ length: 48 }, (_, i) => {
    const flags = Math.floor(i / 6), slot = i % 6;
    const owners = [[a], [b], [a, b], [b, a]][(slot + flags) % 4];
    const id = "item-" + i;
    const createdAt = midnight + slot % 3 - 1;
    const observedAt = midnight + slot % 2;
    const publishedAt = slot < 2 ? undefined : midnight - slot % 2;
    const entry = { ...card(owners[0], id), id, createdAt, observedAt, publishedAt };
    db.saveEntries([entry]);
    if (owners.length > 1) db.saveEntries([{ ...entry, id: "alias-" + i, sourceId: owners[1].id,
      createdAt: midnight + 10, observedAt: midnight + 10, publishedAt: midnight + 10 }]);
    const read = Boolean(flags & 1), favorite = Boolean(flags & 2), dismissed = Boolean(flags & 4);
    db.markRead(id, read);
    db.markFavorite(id, favorite);
    if (dismissed) db.dismissEntry(id);
    return { id, owners, createdAt, observedAt, publishedAt, read, favorite, dismissed };
  });
  const visible = model.filter(item => !item.dismissed);
  expect(db.getLibraryCounts(midnight)).toEqual({
    collected: visible.length, history: 0, newArrivals: visible.filter(item => item.createdAt > midnight).length,
    today: visible.filter(item => item.createdAt >= midnight).length,
    unread: visible.filter(item => !item.read).length, favorite: visible.filter(item => item.favorite).length
  });
  const flags = [undefined, true, false];
  for (const sort of ["collected", "published"] as const) for (const sourceId of [undefined, a.id, b.id, "absent"]) {
    for (const read of flags) for (const favorite of flags) for (const dismissed of [false, true]) {
      const query = { sort, sourceId, read, favorite, dismissed };
      const expected = model.filter(item => item.dismissed === dismissed &&
        (!sourceId || item.owners.some(owner => owner.id === sourceId)) &&
        (read === undefined || read === item.read) && (favorite === undefined || favorite === item.favorite)
      ).sort((x, y) => {
        if (sort === "published") {
          if (x.publishedAt !== y.publishedAt) return (y.publishedAt ?? -Infinity) - (x.publishedAt ?? -Infinity);
          if (x.observedAt !== y.observedAt) return y.observedAt - x.observedAt;
        }
        return y.createdAt - x.createdAt || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0);
      }).map(item => item.id);
      const ids = (rows: Entry[]) => rows.map(row => row.id);
      expect(ids(db.listEntries(query)), JSON.stringify(query)).toEqual(expected);
      for (const pageSize of [1, 3, 100]) {
        let cursor: EntryPageCursor | undefined;
        // Bound even a broken cursor loop by the model's length. Exercise empty queries too.
        for (let offset = 0; offset < Math.max(1, expected.length); offset += pageSize) {
          const page = db.listEntryPage({ ...query, pageSize, cursor });
          expect(ids(page.entries), JSON.stringify({ ...query, pageSize, offset })).toEqual(expected.slice(offset, offset + pageSize));
          expect(Boolean(page.nextCursor)).toBe(offset + pageSize < expected.length);
          cursor = page.nextCursor;
        }
      }
    }
  }
});

// 3933239, 1298774, 6d09644 (publication-only view), 4d37978
it("agrees with half-open local day semantics across collection kinds, missing dates and duplicate origins", () => {
  const db = library();
  const startAt = new Date(2025, 2, 9).getTime(), endAt = new Date(2025, 2, 10).getTime();
  const times = [startAt - 1, startAt, endAt - 1, endAt];
  const today = (t?: number) => t === startAt || t === endAt - 1;
  const other = db.createSource(newSource("other"));
  const expected: string[] = [], published: string[] = [];
  let count = 0;
  for (const collectionKind of ["initial", "recovery", "live"] as const) {
    const owner = db.createSource(newSource(collectionKind));
    for (const createdAt of times) for (const publishedAt of [...times, undefined]) {
      const row = { ...card(owner, String(++count)), createdAt, publishedAt };
      db.saveEntries([row], { collectionKind });
      if (today(publishedAt)) published.push(row.id);
      if (today(createdAt) && (collectionKind === "live" || today(publishedAt))) expected.push(row.id);
      db.saveEntries([{ ...row, id: "alias-" + count, sourceId: other.id, createdAt: startAt }], { collectionKind: "live" });
    }
  }
  const query = { startAt, endAt, collectedToday: true };
  expect(db.listEntries({ startAt, endAt, publishedOnly: true }).map(e => e.id).sort()).toEqual(published.sort());
  expect(db.listEntries(query).map(e => e.id).sort()).toEqual(expected.sort());
  expect(db.getLibraryCounts(startAt)).toMatchObject({ today: expected.length, unread: count });
  for (let mask = 0; mask < 8; mask++) {
    const sources = db.listSources().filter(s => s.id !== other.id);
    const occasional = sources.filter((_, i) => mask & (1 << i)).map(s => s.id);
    const page = db.listEntryPage({ ...query, todayGroup: "preview", todayAttention: { priority: [], occasional } });
    const visible = expected.filter(id => !occasional.includes(db.getEntry(id)!.sourceId));
    expect(page.todayTotal).toBe(visible.length);
    expect(page.todayGroups!.reduce((n, group) => n + group.total, 0)).toBe(visible.length);
    expect(page.entries.every(e => visible.includes(e.id))).toBe(true);
  }
});

// 431ad58, e879c78, 35be505, 081f6af
it("retains omitted validators only on revalidation and invalidates progress only for different facet sets", () => {
  const db = library(), source = db.createSource(newSource("validators"));
  const facets = ["a", "b"].map(key => ({ key, scheme: "category", label: key }));
  const select = (mask: number) => facets.filter((_, i) => mask & (1 << i));
  for (let old = 0; old < 4; old++) for (let next = 0; next < 4; next++) for (const status of [200, 304]) {
    db.updateSubscriptionScope(source.id, { facetSelections: select(old), history: { mode: "none" } });
    const previous = db.markSuccess(source, { etag: "old", lastModified: "old", validatorUrl: source.url });
    const etag = next & 1 ? "new" : undefined, lastModified = next & 2 ? "new" : undefined;
    db.markSuccess(previous, responseValidators({ status, url: source.url, etag, lastModified }));
    const omitted = status === 304 ? "old" : undefined;
    expect(db.getSource(source.id)).toMatchObject({
      etag: etag ?? omitted, lastModified: lastModified ?? omitted,
      validatorUrl: status === 304 || next ? source.url : undefined
    });
    const subscription = db.getSubscriptionForSource(source.id)!;
    const checkpoint = db.saveCheckpoint(subscription.id, { cursor: "old" });
    const modified = select(next).reverse().map(f => ({ ...f, label: "Renamed" }));
    db.updateSubscriptionScope(source.id, { facetSelections: [...modified, ...modified], history: { mode: "none" } });
    expect(db.getCheckpoint(source.id)).toEqual(old === next ? checkpoint : undefined);
    if (old === next) continue;
    expect(db.getSource(source.id)).toMatchObject({ etag: undefined, lastModified: undefined, validatorUrl: undefined });
    expect(() => db.commitSyncFailure(source, subscription, "late")).toThrow();
    expect(() => db.commitSync({ source, subscription, accepted: [], identityNamespaces: [], maintain: false,
      outcome: { entries: [], etag: "late", checkpoint: { cursor: "late" } } })).toThrow();
    expect(db.getSource(source.id)).toMatchObject({ etag: undefined, failureCount: 0 });
    expect(db.getCheckpoint(subscription.id)).toBeUndefined();
  }
});

// bba6025, 1298774
it("rolls back an invalid Feed document in every batch position, including after recovery and previous success", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sync-property-")), file = join(dir, "library.sqlite");
  const db = new ReadingDatabase(file), worker = new StorageWorkerClient(file);
  try {
    for (const state of ["initial", "live", "recovery"]) {
      let source = db.createSource(newSource(state));
      if (state !== "initial") source = db.markSuccess(source, { etag: "old", collectionComplete: true });
      if (state === "recovery") source = db.markFailure(source, "offline");
      const subscription = db.getSubscriptionForSource(source.id)!;
      const accepted = [0, 1, 2].map(i => card(source, state + i));
      const batch: SyncCommitBatch = { source, subscription, accepted, identityNamespaces: [], maintain: false,
        outcome: { entries: accepted, etag: "new", checkpoint: { cursor: "new" } } };
      const revision = db.getLibraryRevision();
      for (const bad of accepted) {
        batch.bodies = accepted.map(entry => [entry.url, {
          ...body(entry), contentMode: "feed_body", ...(entry === bad ? { document: undefined } : {})
        }]);
        await expect(worker.database("commitSync", batch)).rejects.toThrow("正文结构无效");
        expect(db.getLibraryRevision()).toBe(revision);
        expect(db.listEntries(source.id)).toEqual([]);
        expect(db.getSource(source.id)).toEqual(source);
        expect(db.getCheckpoint(subscription.id)).toBeUndefined();
        expect(db.getCollectionKind(source.id)).toBe(state);
        for (const entry of accepted) expect(db.articles.read(entry.id)).toBeUndefined();
      }
      batch.bodies = accepted.map(e => [e.url, { ...body(e), contentMode: "feed_body" }]);
      await worker.database("commitSync", batch);
      expect(db.getCollectionKind(source.id)).toBe("live");
      expect(db.getSource(source.id)?.etag).toBe("new");
      expect(db.getCheckpoint(subscription.id)?.cursor).toBe("new");
      for (const entry of accepted) expect(db.articles.read(entry.id)?.document).toEqual(body(entry).document);
    }
  } finally { await worker.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

// 42cb955, 2998252, b1617b7, cb7e375
it("merges a shared identity only when declared and retains the saved card until the last owner is deleted", () => {
  const db = library();
  for (let mask = 0; mask < 16; mask++) {
    const [first, second] = ["a", "b"].map(k => db.createSource(newSource(k + mask)));
    const canonicalIdentity = "doi:10.1000/" + mask;
    const a = { ...card(first, "a" + mask), canonicalIdentity }, b = { ...card(second, "b" + mask), canonicalIdentity };
    const shared = Boolean(mask & 1), read = Boolean(mask & 2), favorite = Boolean(mask & 4);
    db.saveEntries([a], { identityNamespaces: ["doi"] });
    db.markRead(a.id, read); db.markFavorite(a.id, favorite);
    db.articles.save(a.id, body(a));
    expect(db.saveEntries([b], { identityNamespaces: shared ? ["doi"] : [] })).toBe(shared ? 0 : 1);
    const [removed, remaining] = mask & 8 ? [second, first] : [first, second];
    db.deleteSource(removed.id);
    const survives = shared || remaining === first;
    expect(db.getEntry(a.id)).toEqual(survives
      ? expect.objectContaining({ sourceId: remaining.id, read, favorite, title: a.title }) : undefined);
    expect(db.articles.hasOriginal(a.id)).toBe(survives);
    db.deleteSource(remaining.id);
    expect(db.listEntries()).toEqual([]);
    expect(db.articles.save(a.id, body(a))).toBe(false);
    expect(db.articles.read(a.id)).toBeUndefined();
  }
});

// 8e5ad2e, 8c9733f
it("bounds persisted retry attempts, leaves refusals terminal and never reopens an original after late failure", () => {
  const db = library(), source = db.createSource(newSource("retry")), store = db.articles;
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2025, 0, 1));
  const permanent = ["http_401", "http_403", "http_404", "http_410", "robots_disallowed", "access_challenge"];
  for (const failure of [...permanent, "network", "http_429", "http_503", "timeout"]) {
    const entry = card(source, failure);
    db.saveEntries([entry]);
    store.reconcileSource(source.id);
    for (let i = 0; i < 3; i++) {
      const job = store.nextAcquisition(entry.id)!;
      expect(job).toMatchObject({ entry_id: entry.id, attempts: i });
      const base = store.documentVersion(entry)!;
      expect(store.beginAcquisition(job)).toBe(true);
      expect(store.beginAcquisition(job)).toBe(false);
      store.finishAttempt(entry, i + 1, base, failure);
      store.recover(); store.reconcileSource(source.id);
      expect(store.nextAcquisition()).toBeUndefined();
      if (permanent.includes(failure) || i === 2) {
        store.retryTransient();
        expect(store.nextAcquisition()).toBeUndefined();
        expect(store.nextAcquisitionRetry()).toBeUndefined();
        break;
      }
      const due = Date.now() + (i ? 300_000 : 60_000);
      expect(store.nextAcquisitionRetry()).toBe(due);
      now.mockReturnValue(due);
    }
    expect(store.originalAction(entry, true) === "inline").toBe(failure === "http_403");
    const base = store.documentVersion(entry)!;
    store.save(entry.id, body(entry));
    store.finishAttempt(entry, 1, base, failure);
    expect(store.acquisitionState(entry)).toBe("done");
    expect(store.nextAcquisition()).toBeUndefined();
  }
});

// 769267f c426d58 b4b92b1
it("preserves the existing schedule across repeated subscription and metadata edits, expediting only eligible failures", () => {
  const db = library();
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2025, 0, 1));
  for (let failures = 0; failures < 10; failures++) for (const offline of [true, false]) {
    let source = db.createSource(newSource(String(failures) + offline));
    for (let i = 0; i < failures; i++) source = db.markFailure(source, offline ? "offline" : "parser");
    const revision = db.getLibraryRevision();
    now.mockReturnValue(Date.now() + 1);
    expect(db.setSubscribed(source.id, true)).toEqual(source);
    expect(db.getLibraryRevision()).toBe(revision);
    db.updateSourceSettings(source.id, { title: "new", kind: "rss", pollingEnabled: true });
    expect(db.getSource(source.id)?.nextCheckAt).toBe(source.nextCheckAt);
    db.expediteNetworkFailures(["offline"]);
    expect(db.getSource(source.id)?.nextCheckAt).toBe(offline && failures ? Date.now() : source.nextCheckAt);
    db.pauseSource(source.id, "paused");
    expect(db.expediteNetworkFailures(["paused"])).toBe(0);
  }
});

// f120a23 8483e11
it("admits calibration only on subscribed generic sources and resets validators even on identical replay", () => {
  const db = library();
  for (const kind of ["generic", "manual", "rss", "zhihu", "zhihu_follow", "academic"] as const) {
    for (const subscribed of [true, false]) {
      const source = db.createSource({ ...newSource(kind + subscribed), kind });
      if (!subscribed) db.setSubscribed(source.id, false);
      const apply = () => db.updateCalibratedRule(source.id, { version: 1, itemRootSelector: "article" });
      for (const etag of ["old", "new"]) {
        const before = db.markSuccess(db.getSource(source.id)!, { etag, lastModified: "old", validatorUrl: source.url });
        if (kind === "generic" && subscribed) {
          apply();
          expect(db.getSource(source.id)).toMatchObject({ etag: undefined, validatorUrl: undefined, lastModified: undefined });
        } else {
          expect(apply).toThrow();
          expect(db.getSource(source.id)).toEqual(before);
        }
      }
    }
  }
});

// 2024a6c
it("delivers identical increasing revision sequences to remaining observers under reentrant writes and rollback", () => {
  const db = library();
  for (let depth = 1; depth <= 6; depth++) {
    const first: number[] = [], second: number[] = [];
    const remove = db.onLibraryChanged(revision => {
      first.push(revision);
      if (first.length < depth) db.createSource(newSource(depth + "-" + first.length));
    });
    const detach = db.onLibraryChanged(revision => second.push(revision));
    db.createSource(newSource(depth + "-0"));
    expect(() => db.writeTransaction(() => { db.createSource(newSource("rollback")); throw new Error("abort"); })).toThrow("abort");
    db.publishChanges();
    expect(second).toHaveLength(depth);
    expect(first).toEqual(second);
    expect(second.every((r, i) => !i || r > second[i - 1])).toBe(true);
    remove(); detach();
  }
});
