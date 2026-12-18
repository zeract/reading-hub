import type { CollectedArticleBody, Entry, ReaderArticle, Source } from "../shared/types";
import { WeightedLruCache } from "./weighted-lru-cache";
import { isFeedDocument, isReaderSummaryContent } from "../shared/types";
import { assertPublicUrl, canonicalizeUrl } from "../shared/url";
import { ArticleReader, createFeedSummaryArticle, type ReaderReadOptions } from "./article-reader";
import { withArticleDocument } from "./article-document";
import { awaitWithAbort, combineAbortSignals, throwIfAborted } from "./cancellation";
import type { ReadingDatabase } from "./database";
import type { PublicHttpClient } from "./http";
import { ArticlePersistenceContentError, articleImageUrls, type ArticleStore } from "./persistence/article-store";
import { readerImageFailure } from "./reader-image-retry";
import { SharedTaskMap } from "./shared-task-map";
import { acquisitionFailure, fallbackAcquisitionFailure } from "./article-acquisition";
import type { StorageWorkerClient } from "./storage-worker-client";
import type { RenderedPage } from "./rendered-document";
import type { ReaderDiagnostic } from "./reader-diagnostics";
import type {ReaderImageResource} from '../shared/reader-image';

type ArticleStorage = Pick<StorageWorkerClient, "call" | "close">;
function inlineStorage(store: ArticleStore): ArticleStorage {
  return { call: async <K extends keyof ArticleStore>(method: K, ...args: Parameters<ArticleStore[K]>): Promise<ReturnType<ArticleStore[K]>> => Reflect.apply(store[method], store, args), close: async () => undefined };
}

type AcquiredArticle = { article: ReaderArticle; failure?: string };

/** Local library ownership around the existing acquisition pipeline. No second extractor or renderer. */
export class ArticleLibrary {
  private readonly controller = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private worker?: Promise<void>;
  private requested = false;
  private started = false;
  private readonly reads = new SharedTaskMap<AcquiredArticle>();
  private readonly recoveryCooldown = new WeightedLruCache<string, { until: number; denied?: string }>({
    maxEntries: 512, maxWeight: 512, weight: () => 1, expiresAt: item => item.until
  });
  private readonly acquisitionWaiters = new Set<(entryId?: string) => void>();
  private readonly activeReads = new Set<Promise<ReaderArticle>>();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private initialization?: Promise<void>;
  private readonly storage: ArticleStorage;
  constructor(private readonly db: ReadingDatabase, private readonly reader: ArticleReader, private readonly http: PublicHttpClient, storage?: ArticleStorage, private readonly ownsStorage = true) {
    // In-memory fixtures keep their single connection; production always injects a worker.
    this.storage = storage ?? inlineStorage(db.articles);
  }

  start(): Promise<void> {
    this.started = true;
    const ready = this.initialize();
    this.wake();
    return ready;
  }
  private initialize(): Promise<void> {
    return this.initialization ??= (async () => {
      await this.storage.call("recover");
      await this.storage.call("retryTransient", false);
    })();
  }
  beginShutdown(): void {
    clearTimeout(this.retryTimer);
    this.controller.abort(new Error("应用正在退出，已取消正文保存请求。"));
  }
  async close(): Promise<void> {
    this.beginShutdown();
    await Promise.allSettled([...this.pending, this.worker]);
    // A cancelled waiter can settle before its shared transport finishes
    // cleanup. Drain those readers before the owner closes SQLite/app services.
    await Promise.allSettled([...this.activeReads]);
    await this.reader.close?.();
    if(this.ownsStorage)await this.storage.close();
  }
  onNetworkRestored(): Promise<void> { return this.maintain("retryTransient"); }
  onSourceAuthenticated(sourceId: string): Promise<void> { return this.maintain("retryAuthentication", sourceId); }
  private maintain<K extends "retryTransient" | "retryAuthentication">(method: K, ...args: Parameters<ArticleStore[K]>): Promise<void> {
    return this.work(undefined, async signal => { await this.storage.call(method, ...args); throwIfAborted(signal); this.wake(); })
      .catch(error => { if (!this.controller.signal.aborted) throw error; });
  }

