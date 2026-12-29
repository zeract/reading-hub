import type { ReadingDatabase } from "./database";
import { ArticlePersistenceContentError, databaseWriteMethods, libraryQueries, rewriteMethods, libraryWriteErrors } from "./library-write-contract";
import {SyncCancelledError} from "./sync-state";
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { ArticleStore } from "./persistence/article-store";
import { migrateDatabaseSchema } from "./persistence/schema";
import { inspectPreview, libraryFiles, openStartupPreview, resolveDataLocation, verifyActiveLibrary, type DataLocationResolverOptions } from "./data-location-migration";
import { checkLibraryIdentity, checkLibrarySnapshot, checkPreviewSnapshot, consumeCleanCheck, snapshotLibrary, updatedLibrarySnapshot, type LibrarySnapshot } from "./library-checkpoint";
import { StorageFailure, storageFailureKind } from "./storage-failure";

const methods = new Set<keyof ArticleStore>([
  "read", "save", "documentVersion", "commitRead", "releaseAttempt", "finishAttempt", "acquisitionState", "originalAction", "excerptRecoveryVersion", "stopExcerptRecovery", "saveRecoveredOriginal", "registerImage", "ownsImage", "hasOriginal", "hasOriginalForUrl", "reuseImage",
  "imageReferrer", "image", "imageBytes", "hasImage", "saveImage", "enqueue", "reconcileSource", "retryAuthentication",
  "recover", "pendingMedia", "nextAcquisition", "nextAcquisitionRetry", "beginMedia", "beginAcquisition",
  "finishAcquisition", "finishMedia", "retryTransient"
]);
let database: ReadingDatabase | undefined;
let inspection: Awaited<ReturnType<typeof openStartupPreview>>;
const startup: LibrarySnapshot | undefined = workerData.preview;
let preview = startup;
let pendingRecheck: string | undefined;
let storageFault = false;
let pendingPreparation: LibrarySnapshot | undefined;
const previewMethods = new Set(["read", "imageBytes", "originalAction", "excerptRecoveryVersion", "rewrite:get",
  ...libraryQueries.map(name => "query:" + name)]);
let queue = Promise.resolve();
async function openServingDatabase(): Promise<ReadingDatabase> {
  if (!database) {
    // The short-lived validator never loads document parsers.
    const { ReadingDatabase } = await import("./database");
    if (preview) checkPreviewSnapshot(preview);
    database = new ReadingDatabase(workerData.databasePath, preview ? "readonly" : "initialize");
  }
  return database;
}

async function enableWrites(snapshot: LibrarySnapshot): Promise<LibrarySnapshot | undefined> {
  const { ReadingDatabase } = await import("./database");
  const changed = checkPreviewSnapshot(snapshot);
  if (changed) return changed;
  const writer = new ReadingDatabase(snapshot.databasePath, "verified");
  try {
    const changedOnOpen = checkPreviewSnapshot(snapshot);
    if (changedOnOpen) return changedOnOpen;
    database?.close();
    database = writer;
    preview = undefined;
  } finally {
    if (database !== writer) writer.close();
  }
}
async function prepareLibrary(options: DataLocationResolverOptions) {
  const paths = libraryFiles(options);
  const initial = pendingPreparation ?? snapshotLibrary(paths);
  if (!pendingPreparation) consumeCleanCheck(initial);
  pendingPreparation = undefined;
  const current = snapshotLibrary(paths);
  if (current.files.length !== initial.files.length || current.files.some((file, i) =>
    file.path !== initial.files[i].path || file.stamp !== initial.files[i].stamp)) throw new Error();
  const resolution = await resolveDataLocation(options);
  if (resolution.kind === "blocked" || resolution.kind === "ambiguous") return resolution;

  // Only a verified migration may replace a database. Missing or changed
  // files between preflight, backup and DDL must never turn into a fresh DB.
  const before = resolution.kind === "migrated" ? updatedLibrarySnapshot(initial) : initial;
  await mkdir(path.dirname(resolution.databasePath), { recursive: true });
  checkLibrarySnapshot(before);
  const fresh = resolution.kind === "fresh";
  const db = new Database(resolution.databasePath, { fileMustExist: !fresh });
  try {
    if (!fresh) checkLibrarySnapshot(before);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    migrateDatabaseSchema(db);
  } finally { db.close(); }
  if (!fresh) checkLibraryIdentity(before);
  const snapshot = updatedLibrarySnapshot(before);
  // inspectLibrary already verified an unchanged canonical file. Recheck
  // after creation, migration or any changes made by structural repairs.
  if (resolution.kind !== "canonical" || before.files.some((file, i) => file.stamp !== snapshot.files[i].stamp)) {
    verifyActiveLibrary(snapshot);
    checkLibrarySnapshot(snapshot);
  }
  // Populated historical copies always require the ownership protocol.
  snapshot.requiresResolution = resolution.kind === "migrated" || resolution.kind === "canonical" &&
    resolution.legacyLibraries.some(library => library.counts?.userStateRows);
  return { ...resolution, snapshot };
}
function shutdownSnapshot(): LibrarySnapshot | undefined {
  if (!startup || startup.requiresResolution || preview || !database || storageFault || Atomics.load(workerData.integrityFailed, 0)) return;
  try {
    checkLibraryIdentity(startup);
    if (database.checkpointForShutdown()) {
      const snapshot = updatedLibrarySnapshot(startup);
      checkLibraryIdentity(startup);
      return snapshot;
    }
  } catch { /* A checkpoint is optional. Leave recovery to SQLite and force a full check. */ }
}

