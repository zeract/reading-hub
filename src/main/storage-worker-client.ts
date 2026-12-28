import type {ReadingDatabase} from "./database";
import type {RewriteStore} from "./persistence/rewrite-store";
import { ArticlePersistenceContentError, type DatabaseWriteMethod, type LibraryQuery, type RewriteMethod } from "./library-write-contract";
import {SyncCancelledError} from "./sync-state";
import { Worker } from "node:worker_threads";
import path from "node:path";
import type { ArticleStore } from "./persistence/article-store";
import type { DataLocationResolverOptions, DataLocationResolution } from "./data-location-migration";
import type { LibrarySnapshot } from "./library-checkpoint";
import { StorageFailure, type StorageFailureKind } from "./storage-failure";

type RejectedLocation = Extract<DataLocationResolution, { kind: "ambiguous" | "blocked" }>;
type PreparedLocation = Exclude<DataLocationResolution, RejectedLocation> & { snapshot: LibrarySnapshot };

type StoreMethod = keyof ArticleStore;
type Pending = { resolve(value: unknown): void; reject(error: Error): void };

/** Host-only RPC. The worker owns its connection and serializes accepted work.
 * No SQL, credentials, or remote code can cross this boundary. */
export class StorageWorkerClient {
  private worker?: Worker;
  private readonly pending = new Map<number, Pending>();
  private sequence = 0;
  private closing = false;
  private failure?: Error;
  private closePromise?: Promise<void>;
  private exited = Promise.resolve();
  private readonly integrityFailed = new Int32Array(new SharedArrayBuffer(4));
  private checkpoint?: LibrarySnapshot;
  private handoff?: Promise<number | undefined>;
  get closedSnapshot(): LibrarySnapshot | undefined { return this.checkpoint; }
  constructor(private readonly databasePath?: string, private readonly workerFile = path.join(__dirname, "storage-worker.js"),
    private readonly preview?: LibrarySnapshot) {}
  private connect(): void {
    if (this.worker) return;
    const worker = this.worker = new Worker(this.workerFile, { workerData: { databasePath: this.databasePath, preview: this.preview, integrityFailed: this.integrityFailed } });
    worker.on("message", (reply: { id: number; value?: unknown; error?: "content" | "storage" | "cancelled" | "domain"; message?: string; kind?: StorageFailureKind }) => {
      const task = this.pending.get(reply.id);
      if (!task) return;
      this.pending.delete(reply.id);
      if (reply.error) task.reject(reply.error === "domain" ? new Error(reply.message) : reply.error === "cancelled" ? new SyncCancelledError("来源配置已更新，已取消旧的同步结果。") : reply.error === "content"
        ? new ArticlePersistenceContentError(reply.message) : new StorageFailure(reply.kind ?? "storage"));
      else task.resolve(reply.value);
    });
    worker.on("error", () => this.fail());
    this.exited = new Promise(resolve => worker.once("exit", code => {
      if (!this.closing || code !== 0 || this.pending.size) this.fail();
      resolve();
    }));
  }
  call<K extends StoreMethod>(method: K, ...args: Parameters<ArticleStore[K]>): Promise<ReturnType<ArticleStore[K]>> {
    return this.send(method, args) as Promise<ReturnType<ArticleStore[K]>>;
  }
  query<K extends LibraryQuery>(method: K, ...args: Parameters<ReadingDatabase[K]>): Promise<ReturnType<ReadingDatabase[K]>> {
    return this.send("query:" + method, args) as Promise<ReturnType<ReadingDatabase[K]>>;
  }
  database<K extends DatabaseWriteMethod>(method:K,...args:Parameters<ReadingDatabase[K]>):Promise<ReturnType<ReadingDatabase[K]>>{
    return this.send("database:"+method,args) as Promise<ReturnType<ReadingDatabase[K]>>;
  }
  rewrite<K extends RewriteMethod>(method:K,...args:Parameters<RewriteStore[K]>):Promise<ReturnType<RewriteStore[K]>>{
    return this.send("rewrite:"+method,args) as Promise<ReturnType<RewriteStore[K]>>;
  }
  prepare(options: Omit<DataLocationResolverOptions, "now">): Promise<PreparedLocation | RejectedLocation> {
    return this.send("prepare", [options]) as Promise<PreparedLocation | RejectedLocation>;
  }
  preflight(options: Omit<DataLocationResolverOptions, "now">): Promise<LibrarySnapshot | undefined> {
    return this.send("preflight", [options]) as Promise<LibrarySnapshot | undefined>;
  }
  verifyPreview(): Promise<number> { return this.send("verifyPreview", []) as Promise<number>; }
  async checkIntegrity(): Promise<void> {
    if (!this.preview || this.closing || this.failure) throw new StorageFailure("worker");
    const validator = new StorageWorkerClient(undefined, this.workerFile);
    try {
      try { await validator.send("checkActive", [this.preview, this.integrityFailed]); }
      finally { await validator.close(); }
    } catch (error) {
      Atomics.store(this.integrityFailed, 0, 1);
      throw error;
    }
  }
  async openPreview(): Promise<void> { await this.send("openPreview", []); }
  enableWrites(): Promise<number | undefined> {
    if (this.closing || this.failure) return Promise.reject(this.failure ?? new StorageFailure("worker"));
    return this.handoff ??= this.admitWriter();
  }
  private async admitWriter(): Promise<number | undefined> {
    const candidate = await this.send("enableWrites", []) as LibrarySnapshot | undefined;
    if (!candidate) return;
    // Keep the serving connection read-only and responsive during the one
    // replacement scan. Do not replay startup maintenance or any writes.
    console.info("Reading Hub 资料库文件状态时间已变化，正在只读复检。");
    const validator = new StorageWorkerClient(undefined, this.workerFile);
    let checked: number;
    try { checked = await validator.send("recheckPreview", [candidate]) as number; }
    finally { await validator.close(); }
    if (!Number.isSafeInteger(checked) || checked <= 0) throw new StorageFailure("worker");
    await this.send("enableWrites", [candidate.files[0].stamp]);
    return checked;
  }
  private send(method: string, args: unknown[], closing = false): Promise<unknown> {
    if (this.failure || this.closing && !closing) return Promise.reject(this.failure ?? new StorageFailure("worker"));
    // Downloads already have bounded concurrency; also bound host admission.
    if (!closing && method !== "enableWrites" && this.pending.size >= 64) return Promise.reject(new Error("本地保存任务繁忙，请稍后重试。"));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      try {
        this.connect();
        this.pending.set(id, { resolve, reject });
        this.worker!.postMessage({ id, method, args });
      }
      catch { this.pending.delete(id); reject(new StorageFailure("worker")); }
    });
  }
  private fail(): void {
    this.failure ??= new StorageFailure("worker");
    for (const task of this.pending.values()) task.reject(this.failure);
    this.pending.clear();
  }
  close(): Promise<void> {
    if (!this.closePromise) {
      this.closing = true;
      this.closePromise = (async () => {
        // A validator may still own a read transaction after the serving
        // worker has answered the initial handoff request.
        await this.handoff?.catch(() => undefined);
        let snapshot: LibrarySnapshot | undefined;
        try { if (this.worker && !this.failure) snapshot = await this.send("close", [], true) as LibrarySnapshot | undefined; }
        finally { await this.exited; }
        if (this.failure) throw this.failure;
        this.checkpoint = snapshot;
      })();
    }
    return this.closePromise;
  }
}

export type PreviewStartup = {
  kind: "preview";
  databasePath: string;
  snapshot: LibrarySnapshot;
  /** Time of the last successful full scan, never the time of a fast start. */
  verified: Promise<number>;
  prepared?: PreparedLocation;
};

/** The full scan stays on a separate worker so reads never queue behind it.
 * A prepared library has already completed all required checks and upgrades. */
export async function prepareStartupLibrary(options: Omit<DataLocationResolverOptions, "now">,
  worker = new StorageWorkerClient()): Promise<RejectedLocation | PreviewStartup> {
  let background = false;
  try {
    const snapshot = await worker.preflight(options);
    if (!snapshot) {
      const prepared = await worker.prepare(options);
      if (prepared.kind === "blocked" || prepared.kind === "ambiguous") return prepared;
      return { kind: "preview", databasePath: prepared.databasePath, snapshot: prepared.snapshot, verified: Promise.resolve(Date.now()), prepared };
    }
    const verified = worker.verifyPreview().finally(() => worker.close());
    // An invalid small database may fail before the service modules load.
    void verified.catch(() => undefined);
    background = true;
    return { kind: "preview", databasePath: snapshot.databasePath, snapshot, verified };
  } finally {
    if (!background) await worker.close();
  }
}