  read(entry: Entry, source?: Source, options?: ReaderReadOptions): Promise<ReaderArticle> {
    return this.work(options?.signal, async signal => {
      const saved = !options?.refresh ? await this.storage.call("read", entry.id) : undefined;
      throwIfAborted(signal);
      if (saved) {
        if (source?.pollingEnabled && source.subscribed !== false && source.status !== "paused") await this.storage.call("enqueue", entry.id);
        this.wake();
        return this.reader.presentSavedArticle(entry, saved, signal);
      }
      // An already denied RSS card can open offline without another fetch.
      const summary = !options?.refresh && createFeedSummaryArticle(entry, source);
      if (summary && await this.visibleOriginalVersion(entry)) {
        throwIfAborted(signal);
        return this.reader.restoreSavedArticle(entry, summary, signal);
      }
      const { article } = await this.acquire(entry, source, { ...options, signal });
      throwIfAborted(signal);
      await this.storage.call("save", entry.id, article);
      this.wake();
      // A summary response must not replace the local full body even during an explicit refresh.
      return isReaderSummaryContent(article.contentMode) ? (await this.storage.call("read", entry.id)) ?? article : article;
    });
  }

  async visibleOriginalVersion(entry: Entry) {
    try { if (assertPublicUrl(entry.url).protocol !== "https:") return; }
    catch { return; }
    const { id, sourceId, createdAt, url } = entry;
    return this.storage.call("excerptRecoveryVersion", { id, sourceId, createdAt, url }, true);
  }

  saveVisibleOriginal(entry: Entry, version: string, page: RenderedPage, signal: AbortSignal): Promise<ReaderArticle> {
    return this.work(signal, async active => {
      const { id, sourceId, createdAt, url } = entry;
      const article = await this.trackRead(() => this.reader.importVisibleOriginal(entry, page, active));
      throwIfAborted(active);
      if (!await this.storage.call("saveRecoveredOriginal", { id, sourceId, createdAt, url }, version, article, true)) {
        throw new Error("本地文章已变化，请重新打开文章。");
      }
      this.wake();
      return this.reader.restoreSavedArticle(entry, article, active);
    });
  }

  /** Observe an existing job without owning or restarting it. Register before
   * reading its state so a commit during the storage round trip cannot be lost. */
  private async observeAcquisition(entry: Entry, signal: AbortSignal) {
    const { id, sourceId, createdAt, url } = entry;
    const identity = { id, sourceId, createdAt, url };
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const notify = (completed?: string) => { if (!completed || completed === id) finish(); };
    this.acquisitionWaiters.add(notify);
    try {
      const state = await this.storage.call("acquisitionState", identity);
      throwIfAborted(signal);
      if (state === "failed") return "failed" as const;
      if (state === "pending" || state === "running") {
        if (this.worker) await awaitWithAbort(done, signal);
        if (await this.visibleOriginalVersion(entry)) return "manual" as const;
      } else if (state !== "done") return;
      const saved = await this.storage.call("read", id);
      throwIfAborted(signal);
      if (saved && !isFeedDocument(saved.contentMode) && !isReaderSummaryContent(saved.contentMode)) {
        return this.reader.presentSavedArticle(entry, saved, signal);
      }
    } finally { this.acquisitionWaiters.delete(notify); }
  }

