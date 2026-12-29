import type { CollectedArticleBody, Entry, ReaderArticle, Source } from "../shared/types";
import { WeightedLruCache } from "./weighted-lru-cache";
import { isFeedDocument, isReaderSummaryContent } from "../shared/types";
import { assertPublicUrl, canonicalizeUrl } from "../shared/url";
import { legacyUrlKey } from "./persistence/content-url";
import { sameCanonicalUrl } from "./reader-language-variants";
import { ArticleReader, createFeedSummaryArticle, type ReaderReadOptions, type FeedReadBatch } from "./article-reader";
import { withArticleDocument } from "./article-document";
import { awaitWithAbort, combineAbortSignals, throwIfAborted } from "./cancellation";
import type { ReadingDatabase } from "./database";
import type { PublicHttpClient } from "./http";
import { ArticlePersistenceContentError, articleImageUrls, type ArticleStore, type DocumentVersion } from "./persistence/article-store";
import { readerImageFailure } from "./reader-image-retry";
import { SharedTaskMap } from "./shared-task-map";
import { isAcquisitionDenied } from "./article-acquisition-policy";
import { acquisitionFailure, fallbackAcquisitionFailure } from "./article-acquisition";
import type { StorageWorkerClient } from "./storage-worker-client";
import type { RenderedPage } from "./rendered-document";
import type { ReaderDiagnostic } from "./reader-diagnostics";
import type {ReaderImageResource} from '../shared/reader-image';

type DrainQueue = { active?: Promise<void>; requested: boolean };
type LocalReadOptions = ReaderReadOptions & { startup?: Promise<void> };
type ArticleStorage = Pick<StorageWorkerClient, "call" | "close">;
function inlineStorage(store: ArticleStore): ArticleStorage {
  return { call: async <K extends keyof ArticleStore>(method: K, ...args: Parameters<ArticleStore[K]>): Promise<ReturnType<ArticleStore[K]>> => Reflect.apply(store[method], store, args), close: async () => undefined };
}

type AcquiredArticle = { article: ReaderArticle; failure?: string } | { error: unknown };
function readIdentity({ id, sourceId, createdAt, url }: Entry) {
  return { id, sourceId, createdAt, url };
}

/** Local library ownership around the existing acquisition pipeline. No second extractor or renderer. */
export class ArticleLibrary {
  private readonly controller = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly documents: DrainQueue = { requested: false };
  private readonly media: DrainQueue = { requested: false };
  private started = false;
  private readonly reads = new SharedTaskMap<AcquiredArticle>();
  private readonly recoveryCooldown = new WeightedLruCache<string, { until: number; denied?: string }>({
    maxEntries: 512, maxWeight: 512, weight: () => 1, expiresAt: item => item.until
  });
  private readonly acquisitionWaiters = new Map<(entryId?: string) => void, string>();
  private readonly activeReads = new Set<Promise<unknown>>();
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

  private async afterStartup(entry: Entry, ready: Promise<void>, signal: AbortSignal): Promise<Entry> {
    await awaitWithAbort(ready, signal);
    throwIfAborted(signal);
    return this.db.requireCurrentEntry(entry);
  }

  read(entry: Entry, source?: Source, options?: LocalReadOptions): Promise<ReaderArticle> {
    return this.work(options?.signal, async signal => {
      const saved = !options?.refresh ? await this.storage.call("read", entry.id) : undefined;
      throwIfAborted(signal);
      if (saved) {
        if (options?.startup) {
          // A saved original has no acquisition work. Defer the usual Feed
          // coverage repair without holding the displayed article hostage.
          if (isFeedDocument(saved.contentMode)) this.deferFeedTask(entry, options.startup);
        } else {
          if (source?.pollingEnabled && source.subscribed !== false && source.status !== "paused") await this.storage.call("enqueue", entry.id);
          this.wake();
        }
        return this.reader.presentSavedArticle(entry, saved, signal);
      }
      // An already denied RSS card can open offline without another fetch.
      const summary = !options?.refresh && createFeedSummaryArticle(entry, source);
      if (summary && await this.inlineOriginalVersion(entry)) {
        throwIfAborted(signal);
        return this.reader.restoreSavedArticle(entry, summary, signal);
      }
      if (options?.startup) {
        const current = await this.afterStartup(entry, options.startup, signal);
        return this.read(current, this.db.getSource(current.sourceId), { ...options, startup: undefined, signal });
      }
      const acquired = await this.acquire(entry, source, { ...options, signal });
      if ("error" in acquired) throw acquired.error;
      return acquired.article;
    });
  }

