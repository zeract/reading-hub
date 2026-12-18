import { decodeRewriteResult } from "../rewrite-document";
import type Database from "better-sqlite3";
import { load } from "cheerio";
import { articleDocumentHtml, articleDocumentImageUrls, validArticleDocument } from "../../shared/article-document";
import { assertPublicUrl } from "../../shared/url";
import { feedDocumentMode } from "../feed-document";
import { isFeedDocument, isReaderSummaryContent, type Entry, type ReaderArticle } from "../../shared/types";
import { acquisitionRetryAt, TRANSIENT_ACQUISITION_FAILURES } from "../article-acquisition-policy";
import type {ReaderImageResource} from '../../shared/reader-image';

export type MediaRecord = { entry_id: string; url: string; referrer: string; state: string; attempts: number };
type RecoveryEntry = Pick<Entry, "id" | "sourceId" | "createdAt" | "url">;
export type AcquisitionRecord = { entry_id: string; state: string; attempts: number };
const MAX_DOCUMENT_BYTES = 24_000_000;
const IMAGE_DATA = /^data:(image\/(?:svg\+xml|avif|gif|jpe?g|png|webp|x-icon|vnd\.microsoft\.icon));base64,([A-Za-z0-9+/]*={0,2})$/;

export class ArticlePersistenceContentError extends Error {}

/** Documents and owned media have the same lifetime as their entry, not an LRU cache. */
export class ArticleStore {
  constructor(private readonly db: Database.Database) {}

  read(entryId: string, variant = "", includeHtml = false): ReaderArticle | undefined {
    const row = this.db.prepare("SELECT snapshot_json, saved_at FROM article_documents WHERE entry_id=? AND variant=?").get(entryId, variant) as { snapshot_json: string; saved_at: number } | undefined;
    if (!row) return;
    try {
      const article = JSON.parse(row.snapshot_json) as ReaderArticle;
      if (!validArticleDocument(article.document)) throw new Error();
      // Derive excerpt status from the same tree for legacy and new snapshots.
      if (isFeedDocument(article.contentMode)) article.contentMode = feedDocumentMode(article.document, article.url);
      return { ...article, entryId, savedAt: row.saved_at, contentHtml: includeHtml ? articleDocumentHtml(article.document) : "" };
    } catch { throw new Error("本地正文格式无法读取，已保留数据；请检查应用版本。"); }
  }

  save(entryId: string, article: ReaderArticle, variant = ""): boolean {
    if (isReaderSummaryContent(article.contentMode)) return false;
    if (!validArticleDocument(article.document)) throw new ArticlePersistenceContentError("本地正文结构无效，未替换已有正文。");
    const content = load(articleDocumentHtml(article.document));
    if (!content.text().trim() && !content("img,video,math,svg").length) throw new ArticlePersistenceContentError("正文为空，未替换已有正文。");
    assertPublicUrl(article.url);
    const quality = isFeedDocument(article.contentMode) ? 1 : 2;
    // Persist an explicit allowlist. Import HTML, observers, credentials and runtime state never reach SQLite.
    const snapshot = JSON.stringify({ document: article.document, entryId, url: article.url, title: article.title,
      author: article.author, publishedAt: article.publishedAt, renderProfile: article.renderProfile,
      contentMode: quality === 1 ? "feed_body" : article.contentMode, formulaDiagnostics: article.formulaDiagnostics,
      languageVariants: article.languageVariants, activeLanguage: article.activeLanguage, coverImageUrl: article.coverImageUrl });
    if (Buffer.byteLength(snapshot) > MAX_DOCUMENT_BYTES) throw new ArticlePersistenceContentError("正文超过本地保存大小限制，未替换已有正文。");
    return this.db.transaction(() => {
      // INSERT SELECT guards against late requests recreating deleted content.
      const result = this.db.prepare(`INSERT INTO article_documents(entry_id,variant,snapshot_json,quality,saved_at)
        SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM entries WHERE id=?)
        ON CONFLICT(entry_id,variant) DO UPDATE SET snapshot_json=excluded.snapshot_json,quality=excluded.quality,saved_at=excluded.saved_at
        WHERE excluded.quality >= article_documents.quality`).run(entryId, variant, snapshot, quality, Date.now(), entryId);
      if (!result.changes) return false;
      this.reconcileMedia(entryId);
      if (!variant && quality >= 2) this.finishAcquisition(entryId);
      return true;
    })();
  }