  /** A reader opening a saved fragment can observe scheduled work, or make
   * one rate-limited acquisition after a past 403. No background retry loop. */
  recoverExcerpt(entry: Entry, signal: AbortSignal, intent: "recover-excerpt" | "open-excerpt" = "recover-excerpt"): Promise<ReaderArticle | "manual" | "open" | undefined> {
    return this.work(signal, async active => {
      const observed = await this.observeAcquisition(entry, active);
      throwIfAborted(active);
      if (observed !== "failed") return observed;
      const { id, sourceId, createdAt, url } = entry;
      const identity = { id, sourceId, createdAt, url };
      const includeSummary = !!entry.summary;
      // A card activation for a known refusal goes straight to the visible
      // reader. Never send a speculative HTTP request before that navigation.
      const visible = intent === "open-excerpt";
      const version = visible ? await this.visibleOriginalVersion(entry)
        : await this.storage.call("excerptRecoveryVersion", identity, includeSummary);
      throwIfAborted(active);
      if (version === undefined) return;
      const origin = assertPublicUrl(url).origin;
      const recent = this.recoveryCooldown.get(id);
      if (recent) return recent.denied === version ? "manual" : undefined;
      // A cooled-down origin cannot confirm a new denial for this entry.
      if (this.recoveryCooldown.get(origin)) return visible ? "manual" : undefined;
      const until = Date.now() + 30 * 60_000;
      this.recoveryCooldown.set(id, { until, denied: visible ? version : undefined });
      this.recoveryCooldown.set(origin, { until: Date.now() + 30_000 });
      if (visible) return "open";
      let article: ReaderArticle;
      try {
        article = await this.trackRead(() => this.reader.readOriginalOnce(entry, active));
      } catch (error) {
        throwIfAborted(active);
        const failure = acquisitionFailure(error);
        if (failure === "http_403") {
          this.recoveryCooldown.set(id, { until, denied: version });
          return "manual";
        }
        if (["access_challenge", "robots_disallowed", "http_401", "http_404", "http_410"].includes(failure)) {
          await this.storage.call("stopExcerptRecovery", identity, version, failure, includeSummary);
        }
        return;
      }
      throwIfAborted(active);
      if (!await this.storage.call("saveRecoveredOriginal", identity, version, article, includeSummary)) return;
      this.wake();
      return this.reader.restoreSavedArticle(entry, article, active);
    });
  }

  readLanguageVariant(entry: Entry, source: Source | undefined, url: string, options?: ReaderReadOptions): Promise<ReaderArticle> {
    return this.work(options?.signal, async signal => {
      try { this.reader.assertLanguageVariant(entry.id, url, options?.inlineLanguage); }
      catch (error) {
        // The UI may release a body for longer than the metadata cache TTL.
        // Restore author-declared authority from this entry's local original,
        // then validate again; a renderer-supplied URL never grants authority.
        const original = await this.storage.call("read", entry.id);
        throwIfAborted(signal);
        if (!original) throw error;
        this.reader.restoreSavedArticle(entry, original, signal);
        this.reader.assertLanguageVariant(entry.id, url, options?.inlineLanguage);
      }
      const variant = JSON.stringify([canonicalizeUrl(url), options?.inlineLanguage ?? ""]);
      const saved = await this.storage.call("read", entry.id, variant);
      throwIfAborted(signal);
      if (saved) return this.reader.presentSavedArticle(entry, saved, signal);
      const load = async (sharedSignal: AbortSignal) => ({ article: await this.trackRead(() => this.reader.readLanguageVariant(entry, source, url, { ...options, signal: sharedSignal })) });
      const { article } = await (options?.onDiagnostic ? load(signal)
        : this.reads.run(JSON.stringify(["variant",entry.id,source?.id,variant]), load, signal));
      throwIfAborted(signal);
      await this.storage.call("save", entry.id, article, variant);
      this.wake();
      return article;
    });
  }

  async prepareFeedBodies(entries: Entry[], bodies: CollectedArticleBody[] | undefined, signal?: AbortSignal): Promise<Map<string, ReaderArticle>> {
    const result = new Map<string, ReaderArticle>();
    const supplied = new Map(bodies?.map(body => [body.url, body]));
    for (const entry of entries) {
      throwIfAborted(signal);
      const body = supplied.get(entry.url);
      if (!body) continue;
      // A Feed body cannot replace an acquired original. Avoid repeating its
      // conversion/math work only in that case; Feed-only documents still update.
      if (this.db.articles.hasOriginalForUrl(entry.canonicalUrl)) continue;
      const article = await this.reader.readFeedBody(entry, body.html, body.baseUrl, { signal, priority:"background" });
      if (article) result.set(entry.url,article.document?article:withArticleDocument(article));
    }
    return result;
  }

