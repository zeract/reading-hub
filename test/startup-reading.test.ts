import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Sqlite from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { IPC_CHANNELS as ch } from "../src/shared/ipc";
import { withArticleDocument } from "../src/main/article-document";
import { createApplicationServices } from "../src/main/app-services";
import { ReadingDatabase } from "../src/main/database";
import { registerIpcHandlers } from "../src/main/ipc-handlers";
import { StorageWorkerClient } from "../src/main/storage-worker-client";

const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>());
vi.mock("electron", () => ({
  ipcMain: { handle: (name: string, callback: any) => handlers.set(name, callback), removeHandler: (name: string) => handlers.delete(name) },
  BrowserWindow: { fromWebContents: (webContents: unknown) => ({ webContents, isDestroyed: () => false }) }, session: {}, shell: {}
}));
vi.mock("../src/main/network", () => ({ configureChromiumNetwork: vi.fn(), chromiumFetch: vi.fn() }));
vi.mock("../src/main/storage-worker-client", async (original) => {
  const { storageWorkerFixture } = await import("./helpers/storage-worker-fixture");
  return storageWorkerFixture(await original());
});

const image = "https://example.org/reader.gif";
const gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  handlers.clear();
  vi.restoreAllMocks();
});

async function fixture(scenario?: "foreign-key" | "denied-feed") {
  const directory = mkdtempSync(join(tmpdir(), "startup-reading-"));
  const file = join(directory, "reading-hub.sqlite");
  const db = new ReadingDatabase(file);
  const source = db.createSource({ title: "Fixture", kind: "rss", url: "https://example.org/feed", pollingEnabled: true });
  const entry = { id: "local", sourceId: source.id, url: "https://example.org/local", canonicalUrl: "https://example.org/local",
    title: "Local", contentHash: "fixture", read: false, favorite: false, createdAt: 200 };
  db.saveEntries([entry, { ...entry, id: "missing", url: "https://example.org/missing", canonicalUrl: "https://example.org/missing" }]);
  db.articles.save(entry.id, withArticleDocument({ entryId: entry.id, url: entry.url, title: entry.title, renderProfile: "standard",
    contentMode: scenario === "denied-feed" ? "feed_body" : "article",
    contentHtml: '<p>Stored article</p><img src="' + image + '">' }));
  if (scenario === "denied-feed") {
    db.articles.enqueue(entry.id);
    db.articles.finishAcquisition(entry.id, "robots_disallowed");
  }
  db.articles.saveImage(entry.id, image, "data:image/gif;base64," + gif);
  db.beginLibrarySession(100);
  db.rewrites.enqueue(entry.id, { provider: "deepseek", model: "fixture", effort: "default" });
  db.close();
  const raw = new Sqlite(file);
  const old = JSON.stringify({markdown:"旧稿",provider:"deepseek",model:"fixture",createdAt:1,sourceUrl:entry.url,
    sourceTitle:"Title",sourceHash:"hash",promptVersion:7});
  raw.prepare("UPDATE article_rewrites SET status='complete',result_json=? WHERE entry_id=?").run(old, entry.id);
  if (scenario === "foreign-key") {
    raw.pragma("foreign_keys = OFF");
    raw.exec("INSERT INTO article_acquisitions(entry_id) VALUES ('orphan')");
  }
  raw.close();

  const check = new StorageWorkerClient();
  const snapshot = await check.preflight({ canonicalDirectory: directory, legacyDirectories: [] });
  expect(snapshot).toBeDefined();
  // Pause the actual SQLite validator until the test releases it. The serving
  // worker and IPC handlers run unchanged on a different connection.
  let release!: () => void;
  const verified = new Promise<void>(resolve => { release = resolve; }).then(() => check.verifyPreview()).finally(() => check.close());
  const services = await createApplicationServices(file, { kind: "preview", snapshot: snapshot!, databasePath: file, verified });
  const drain = registerIpcHandlers(services);
  const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, send: vi.fn() });
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!({ sender }, ...args);
  const state = () => {
    const sql = new Sqlite(file, { readonly: true, fileMustExist: true });
    try {
      return sql.prepare(`SELECT is_read, is_favorite, last_visit_at, result_json,
        (SELECT COUNT(*) FROM rewrite_migration_backups) AS backups,
        (SELECT COUNT(*) FROM article_acquisitions) AS jobs
        FROM entries, library_state, article_rewrites WHERE entries.id='local'`).get();
    } finally { sql.close(); }
  };
  cleanups.push(async () => {
    services.beginShutdown();
    release();
    await drain();
    await services.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { services, sender, invoke, release, state, old, file, drain, entry };
}

it("derives the permitted action from an existing refusal during read-only startup without mutating the local body", async () => {
  const { invoke, entry, file, state, services } = await fixture("denied-feed");
  const fetch = vi.spyOn(services.http, "getText");
  const before = state();
  const result = await invoke(ch.entry.readContent, entry.id, "feed");
  expect(result.article).toMatchObject({ contentMode: "feed_body", originalAction: "external", document: expect.anything() });
  expect(fetch).not.toHaveBeenCalled();
  expect(state()).toEqual(before);
  const db = new Sqlite(file, { readonly: true });
  try {
    const row = db.prepare("SELECT snapshot_json, state, failure FROM article_documents JOIN article_acquisitions USING(entry_id) WHERE entry_id=?").get(entry.id);
    expect(row).toMatchObject({ state: "failed", failure: "robots_disallowed", snapshot_json: expect.not.stringContaining("originalAction") });
  } finally { db.close(); }
});

it("opens saved rows, original, images and old rewrite without a single startup write, then commits marks and notifies", async () => {
  const { services, sender, invoke, release, state, old, entry } = await fixture();
  const initial = state();
  expect(initial).toMatchObject({ last_visit_at: 100, is_read: 0, is_favorite: 0, backups: 0, result_json: old });
  const mainPage = vi.spyOn(services.database, "listEntryPage");
  const mainCounts = vi.spyOn(services.database, "getLibraryCounts");
  expect(await invoke(ch.source.list)).toHaveLength(1);
  expect((await invoke(ch.entry.listPage, {})).entries).toHaveLength(2);
  expect(await invoke(ch.entry.counts)).toMatchObject({ unread: 2, favorite: 0, newArrivals: 2 });
  expect(mainPage).not.toHaveBeenCalled();
  expect(mainCounts).not.toHaveBeenCalled();
  const ready = invoke(ch.app.ready);
  const read = invoke(ch.entry.markRead, entry.id, true);
  const favorite = invoke(ch.entry.markFavorite, entry.id, true);
  expect((await invoke(ch.entry.readContent, entry.id, "first")).article.document).toBeDefined();
  const resource = await invoke(ch.entry.loadImage, entry.id, image, "photo");
  expect(Buffer.from(resource.bytes).toString("base64")).toBe(gif);
  expect(await invoke(ch.rewrite.get, entry.id)).toMatchObject({ result: { markdown: "旧稿" } });
  expect(() => services.database.markRead(entry.id, true)).toThrow();
  await expect(services.database.write("markRead", entry.id, true)).rejects.toThrow("存储工作线程");
  expect(state()).toEqual(initial);
  expect(sender.send).not.toHaveBeenCalled();
  release();
  await Promise.all([services.ready, ready, read, favorite]);
  expect(state()).toMatchObject({ is_read: 1, is_favorite: 1, backups: 0 });
  expect((await invoke(ch.entry.counts)).unread).toBe(1);
  expect(mainCounts).toHaveBeenCalledTimes(1);
  expect(sender.send).toHaveBeenCalledWith(ch.entry.changed, expect.any(Number));
  await invoke(ch.rewrite.get, entry.id);
  expect(state()).toMatchObject({ backups: 1 });
});

it("holds a read mark through a status-only change during full startup validation", async () => {
  const { services, invoke, release, state, file, entry } = await fixture();
  const initial = state();
  expect(initial).toMatchObject({ is_read: 0 });
  const read = invoke(ch.entry.markRead, entry.id, true);
  chmodSync(file, (statSync(file).mode & 0o777) ^ 0o040);
  expect(state()).toEqual(initial);
  release();
  await Promise.all([services.ready, read]);
  expect(state()).toMatchObject({ is_read: 1 });
  expect((await invoke(ch.entry.counts)).unread).toBe(1);
});

it("blocks writes, startup work and network after a failed real foreign key check, including on restart", async () => {
  const { services, invoke, release, state, file, entry } = await fixture("foreign-key");
  const initial = state();
  const start = vi.spyOn(services.articles, "start");
  const fetch = vi.spyOn(services.http, "getText");
  const outcomes = Promise.allSettled([services.ready, invoke(ch.entry.markFavorite, entry.id, true),
    invoke(ch.entry.readContent, "missing", "online"), invoke(ch.source.refresh, entry.sourceId)]);
  release();
  expect((await outcomes).map(result => result.status)).toEqual(Array(4).fill("rejected"));
  await expect(services.ready).rejects.toThrow(/检查文件与数据.*外键一致性检查失败/);
  expect(start).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(state()).toEqual(initial);
  const worker = new StorageWorkerClient();
  try {
    expect((await worker.prepare({ canonicalDirectory: join(file, ".."), legacyDirectories: [] })).kind).toBe("blocked");
  } finally { await worker.close(); }
  expect(state()).toEqual(initial);
});

it("reports a fixed startup stage and category without the SQLite message or parameters", async () => {
  const { services, release } = await fixture();
  const error = Object.assign(new Error("private path and bound values"), { code: "SQLITE_BUSY_SNAPSHOT" });
  vi.spyOn(services.rewrites, "start").mockRejectedValueOnce(error);
  const articles = vi.spyOn(services.articles, "start");
  release();
  await expect(services.ready).rejects.toThrow(/执行启动维护.*资料库正在被占用/);
  await expect(services.ready).rejects.not.toThrow(/private|bound|SQLITE/);
  expect(articles).not.toHaveBeenCalled();
});

it("cancels queued foreground work on selection changes without resuming it at handoff", async () => {
  const { services, invoke, release, entry } = await fixture();
  const fetch = vi.spyOn(services.http, "getText");
  const recover = vi.spyOn(services.articles, "recoverExcerpt");
  const inline = vi.spyOn(services.articles, "inlineOriginalVersion");
  const page = invoke(ch.entry.originalPage, "open", entry.id, "panel", { x: 10, y: 90, width: 600, height: 700 });
  await invoke(ch.entry.originalPage, "close", entry.id, "panel");
  await expect(page).resolves.toBeUndefined();
  expect(inline).not.toHaveBeenCalled();
  const remote = invoke(ch.entry.readContent, "missing", "remote");
  const refresh = invoke(ch.entry.readContent, entry.id, "refresh", true);
  const excerpt = invoke(ch.entry.readContent, entry.id, "excerpt", "recover-excerpt");
  for (const id of ["remote", "refresh", "excerpt"]) await invoke(ch.entry.cancelRead, id);
  for (const request of [remote, refresh, excerpt]) await expect(request).resolves.toEqual({ kind: "cancelled" });
  release();
  await services.ready;
  expect(fetch).not.toHaveBeenCalled();
  expect(recover).not.toHaveBeenCalled();
});

it("drains accepted marks on quit without starting background services or rewaking closed windows", async () => {
  const { services, invoke, release, drain, state, entry } = await fixture();
  const start = vi.spyOn(services.articles, "start");
  const sync = vi.spyOn(services.sync, "syncSource");
  const read = invoke(ch.entry.markRead, entry.id, true);
  const remote = invoke(ch.source.refresh, entry.sourceId).catch((error: Error) => error);
  services.beginShutdown();
  const drained = drain();
  expect(() => invoke(ch.entry.markFavorite, entry.id, true)).toThrow("正在退出");
  release();
  await Promise.all([read, drained, services.ready]);
  await services.close();
  expect(await remote).toBeInstanceOf(Error);
  expect(start).not.toHaveBeenCalled();
  expect(sync).not.toHaveBeenCalled();
  expect(state()).toMatchObject({ last_visit_at: 100, is_read: 1, is_favorite: 0 });
});

it("orders a burst larger than the worker mailbox and keeps the final state after shutdown", async () => {
  const { services, invoke, release, drain, state, entry } = await fixture();
  const writes = Array.from({ length: 75 }, (_, i) => invoke(ch.entry.markFavorite, entry.id, i % 2 === 0));
  expect(state()).toMatchObject({ is_favorite: 0 });
  services.beginShutdown();
  const drained = drain();
  release();
  await Promise.all([...writes, drained]);
  await services.close();
  expect(state()).toMatchObject({ is_favorite: 1 });
});

it("does not apply a delayed mark to an entry replaced by startup maintenance", async () => {
  const { services, invoke, release, file, state, entry } = await fixture();
  const run = services.database.write.bind(services.database);
  vi.spyOn(services.database, "write").mockImplementation((method, ...args) => {
    if (method === "runStartupMaintenance") {
      const sql = new Sqlite(file);
      try { sql.exec("UPDATE entries SET original_url='https://example.org/changed' WHERE id='local'"); }
      finally { sql.close(); }
    }
    return Reflect.apply(run, services.database, [method, ...args]);
  });
  const favorite = invoke(ch.entry.markFavorite, entry.id, true);
  const recover = vi.spyOn(services.articles, "recoverExcerpt");
  const excerpt = invoke(ch.entry.readContent, entry.id, "recover", "recover-excerpt");
  const result = Promise.allSettled([favorite, excerpt]);
  release();
  await services.ready;
  expect((await result).map(item => item.status)).toEqual(["rejected", "rejected"]);
  expect(recover).not.toHaveBeenCalled();
  expect(state()).toMatchObject({ is_favorite: 0 });
});