  /** A foreground read never claims the scheduled job or changes its retry budget.
   * The same guard is checked again in the transaction that upgrades the body. */
  excerptRecoveryVersion(entry: RecoveryEntry, includeSummary = false): string | undefined {
    const candidate = this.db.prepare(`SELECT COALESCE(d.saved_at, -1) || ':' || s.updated_at || ':' || sub.updated_at || ':' || a.attempts AS version
      FROM entries e
      LEFT JOIN article_documents d ON d.entry_id=e.id AND d.variant=''
      JOIN article_acquisitions a ON a.entry_id=e.id AND a.state='failed' AND a.failure='http_403'
      JOIN sources s ON s.id=e.source_id AND s.kind IN ('rss','generic') AND s.polling_enabled=1 AND s.status='active'
      JOIN subscriptions sub ON sub.source_id=s.id AND sub.subscribed=1
      WHERE e.id=? AND e.source_id=? AND e.created_at=? AND e.original_url=? AND (d.quality=1 OR (? AND d.entry_id IS NULL))
        AND NOT EXISTS(SELECT 1 FROM dismissed_contents WHERE canonical_identity=COALESCE(e.canonical_identity,e.canonical_url))`)
      .get(entry.id, entry.sourceId, entry.createdAt, entry.url, Number(includeSummary)) as { version: string } | undefined;
    if (!candidate) return;
    const current = this.read(entry.id);
    if (current?.contentMode === "feed_excerpt" || (includeSummary && !current)) return candidate.version;
  }

  acquisitionState(entry: RecoveryEntry): string | undefined {
    const row = this.db.prepare(`SELECT a.state FROM article_acquisitions a JOIN entries e ON e.id=a.entry_id
      WHERE e.id=? AND e.source_id=? AND e.created_at=? AND e.original_url=?`)
      .get(entry.id, entry.sourceId, entry.createdAt, entry.url) as { state: string } | undefined;
    return row?.state;
  }

  stopExcerptRecovery(entry: RecoveryEntry, version: string, failure: string, includeSummary = false): void {
    this.db.transaction(() => {
      if (this.excerptRecoveryVersion(entry, includeSummary) === version) this.finishAcquisition(entry.id, failure);
    })();
  }

  saveRecoveredOriginal(entry: RecoveryEntry, version: string, article: ReaderArticle, includeSummary = false): boolean {
    if (article.entryId !== entry.id || (article.contentMode ?? "article") !== "article") return false;
    return this.db.transaction(() => this.excerptRecoveryVersion(entry, includeSummary) === version && this.save(entry.id, article))();
  }

  registerImage(entryId: string, rawUrl: string, rawReferrer: string): void {
    const url = assertPublicUrl(rawUrl).toString(), referrer = assertPublicUrl(rawReferrer).toString();
    this.db.prepare(`INSERT OR IGNORE INTO article_media(entry_id,url,referrer)
      SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM entries WHERE id=?)`).run(entryId, url, referrer, entryId);
  }

  /** Reconcile only this entry after a successful document/card/rewrite change.
   * All valid variants and the saved rewrite remain owners. An unreadable
   * owner fails closed: retain existing bytes instead of guessing references. */
  reconcileMedia(entryId: string): void {
    this.db.transaction(() => this.reconcileMediaInTransaction(entryId)).immediate();
  }
  private reconcileMediaInTransaction(entryId: string): void {
    const entry = this.db.prepare("SELECT original_url,image_url FROM entries WHERE id=?").get(entryId) as {
      original_url: string; image_url: string | null;
    } | undefined;
    if (!entry) return;
    const refs = new Map<string, string>();
    let canRemove = true;
    const add = (rawUrl: string, rawReferrer: string) => {
      try {
        refs.set(assertPublicUrl(rawUrl).toString(), assertPublicUrl(rawReferrer).toString());
        return true;
      } catch { return false; }
    };
    if (entry.image_url) add(entry.image_url, entry.original_url);
    const rows = this.db.prepare("SELECT snapshot_json FROM article_documents WHERE entry_id=?").all(entryId) as { snapshot_json: string }[];
    for (const row of rows) {
      try {
        const article = JSON.parse(row.snapshot_json) as ReaderArticle;
        if (!validArticleDocument(article.document)) { canRemove = false; continue; }
        for (const url of articleImageUrls(article)) if (!add(url, article.url)) canRemove = false;
      } catch { canRemove = false; }
    }
    const rewrite = this.db.prepare("SELECT result_json FROM article_rewrites WHERE entry_id=?").get(entryId) as { result_json: string | null } | undefined;
    if (rewrite?.result_json) {
      try {
        const result = decodeRewriteResult(rewrite.result_json);
        if (result.content) {
          for (const url of articleDocumentImageUrls(result.content)) {
            if (!refs.has(url) && !add(url, result.sourceUrl || entry.original_url)) canRemove = false;
          }
        }
      } catch { canRemove = false; }
    }
    for (const [url, referrer] of refs) this.registerImage(entryId, url, referrer);
    // An unknown owner prevents deletion, but must not prevent a newly saved
    // valid document from registering the assets it can prove it owns.
    if (!canRemove) return;
    const old = this.db.prepare("SELECT url FROM article_media WHERE entry_id=?").all(entryId) as { url: string }[];
    const remove = this.db.prepare("DELETE FROM article_media WHERE entry_id=? AND url=?");
    for (const row of old) if (!refs.has(row.url)) remove.run(entryId, row.url);
  }