  async loadImage(entry: Entry, url: string, options?: Pick<ReaderReadOptions, "signal">): Promise<string> {
    const resource=await this.loadImageBytes(entry,url,options);
    return `data:${resource.mime};base64,${Buffer.from(resource.bytes).toString('base64')}`;
  }
  loadImageBytes(entry: Entry, url: string, options?: Pick<ReaderReadOptions, "signal">): Promise<ReaderImageResource> {
    return this.work(options?.signal, async signal => {
      const target = assertPublicUrl(url).toString();
      const cached = await this.storage.call("imageBytes", entry.id, target);
      throwIfAborted(signal);
      if (cached) return cached;
      // Only document-owned assets can become durable media; legacy rewrite assets share the same store.
      if (!await this.storage.call("ownsImage", entry.id, target)) {
        const rewrite = (await this.db.writeRewrite("get",entry.id))?.result;
        const belongs = target === entry.imageUrl || (rewrite?.content && articleImageUrls({
          entryId: entry.id, title: entry.title, url: entry.url, renderProfile: "standard", contentHtml: "", document: rewrite.content
        }).includes(target));
        if (!belongs) throw new Error("图片不属于当前文章。");
        await this.storage.call("registerImage", entry.id, target, entry.url);
      }
      if (await this.storage.call("reuseImage", entry.id, target)) return (await this.storage.call("imageBytes", entry.id, target))!;
      const data = await this.http.getImageDataUrl(target, (await this.storage.call("imageReferrer", entry.id, target)) ?? entry.url, { signal });
      throwIfAborted(signal);
      await this.storage.call("saveImage", entry.id, target, data);
      const match=/^data:([^;]+);base64,(.*)$/.exec(data)!;
      return {mime:match[1],bytes:Buffer.from(match[2],'base64')};
    });
  }

  private acquire(entry: Entry, source: Source | undefined, options: ReaderReadOptions): Promise<AcquiredArticle> {
    const load = async (signal: AbortSignal) => {
      const diagnostics: ReaderDiagnostic[] = [];
      const article = await this.trackRead(() => this.reader.read(entry, source, { ...options, signal, onDiagnostic: diagnostic => {
        if (diagnostics.length < 12) diagnostics.push(diagnostic);
        options.onDiagnostic?.(diagnostic);
      } }));
      throwIfAborted(signal);
      return { article, failure: isFeedDocument(article.contentMode) || isReaderSummaryContent(article.contentMode)
        ? fallbackAcquisitionFailure(diagnostics) : undefined };
    };
    // Diagnostic observers belong to their own request. Explicit rereads do
    // not join an older automatic acquisition; ordinary reads share its work.
    if (options.onDiagnostic) return load(options.signal!);
    return this.reads.run(JSON.stringify([entry.id,entry.url,source?.id,source?.kind,Boolean(options.refresh),Boolean(options.legacyImport),options.inlineLanguage]), load, options.signal);
  }

  private trackRead(load: () => Promise<ReaderArticle>): Promise<ReaderArticle> {
    const pending = load();
    this.activeReads.add(pending);
    void pending.finally(() => this.activeReads.delete(pending)).catch(() => undefined);
    return pending;
  }