  private deferFeedTask(entry: Entry, ready: Promise<void>): void {
    void this.work(undefined, async signal => {
      const current = await this.afterStartup(entry, ready, signal);
      const source = this.db.getSource(current.sourceId);
      if (source?.pollingEnabled && source.subscribed !== false && source.status !== "paused") {
        await this.storage.call("enqueue", current.id);
        this.wake();
      }
    }).catch(() => { /* Cancelled or removed. Normal sync also reconciles missing tasks. */ });
  }

  private supportsInlineOriginal(entry: Entry): boolean {
    try { return assertPublicUrl(entry.url).protocol === "https:"; }
    catch { return false; }
  }

  async originalAction(entry: Entry, incomplete: boolean) {
    try {
      return await this.storage.call("originalAction", readIdentity(entry), incomplete && this.supportsInlineOriginal(entry));
    } catch {
      // An unavailable action hint must not hide an already readable document.
      return "external" as const;
    }
  }

  async inlineOriginalVersion(entry: Entry) {
    if (!this.supportsInlineOriginal(entry)) return;
    return this.storage.call("excerptRecoveryVersion", readIdentity(entry), true);
  }

  // An original can fill a missing card date even outside an IPC request.
  // Only the committed library revision determines whether listeners fire.
  private publishOriginalDate(entry: Entry, article: ReaderArticle): void {
    if (entry.publishedAt === undefined && article.publishedAt !== undefined && !isFeedDocument(article.contentMode)) {
      this.db.publishChanges();
    }
  }

