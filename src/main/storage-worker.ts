import type { ReadingDatabase } from "./database";
import { ArticlePersistenceContentError, databaseWriteMethods, libraryQueries, rewriteMethods, libraryWriteErrors } from "./library-write-contract";
import {SyncCancelledError} from "./sync-state";
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { ArticleStore } from "./persistence/article-store";
import { migrateDatabaseSchema } from "./persistence/schema";
import { checkLibrarySnapshot, openStartupPreview, resolveDataLocation, type DataLocationResolverOptions, type LibrarySnapshot } from "./data-location-migration";

const methods = new Set<keyof ArticleStore>([
  "read", "save", "documentVersion", "commitRead", "releaseAttempt", "finishAttempt", "acquisitionState", "excerptRecoveryVersion", "stopExcerptRecovery", "saveRecoveredOriginal", "registerImage", "ownsImage", "hasOriginal", "hasOriginalForUrl", "reuseImage",
  "imageReferrer", "image", "imageBytes", "hasImage", "saveImage", "enqueue", "reconcileSource", "retryAuthentication",
  "recover", "pendingMedia", "nextAcquisition", "nextAcquisitionRetry", "beginMedia", "beginAcquisition",
  "finishAcquisition", "finishMedia", "retryTransient"
]);
let database: ReadingDatabase | undefined;
let inspection: Awaited<ReturnType<typeof openStartupPreview>>;
let preview: LibrarySnapshot | undefined = workerData.preview;
const previewMethods = new Set(["read", "imageBytes", "excerptRecoveryVersion", "rewrite:get",
  ...libraryQueries.map(name => "query:" + name)]);
let queue = Promise.resolve();
async function openServingDatabase(): Promise<ReadingDatabase> {
  if (!database) {
    // The short-lived validator never loads document parsers.
    const { ReadingDatabase } = await import("./database");
    if (preview) checkLibrarySnapshot(preview);
    database = new ReadingDatabase(workerData.databasePath, preview ? "readonly" : "initialize");
  }
  return database;
}
function open(file: string): Database.Database {
  const db = new Database(file);
  try { db.pragma("journal_mode = WAL"); db.pragma("foreign_keys = ON"); return db; }
  catch (error) { db.close(); throw error; }
}
parentPort!.on("message", (request: { id: number; method: string; args: unknown[] }) => {
  queue = queue.then(async () => {
    try {
      let value: unknown;
      if (request.method === "close") {
        inspection?.close(); database?.close(); parentPort!.postMessage({ id: request.id }); parentPort!.close(); return;
      } else if (request.method === "preflight") {
        if (workerData.databasePath || inspection) throw new Error();
        inspection = await openStartupPreview(request.args[0] as DataLocationResolverOptions);
        value = inspection?.snapshot;
      } else if (request.method === "verifyPreview") {
        if (!inspection) throw new Error();
        inspection.verify();
      } else if (request.method === "openPreview") {
        if (!preview || preview.databasePath !== workerData.databasePath) throw new Error();
        await openServingDatabase();
      } else if (request.method === "enableWrites") {
        if (!preview || preview.databasePath !== workerData.databasePath) throw new Error();
        const { ReadingDatabase } = await import("./database");
        checkLibrarySnapshot(preview);
        const writer = new ReadingDatabase(preview.databasePath, "verified");
        try {
          checkLibrarySnapshot(preview);
          database?.close();
        } catch (error) {
          writer.close();
          throw error;
        }
        database = writer;
        preview = undefined;
      } else if (request.method === "prepare") {
        if (workerData.databasePath || inspection) throw new Error();
        const options = request.args[0] as DataLocationResolverOptions;
        const resolution = await resolveDataLocation(options);
        if (["fresh", "canonical", "migrated"].includes(resolution.kind)) {
          await mkdir(path.dirname(resolution.databasePath), { recursive: true });
          const db = open(resolution.databasePath);
          try { migrateDatabaseSchema(db); } finally { db.close(); }
        }
        value = resolution;
      } else {
        if (!workerData.databasePath || (preview && !previewMethods.has(request.method))) throw new Error();
        const [namespace,name]=request.method.includes(":")?request.method.split(":"):["article",request.method];
        const allowed = namespace === "query" ? libraryQueries : namespace === "database" ? databaseWriteMethods
          : namespace === "rewrite" ? rewriteMethods : namespace === "article" ? [...methods] : [];
        if(!(allowed as readonly string[]).includes(name))throw new Error();
        const db = await openServingDatabase();
        const owner = namespace === "rewrite" ? db.rewrites : namespace === "article" ? db.articles : db;
        const operation=Reflect.get(owner,name) as (...args:unknown[])=>unknown;
        value=operation.apply(owner,request.args);
      }
      parentPort!.postMessage({ id: request.id, value });
    } catch (error) {
      // Never return SQLite paths, bound parameters or source/model payloads.
      parentPort!.postMessage({ id: request.id, error: error instanceof Error && libraryWriteErrors.some(message=>message===error.message) ? "domain" : error instanceof SyncCancelledError ? "cancelled" : error instanceof ArticlePersistenceContentError ? "content" : "storage",
        ...(error instanceof ArticlePersistenceContentError || error instanceof Error && libraryWriteErrors.some(message=>message===error.message) ? { message: error.message } : {}) });
    }
  });
});