  wake(): void {
    if (!this.started || this.controller.signal.aborted) return;
    clearTimeout(this.retryTimer);
    this.requested = true;
    if (this.worker) return;
    this.worker = Promise.resolve().then(async () => {
      await this.initialize();
      while (this.requested && !this.controller.signal.aborted) {
        this.requested = false;
        await this.drain();
      }
    }).catch(() => {
      // Storage errors leave durable running jobs for restart. Never log body/URL/error payloads.
      if (!this.controller.signal.aborted) console.warn("本地正文或图片保存未完成，已保留待处理记录。");
    }).finally(async () => {
      let due: number | undefined;
      try {
        if (!this.controller.signal.aborted && !this.requested) due = await this.storage.call("nextAcquisitionRetry");
      } catch { /* A stopped storage worker must not leave an unhandled timer task. */ }
      this.worker = undefined;
      for (const notify of this.acquisitionWaiters) notify();
      if (this.controller.signal.aborted) return;
      if (this.requested) this.wake();
      else if (due !== undefined) {
        this.retryTimer = setTimeout(() => this.wake(), Math.max(0,due-Date.now()));
        this.retryTimer.unref();
      }
    });
  }

  private async drain(): Promise<void> {
    const signal = this.controller.signal;
    while (!signal.aborted) {
      const media = await this.storage.call("pendingMedia");
      const acquisition = await this.storage.call("nextAcquisition");
      if (!media.length && !acquisition) return;
      // One page at a time and at most four media requests; the HTTP client also enforces its shared pool.
      const mediaResults = await Promise.allSettled(media.map(async row => {
        if (await this.storage.call("hasImage", row.entry_id,row.url) || await this.storage.call("reuseImage", row.entry_id,row.url)) return;
        if (!await this.storage.call("beginMedia", row)) return;
        let data: string;
        try { data = await this.http.getImageDataUrl(row.url, row.referrer, { signal }); }
        catch (error) {
          if (signal.aborted) return;
          const failure = readerImageFailure(error);
          await this.storage.call("finishMedia", row, failure.reason, failure.retryable);
          return;
        }
        throwIfAborted(signal);
        try { await this.storage.call("saveImage", row.entry_id, row.url, data); }
        catch (error) {
          if (!(error instanceof ArticlePersistenceContentError)) throw error;
          await this.storage.call("finishMedia", row, "invalid_content", false);
        }
      }));
      // A failed write must not detach sibling downloads from shutdown draining.
      const mediaFailure = mediaResults.find(result => result.status === "rejected");
      if (mediaFailure?.status === "rejected") throw mediaFailure.reason;
      if (acquisition && !signal.aborted && await this.storage.call("beginAcquisition", acquisition)) {
        try { await this.acquireScheduled(acquisition.entry_id, signal); }
        finally { for (const notify of this.acquisitionWaiters) notify(acquisition.entry_id); }
      }
    }
  }

  private async acquireScheduled(entryId: string, signal: AbortSignal): Promise<void> {
    if (await this.storage.call("hasOriginal", entryId)) {
      await this.storage.call("finishAcquisition", entryId);
      return;
    }
    const entry = this.db.getEntry(entryId);
    if (!entry) return;
    let acquired: AcquiredArticle;
    try { acquired = await this.acquire(entry, this.db.getSource(entry.sourceId), { signal, priority:"background" }); }
    catch (error) {
      if (signal.aborted) return;
      await this.storage.call("finishAcquisition", entry.id, acquisitionFailure(error));
      return;
    }
    throwIfAborted(signal);
    try { await this.storage.call("save", entry.id, acquired.article); }
    catch (error) {
      if (!(error instanceof ArticlePersistenceContentError)) throw error;
      await this.storage.call("finishAcquisition", entry.id,"invalid_content");
      return;
    }
    // A foreground waiter may already have saved a full original while
    // this request was completing its Feed fallback.
    await this.storage.call("finishAcquisition", entry.id, await this.storage.call("hasOriginal", entry.id) ? undefined : acquired.failure);
  }

  private work<T>(signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const combined = combineAbortSignals(signal, this.controller.signal);
    const pending = Promise.resolve().then(() => { throwIfAborted(combined.signal); return run(combined.signal!); });
    this.pending.add(pending);
    void pending.finally(() => { combined.dispose(); this.pending.delete(pending); }).catch(() => undefined);
    return pending;
  }
}