  saveInlineOriginal(entry: Entry, version: string, page: RenderedPage, signal: AbortSignal): Promise<ReaderArticle> {
    return this.work(signal, async active => {
      const { id, sourceId, createdAt, url } = entry;
      const article = await this.trackRead(() => this.reader.importInlineOriginal(entry, page, active));
      throwIfAborted(active);
      if (!await this.storage.call("saveRecoveredOriginal", { id, sourceId, createdAt, url }, version, article, true)) {
        throw new Error("本地文章已变化，请重新打开文章。");
      }
      this.publishOriginalDate(entry, article);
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
    this.acquisitionWaiters.set(notify, id);
    try {
      const state = await this.storage.call("acquisitionState", identity);
      throwIfAborted(signal);
      if (state === "failed") return "failed" as const;
      if (state === "pending" || state === "running") {
        if (state === "pending" && !this.documents.active) this.wake();
        if (this.documents.active) await awaitWithAbort(done, signal);
        if (await this.inlineOriginalVersion(entry)) return "manual" as const;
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
      // A card activation for a known refusal goes straight to the isolated
      // reader. Never send a speculative HTTP request before that navigation.
      const inline = intent === "open-excerpt";
      const version = inline ? await this.inlineOriginalVersion(entry)
        : await this.storage.call("excerptRecoveryVersion", identity, includeSummary);
      throwIfAborted(active);
      if (version === undefined) return;
      const origin = assertPublicUrl(url).origin;
      const recent = this.recoveryCooldown.get(id);
      if (recent) return recent.denied === version ? "manual" : undefined;
      // A cooled-down origin cannot confirm a new denial for this entry.
      if (this.recoveryCooldown.get(origin)) return inline ? "manual" : undefined;
      const until = Date.now() + 30 * 60_000;
      this.recoveryCooldown.set(id, { until, denied: inline ? version : undefined });
      this.recoveryCooldown.set(origin, { until: Date.now() + 30_000 });
      if (inline) return "open";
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
        if (isAcquisitionDenied(failure)) {
          await this.storage.call("stopExcerptRecovery", identity, version, failure, includeSummary);
        }
        return;
      }
      throwIfAborted(active);
      if (!await this.storage.call("saveRecoveredOriginal", identity, version, article, includeSummary)) return;
      this.publishOriginalDate(entry, article);
      this.wake();
      return this.reader.restoreSavedArticle(entry, article, active);
    });
  }

  readLanguageVariant(entry: Entry, source: Source | undefined, url: string, options?: LocalReadOptions): Promise<ReaderArticle> {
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
      // V1 removed all fragments and one trailing slash. A V1 key can
      // therefore name a different document. Keep new writes in a separate
      // namespace, including the documentVersion check inside acquire().
      const canonical = canonicalizeUrl(url);
      const language = options?.inlineLanguage ?? "";
      const variant = JSON.stringify([canonical, language, 2]);
      const saved = await this.storage.call("read", entry.id, variant);
      throwIfAborted(signal);
      if (saved) return this.reader.presentSavedArticle(entry, saved, signal);
      const oldKey = JSON.stringify([legacyUrlKey(canonical).split("#", 1)[0], language]);
      const legacy = await this.storage.call("read", entry.id, oldKey);
      throwIfAborted(signal);
      if (legacy && sameCanonicalUrl(legacy.url, canonical)) return this.reader.presentSavedArticle(entry, legacy, signal);
      if (options?.startup) {
        const current = await this.afterStartup(entry, options.startup, signal);
        return this.readLanguageVariant(current, this.db.getSource(current.sourceId), url, { ...options, startup: undefined, signal });
      }
      const acquired = await this.acquire(entry, source, { ...options, signal }, undefined, { variant, url });
      if ("error" in acquired) throw acquired.error;
      return acquired.article;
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
  loadImageBytes(entry: Entry, url: string, options?: Pick<LocalReadOptions, "signal" | "startup">): Promise<ReaderImageResource> {
    return this.work(options?.signal, async signal => {
      const target = assertPublicUrl(url).toString();
      const cached = await this.storage.call("imageBytes", entry.id, target);
      throwIfAborted(signal);
      if (cached) return cached;
      if (options?.startup) {
        const current = await this.afterStartup(entry, options.startup, signal);
        return this.loadImageBytes(current, target, { signal });
      }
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

  private acquire(entry: Entry, source: Source | undefined, options: ReaderReadOptions,
    claim?: { attempt: number; base: DocumentVersion }, language?: { variant: string; url: string }): Promise<AcquiredArticle> {
    const identity = readIdentity(entry);
    const variant = language?.variant ?? "";
    const refresh = Boolean(options.refresh && !language);
    const load = (signal: AbortSignal) => this.trackRead(async (): Promise<AcquiredArticle> => {
      const base = claim?.base ?? await this.storage.call("documentVersion", identity, variant);
      throwIfAborted(signal);
      const changed = () => new Error("本地文章已变化，请重新打开文章。");
      if (!base || (source && source.kind !== base.kind)) return { error: changed() };
      const current = async () => {
        const saved = await this.storage.call("read", entry.id, variant);
        throwIfAborted(signal);
        if (!saved) return { error: changed() };
        return { article: this.reader.restoreSavedArticle(entry, saved, signal) };
      };
      if (!refresh && base.quality === 2) return current();
      const diagnostics: ReaderDiagnostic[] = [];
      const context: ReaderReadOptions = { ...options, signal, onDiagnostic: diagnostic => {
        if (diagnostics.length < 12) diagnostics.push(diagnostic);
        options.onDiagnostic?.(diagnostic);
      } };
      let restoringFeed = false;
      if (base.quality === 1 && !language && !options.legacyImport) {
        context.localFeed = () => {
          restoringFeed = true;
          return this.storage.call("read", entry.id);
        };
      }
      let article: ReaderArticle;
      try {
        article = language ? await this.reader.readLanguageVariant(entry, source, language.url, context)
          : await this.reader.read(entry, source, context);
      } catch (error) {
        throwIfAborted(signal);
        if (!restoringFeed) return { error };
        // If reading the local fallback fails, retain the original diagnostic.
        // A storage error is not a new network failure.
        if (claim && diagnostics.length) {
          await this.storage.call("finishAttempt", identity, claim.attempt, base, fallbackAcquisitionFailure(diagnostics));
        }
        throw error;
      }
      throwIfAborted(signal);
      const failure = isFeedDocument(article.contentMode) || isReaderSummaryContent(article.contentMode)
        ? fallbackAcquisitionFailure(diagnostics) : undefined;
      const candidate = restoringFeed && article.savedAt === base.savedAt ? undefined : article;
      // The shared task includes the storage transaction, not just the network
      // request. A disk failure must propagate without spending a network retry.
      const result = await this.storage.call("commitRead", identity, variant, base, candidate, refresh, claim?.attempt, failure);
      if (result === "unchanged") return { article, failure };
      if (result === "stale") return { error: changed() };
      if (result === "current") {
        const winner = await current();
        // A legacy rewrite needs the sanitized import for its old fingerprint.
        // Never attach it to a different document or persist it.
        if ("article" in winner && winner.article && options.legacyImport && article.importHtml &&
            isFeedDocument(article.contentMode) && winner.article.savedAt === base.savedAt) {
          return { article, failure };
        }
        return { ...winner, failure };
      }
      if (!variant) this.publishOriginalDate(entry, article);
      if (this.started && !signal.aborted) this.schedule(this.media);
      return { article, failure };
    });
    if (options.onDiagnostic) return load(options.signal!);
    const key = [identity, source?.id, source?.kind, refresh, Boolean(options.legacyImport), variant, options.inlineLanguage];
    return this.reads.run(JSON.stringify(key), load, options.signal);
  }

  private trackRead<T>(load: () => Promise<T>): Promise<T> {
    const pending = load();
    this.activeReads.add(pending);
    void pending.finally(() => this.activeReads.delete(pending)).catch(() => undefined);
    return pending;
  }

  /** Include work enqueued while another queue is draining, e.g. newly
   * discovered images. Neither consumer waits for the other to become idle. */
  private get worker(): Promise<void> | undefined {
    if (!this.documents.active && !this.media.active) return;
    return this.waitUntilIdle();
  }

  private async waitUntilIdle(): Promise<void> {
    while (this.documents.active || this.media.active) {
      await Promise.all([this.documents.active, this.media.active]);
    }
  }

  wake(): void {
    if (!this.started || this.controller.signal.aborted) return;
    clearTimeout(this.retryTimer);
    this.schedule(this.documents);
    this.schedule(this.media);
  }

  private schedule(queue: DrainQueue): void {
    queue.requested = true;
    if (queue.active) return;
    const signal = this.controller.signal;
    queue.active = Promise.resolve().then(async () => {
      queue.requested = false;
      await this.initialize();
      do {
        if (signal.aborted) break;
        queue.requested = false;
        if (queue === this.documents) await this.drain();
        else await this.drainMedia();
      } while (queue.requested);
    }).catch(() => {
      // Preserve any wake received during a failed operation. Running jobs remain recoverable on restart.
      if (!signal.aborted) console.warn("本地正文或图片保存未完成，已保留待处理记录。");
    }).finally(async () => {
      let due: number | undefined;
      if (queue === this.documents && !signal.aborted && !queue.requested) {
        try { due = await this.storage.call("nextAcquisitionRetry"); }
        catch { /* The storage worker may already be stopping. */ }
      }
      queue.active = undefined;
      if (signal.aborted) return;
      if (queue.requested) { this.schedule(queue); return; }
      if (queue !== this.documents) return;
      for (const notify of this.acquisitionWaiters.keys()) notify();
      if (due !== undefined) {
        this.retryTimer = setTimeout(() => this.wake(), Math.max(0, due - Date.now()));
        this.retryTimer.unref();
      }
    });
  }

  private async drain(): Promise<void> {
    const signal = this.controller.signal;
    const feedBatch: FeedReadBatch = {};
    while (!signal.aborted) {
      const preferred = this.acquisitionWaiters.values().next().value;
      const acquisition = await this.storage.call("nextAcquisition", preferred);
      if (!acquisition || signal.aborted) return;
      if (!await this.storage.call("beginAcquisition", acquisition)) continue;
      try {
        await this.acquireScheduled(acquisition.entry_id, acquisition.attempts + 1, signal, feedBatch,
          acquisition.entry_id === preferred);
      } finally {
        for (const notify of this.acquisitionWaiters.keys()) notify(acquisition.entry_id);
      }
    }
  }

  private async drainMedia(): Promise<void> {
    const signal = this.controller.signal;
    while (!signal.aborted) {
      const media = await this.storage.call("pendingMedia");
      if (!media.length || signal.aborted) return;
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
    }
  }

  private async acquireScheduled(entryId: string, attempt: number, signal: AbortSignal, feedBatch: FeedReadBatch,
    selected: boolean): Promise<void> {
    const entry = this.db.getEntry(entryId);
    if (!entry) return this.storage.call("releaseAttempt", entryId, attempt);
    const identity = readIdentity(entry);
    const base = await this.storage.call("documentVersion", identity);
    if (!base?.eligible || signal.aborted) return this.storage.call("releaseAttempt", entryId, attempt);
    if (base.quality === 2) {
      await this.storage.call("finishAttempt", identity, attempt, base);
      return;
    }
    let acquired: AcquiredArticle;
    try {
      acquired = await this.acquire(entry, this.db.getSource(entry.sourceId), { signal, priority: selected ? "foreground" : "background", feedBatch }, { attempt, base });
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof ArticlePersistenceContentError)) throw error;
      await this.storage.call("finishAttempt", identity, attempt, base, "invalid_content");
      return;
    }
    throwIfAborted(signal);
    if ("error" in acquired || acquired.failure) {
      await this.storage.call("finishAttempt", identity, attempt, base,
        "error" in acquired ? acquisitionFailure(acquired.error) : acquired.failure);
    }
  }

  private work<T>(signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const combined = combineAbortSignals(signal, this.controller.signal);
    const pending = Promise.resolve().then(() => { throwIfAborted(combined.signal); return run(combined.signal!); });
    this.pending.add(pending);
    void pending.finally(() => { combined.dispose(); this.pending.delete(pending); }).catch(() => undefined);
    return pending;
  }
}