parentPort!.on("message", (request: { id: number; method: string; args: unknown[] }) => {
  queue = queue.then(async () => {
    try {
      let value: unknown;
      if (request.method === "close") {
        try {
          value = shutdownSnapshot();
          inspection?.close();
          database?.close();
          parentPort!.postMessage({ id: request.id, value });
        } finally { parentPort!.close(); }
        return;
      } else if (request.method === "checkActive") {
        if (workerData.databasePath || inspection) throw new Error();
        const [snapshot, failed] = request.args as [LibrarySnapshot, Int32Array];
        try { verifyActiveLibrary(snapshot); }
        catch (error) { Atomics.store(failed, 0, 1); throw error; }
      } else if (request.method === "preflight") {
        if (workerData.databasePath || inspection) throw new Error();
        const options = request.args[0] as DataLocationResolverOptions;
        const initial = snapshotLibrary(libraryFiles(options));
        inspection = await openStartupPreview(options, initial);
        if (!inspection) pendingPreparation = initial;
        value = inspection?.snapshot;
      } else if (request.method === "recheckPreview") {
        const [candidate] = request.args as [LibrarySnapshot];
        if (workerData.databasePath || inspection || candidate.lastFullCheckAt !== undefined || candidate.allowStatusRecheck) {
          throw new Error();
        }
        inspection = await inspectPreview(candidate);
        if (!inspection) throw new StorageFailure("changed");
        inspection.verify();
        value = Date.now();
      } else if (request.method === "verifyPreview") {
        if (!inspection) throw new Error();
        inspection.verify();
        value = inspection.snapshot.lastFullCheckAt ?? Date.now();
      } else if (request.method === "openPreview") {
        if (!preview || preview.databasePath !== workerData.databasePath) throw new Error();
        await openServingDatabase();
      } else if (request.method === "enableWrites") {
        if (!preview || preview.databasePath !== workerData.databasePath || request.args[0] !== pendingRecheck) throw new Error();
        const candidate = await enableWrites(preview);
        if (candidate) {
          // Bind the only remaining handoff to the exact files seen here.
          // Any further drift fails, even if only the status time changes.
          preview = candidate;
          pendingRecheck = candidate.files[0].stamp;
          value = candidate;
        }
      } else if (request.method === "prepare") {
        if (workerData.databasePath || inspection) throw new Error();
        value = await prepareLibrary(request.args[0] as DataLocationResolverOptions);
      } else {
        if (!workerData.databasePath || (preview && !previewMethods.has(request.method))) throw new Error();
        const [namespace,name]=request.method.includes(":")?request.method.split(":"):["article",request.method];
        const allowed = namespace === "query" ? libraryQueries : namespace === "database" ? databaseWriteMethods
          : namespace === "rewrite" ? rewriteMethods : namespace === "article" ? [...methods] : [];
        if(!(allowed as readonly string[]).includes(name))throw new Error();
        const db = await openServingDatabase();
        const owner = namespace === "rewrite" ? db.rewrites : namespace === "article" ? db.articles : db;
        // A failed maintenance scan also stops work already queued in this
        // worker, before the host receives the error and drains the services.
        if (Atomics.load(workerData.integrityFailed, 0)) throw new Error();
        const operation=Reflect.get(owner,name) as (...args:unknown[])=>unknown;
        value=operation.apply(owner,request.args);
        if (request.method === "database:runStartupMaintenance" &&
            (value as ReturnType<ReadingDatabase["runStartupMaintenance"]>).failures.length) storageFault = true;
      }
      parentPort!.postMessage({ id: request.id, value });
    } catch (error) {
      if (error instanceof Database.SqliteError && !error.code.startsWith("SQLITE_CONSTRAINT")) storageFault = true;
      // Never return SQLite paths, bound parameters or source/model payloads.
      parentPort!.postMessage({ id: request.id, error: error instanceof Error && libraryWriteErrors.some(message=>message===error.message) ? "domain" : error instanceof SyncCancelledError ? "cancelled" : error instanceof ArticlePersistenceContentError ? "content" : "storage",
        kind: storageFailureKind(error),
        ...(error instanceof ArticlePersistenceContentError || error instanceof Error && libraryWriteErrors.some(message=>message===error.message) ? { message: error.message } : {}) });
    }
  });
});