  ownsImage(entryId: string, url: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM article_media WHERE entry_id=? AND url=?").get(entryId, url));
  }
  hasOriginal(entryId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM article_documents INDEXED BY article_documents_quality WHERE entry_id=? AND variant='' AND quality>=2").get(entryId));
  }
  hasOriginalForUrl(canonicalUrl: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM entries e JOIN article_documents d INDEXED BY article_documents_quality ON d.entry_id=e.id
      WHERE e.canonical_url=? AND d.variant='' AND d.quality>=2`).get(canonicalUrl));
  }

  /** Copy only an exact resource/referrer match into an already owned row.
   * Article lifetimes remain independent; no URL rewriting or orphan creation. */
  reuseImage(entryId: string, url: string): boolean {
    return Boolean(this.db.prepare(`UPDATE article_media AS target SET
      (mime,bytes)=(SELECT mime,bytes FROM article_media WHERE url=target.url AND referrer=target.referrer AND state='ready' LIMIT 1),
      state='ready',failure=NULL
      WHERE entry_id=? AND url=? AND state!='ready' AND EXISTS(
        SELECT 1 FROM article_media WHERE url=target.url AND referrer=target.referrer AND state='ready')`).run(entryId,url).changes);
  }
  imageReferrer(entryId: string, url: string): string | undefined {
    return (this.db.prepare("SELECT referrer FROM article_media WHERE entry_id=? AND url=?").get(entryId, url) as { referrer: string } | undefined)?.referrer;
  }

  image(entryId: string, rawUrl: string): string | undefined {
    const row=this.imageBytes(entryId,rawUrl);
    return row ? `data:${row.mime};base64,${Buffer.from(row.bytes).toString('base64')}` : undefined;
  }
  imageBytes(entryId:string,rawUrl:string):ReaderImageResource|undefined {
    const url = assertPublicUrl(rawUrl).toString();
    const row = this.db.prepare("SELECT mime,bytes FROM article_media WHERE entry_id=? AND url=? AND state='ready'").get(entryId, url) as { mime: string; bytes: Buffer } | undefined;
    return row;
  }
  hasImage(entryId: string, url: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM article_media WHERE entry_id=? AND url=? AND state='ready'").get(entryId,url));
  }

  saveImage(entryId: string, rawUrl: string, data: string): void {
    const match = IMAGE_DATA.exec(data);
    if (!match) throw new ArticlePersistenceContentError("图片不是可保存的安全格式。");
    const bytes = Buffer.from(match[2], "base64");
    if (!bytes.length || bytes.length > 8_000_000) throw new ArticlePersistenceContentError("图片超过本地保存大小限制。");
    this.db.prepare("UPDATE article_media SET mime=?,bytes=?,state='ready',failure=NULL WHERE entry_id=? AND url=?")
      .run(match[1], bytes, entryId, assertPublicUrl(rawUrl).toString());
  }

  enqueue(entryId: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO article_acquisitions(entry_id)
      SELECT id FROM entries WHERE id=? AND NOT EXISTS(SELECT 1 FROM article_documents INDEXED BY article_documents_quality WHERE entry_id=? AND variant='' AND quality>=2)`).run(entryId, entryId);
  }
  /** Repair local task coverage, never discover or import remote history. */
  reconcileSource(sourceId: string): void {
    this.db.prepare(`INSERT INTO article_acquisitions(entry_id)
      SELECT e.id FROM (SELECT id FROM entries WHERE source_id=? UNION SELECT entry_id FROM entry_origins WHERE source_id=?) candidates
      JOIN entries e ON e.id=candidates.id LEFT JOIN article_acquisitions a ON a.entry_id=e.id
      WHERE 1=1
        AND NOT EXISTS(SELECT 1 FROM dismissed_contents WHERE canonical_identity=COALESCE(e.canonical_identity,e.canonical_url))
        AND NOT EXISTS(SELECT 1 FROM article_documents INDEXED BY article_documents_quality WHERE entry_id=e.id AND variant='' AND quality>=2)
        AND (a.entry_id IS NULL OR a.state='done' AND a.attempts<3)
      ORDER BY e.created_at DESC,e.id DESC LIMIT 20
      ON CONFLICT(entry_id) DO UPDATE SET state='pending',failure=NULL,next_attempt_at=NULL
        WHERE article_acquisitions.state='done' AND article_acquisitions.attempts<3`).run(sourceId,sourceId);
  }
  retryAuthentication(sourceId: string): void {
    this.db.prepare(`UPDATE article_acquisitions SET state='pending',attempts=MIN(attempts,2),next_attempt_at=NULL
      WHERE state='failed' AND failure IN ('http_401','http_403')
        AND entry_id IN (SELECT id FROM entries WHERE source_id=?)
        AND NOT EXISTS(SELECT 1 FROM article_documents INDEXED BY article_documents_quality WHERE entry_id=article_acquisitions.entry_id AND variant='' AND quality>=2)`).run(sourceId);
  }
  recover(): void {
    for (const table of ["article_media", "article_acquisitions"]) {
      this.db.prepare(`UPDATE ${table} SET state='pending',attempts=MAX(0,attempts-1) WHERE state='running'`).run();
    }
    // Legacy image failures conflated body transport errors, size and SVG
    // declarations. Reclassify once within the existing three-attempt budget;
    // new unknowns use "unclassified" and do not re-enter this compatibility path.
    this.db.prepare("UPDATE article_media SET state='pending' WHERE state='failed' AND failure='permanent:unknown' AND attempts<3").run();
  }
  pendingMedia(): MediaRecord[] {
    return this.db.prepare("SELECT entry_id,url,referrer,state,attempts FROM article_media WHERE state='pending' AND attempts<3 LIMIT 4").all() as MediaRecord[];
  }
  nextAcquisition(): AcquisitionRecord | undefined {
    return this.db.prepare("SELECT * FROM article_acquisitions WHERE (state='pending' OR state='failed' AND next_attempt_at<=?) AND attempts<3 LIMIT 1").get(Date.now()) as AcquisitionRecord | undefined;
  }
  nextAcquisitionRetry(): number | undefined {
    return (this.db.prepare("SELECT MIN(next_attempt_at) AS due FROM article_acquisitions WHERE state='failed' AND attempts<3").get() as { due: number | null }).due ?? undefined;
  }
  beginMedia(row: MediaRecord): boolean {
    return Boolean(this.db.prepare("UPDATE article_media SET state='running',attempts=attempts+1 WHERE entry_id=? AND url=? AND state='pending'").run(row.entry_id, row.url).changes);
  }
  finishMedia(row: MediaRecord, failure: string, retryable: boolean): void {
    this.db.prepare("UPDATE article_media SET state='failed',failure=? WHERE entry_id=? AND url=? AND state!='ready'").run((retryable ? "transient:" : "permanent:") + failure, row.entry_id, row.url);
  }
  beginAcquisition(row: AcquisitionRecord): boolean {
    return Boolean(this.db.prepare("UPDATE article_acquisitions SET state='running',attempts=attempts+1,next_attempt_at=NULL WHERE entry_id=? AND (state='pending' OR state='failed' AND next_attempt_at<=?) AND attempts<3").run(row.entry_id,Date.now()).changes);
  }
  finishAcquisition(entryId: string, failure?: string): void {
    const row = this.db.prepare("SELECT attempts FROM article_acquisitions WHERE entry_id=?").get(entryId) as { attempts: number } | undefined;
    if (!row) return;
    if (failure && this.hasOriginal(entryId)) failure = undefined;
    this.db.prepare("UPDATE article_acquisitions SET state=?,failure=?,next_attempt_at=? WHERE entry_id=?")
      .run(failure ? "failed" : "done", failure ?? null, acquisitionRetryAt(failure,row.attempts), entryId);
  }
  retryTransient(includeAcquisitions = true): void {
    this.db.prepare("UPDATE article_media SET state='pending' WHERE state='failed' AND failure LIKE 'transient:%' AND attempts<3").run();
    if (includeAcquisitions) this.db.prepare(`UPDATE article_acquisitions SET state='pending',next_attempt_at=NULL WHERE state='failed'
      AND failure IN (${TRANSIENT_ACQUISITION_FAILURES.map(() => "?").join(",")}) AND attempts<3`).run(...TRANSIENT_ACQUISITION_FAILURES);
  }
}

export function articleImageUrls(article: ReaderArticle): string[] {
  if (article.document) return [...new Set([...articleDocumentImageUrls(article.document), ...(article.coverImageUrl ? [assertPublicUrl(article.coverImageUrl).toString()] : [])])];
  const $ = load(article.contentHtml);
  const urls = new Set<string>();
  for (const node of $("img[src]").toArray()) {
    try { urls.add(assertPublicUrl($(node).attr("src")!).toString()); } catch { /* Not a public image asset. */ }
  }
  if (article.coverImageUrl) urls.add(assertPublicUrl(article.coverImageUrl).toString());
  return [...urls];
}
