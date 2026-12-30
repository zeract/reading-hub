import { resolveArticleUrl } from "./content-url";
import { decodeRewriteResult } from "../rewrite-document";
import { ArticlePersistenceContentError } from "../library-write-contract";
import type Database from "better-sqlite3";
import { load } from "cheerio";
import { articleDocumentHtml, articleDocumentImageUrls, validArticleDocument } from "../../shared/article-document";
import { sanitizePublishedAt } from "../../shared/publication-date";
import { assertPublicUrl } from "../../shared/url";
import { contentHash } from "../content-hash";
import { feedDocumentMode } from "../feed-document";
import { isFeedDocument, isReaderSummaryContent, type Entry, type ReaderArticle, type ReaderOriginalAction } from "../../shared/types";
import { acquisitionRetryAt, isAcquisitionDenied, TRANSIENT_ACQUISITION_FAILURES } from "../article-acquisition-policy";
import type {ReaderImageResource} from '../../shared/reader-image';

export type MediaRecord = { entry_id: string; url: string; referrer: string; state: string; attempts: number };
type RecoveryEntry = Pick<Entry, "id" | "sourceId" | "createdAt" | "url">;
export type DocumentVersion = { quality: number; savedAt: number; subscription: number; kind: string; eligible: number };
function sameSource(a: DocumentVersion, b: DocumentVersion): boolean {
  return a.subscription === b.subscription && a.kind === b.kind && a.eligible === b.eligible;
}
// Saved links have no polling cycle. They still own a one-time acquisition.
// Keep selection, retry deadlines and the atomic claim on identical eligibility.
const ACTIVE_OWNER = "sub.subscribed=1 AND s.status<>'paused' AND (s.polling_enabled=1 OR s.kind='manual')";
const VISIBLE_OWNER = "NOT EXISTS(SELECT 1 FROM dismissed_contents WHERE canonical_identity=COALESCE(e.canonical_identity,e.canonical_url))";
const ELIGIBLE = `EXISTS(SELECT 1 FROM entries e JOIN sources s ON s.id=e.source_id
  JOIN subscriptions sub ON sub.source_id=s.id
  WHERE e.id=article_acquisitions.entry_id AND ${ACTIVE_OWNER} AND ${VISIBLE_OWNER})`;
// A permanent failure also has state='failed' but no deadline. Let SQLite
// seek the retry index by deadline instead of walking all such failures.
// likely() is only a planner hint; older libraries can still use other indexes.
const RETRY = "likely(state='failed') AND next_attempt_at IS NOT NULL";
const DUE = `(state='pending' OR ${RETRY} AND next_attempt_at<=?) AND attempts<3 AND ${ELIGIBLE}`;
type CommitResult = "saved" | "current" | "stale" | "unchanged";
export type AcquisitionRecord = { entry_id: string; state: string; attempts: number };
const MAX_DOCUMENT_BYTES = 24_000_000;
const IMAGE_DATA = /^data:(image\/(?:svg\+xml|avif|gif|jpe?g|png|webp|x-icon|vnd\.microsoft\.icon));base64,([A-Za-z0-9+/]*={0,2})$/;

export { ArticlePersistenceContentError };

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
        ON CONFLICT(entry_id,variant) DO UPDATE SET snapshot_json=excluded.snapshot_json,quality=excluded.quality,
          saved_at=MAX(excluded.saved_at,article_documents.saved_at+1)
        WHERE excluded.quality >= article_documents.quality`).run(entryId, variant, snapshot, quality, Date.now(), entryId);
      if (!result.changes) return false;
      this.reconcileMedia(entryId);
      if (!variant && quality === 2) {
        this.fillMissingPublicationDate(entryId, article);
        this.finishAcquisition(entryId);
      }
      return true;
    })();
  }

  /** The original and card must still refer to the same page at commit time. */
  private fillMissingPublicationDate(entryId: string, article: Pick<ReaderArticle, "entryId" | "contentMode" | "url" | "publishedAt">): void {
    const { publishedAt } = article;
    if (article.entryId !== entryId || (article.contentMode !== undefined && article.contentMode !== "article")
      || publishedAt === undefined || !Number.isSafeInteger(publishedAt) || publishedAt <= 0) return;
    const card = this.db.prepare(`SELECT title, summary, created_at, content_hash FROM entries
      WHERE id=? AND original_url=? AND published_at IS NULL`).get(entryId, article.url) as {
      title: string; summary: string | null; created_at: number; content_hash: string;
    } | undefined;
    if (!card || sanitizePublishedAt(publishedAt, Math.min(card.created_at, Date.now())) === undefined) return;

    // Recompute only a recognised metadata hash. Provider identities and
    // legacy hashes have their own contracts.
    const metadata = { title: card.title, summary: card.summary ?? undefined };
    const hash = card.content_hash === contentHash(metadata) ? contentHash({ ...metadata, publishedAt }) : card.content_hash;
    this.db.prepare("UPDATE entries SET published_at=?, content_hash=? WHERE id=? AND published_at IS NULL")
      .run(publishedAt, hash, entryId);
  }

  /** A metadata-only snapshot. No schema change or reservation survives a cancelled read. */
  documentVersion(entry: RecoveryEntry, variant = ""): DocumentVersion | undefined {
    return this.db.prepare(`SELECT COALESCE(d.quality,0) AS quality, COALESCE(d.saved_at,-1) AS savedAt,
        sub.updated_at AS subscription, s.kind, (${ACTIVE_OWNER}) AS eligible
      FROM entries e JOIN sources s ON s.id=e.source_id JOIN subscriptions sub ON sub.source_id=s.id
      LEFT JOIN article_documents d ON d.entry_id=e.id AND d.variant=?
      WHERE e.id=? AND e.source_id=? AND e.created_at=? AND e.original_url=?
        AND ${VISIBLE_OWNER}`)
      .get(variant, entry.id, entry.sourceId, entry.createdAt, entry.url) as DocumentVersion | undefined;
  }

  /** Only an explicit refresh may replace an existing original. Reading a
   * fallback must never undo a concurrent Feed update. Recheck under the same
   * write lock as the document, media reconciliation and task completion. */
  commitRead(entry: RecoveryEntry, variant: string, base: DocumentVersion, article: ReaderArticle | undefined,
    refresh: boolean, attempt?: number, failure?: string): CommitResult {
    return this.db.transaction((): CommitResult => {
      const current = this.documentVersion(entry, variant);
      if (!current || (article && article.entryId !== entry.id) || !sameSource(current, base)) return "stale";
      if (attempt !== undefined && !this.runningAttempt(entry.id, attempt)) return current.quality === 2 ? "current" : "stale";
      // A link opened before its first scheduled job can already have a
      // definitive refusal. Persist it with the fallback so that a local
      // reopen (including after restart) cannot enqueue a second request.
      if (attempt === undefined && !variant && current.eligible && current.quality < 2 && failure && isAcquisitionDenied(failure)) {
        this.db.prepare(`INSERT INTO article_acquisitions(entry_id,state,failure) VALUES (?,'failed',?)
          ON CONFLICT(entry_id) DO UPDATE SET state='failed',failure=excluded.failure,next_attempt_at=NULL
          WHERE state='pending' OR (state='failed' AND next_attempt_at IS NOT NULL)`).run(entry.id, failure);
      }
      // Summary and locally restored Feed results carry no new document.
      // Check the winner without bouncing the saved tree back over RPC.
      if (!article || isReaderSummaryContent(article.contentMode)) {
        return current.savedAt === base.savedAt && (!article || !current.quality) ? "unchanged" : "current";
      }
      if (current.quality === 2 && (!refresh || current.savedAt !== base.savedAt)) return "current";
      if (current.quality && isFeedDocument(article.contentMode)) return "current";
      return this.save(entry.id, article, variant) ? "saved" : "stale";
    }).immediate();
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
        AND ${VISIBLE_OWNER}`)
      .get(entry.id, entry.sourceId, entry.createdAt, entry.url, Number(includeSummary)) as { version: string } | undefined;
    if (!candidate) return;
    const current = this.read(entry.id);
    if (current?.contentMode === "feed_excerpt" || (includeSummary && !current)) return candidate.version;
  }

  private acquisitionRecord(entry: RecoveryEntry) {
    return this.db.prepare(`SELECT a.state, a.failure FROM article_acquisitions a JOIN entries e ON e.id=a.entry_id
      WHERE e.id=? AND e.source_id=? AND e.created_at=? AND e.original_url=?`)
      .get(entry.id, entry.sourceId, entry.createdAt, entry.url) as { state: string; failure: string | null } | undefined;
  }

  acquisitionState(entry: RecoveryEntry): string | undefined {
    return this.acquisitionRecord(entry)?.state;
  }

  /** Display hint only. The navigation and commit paths recheck the actual version. */
  originalAction(entry: RecoveryEntry, allowInline: boolean): ReaderOriginalAction {
    const task = this.acquisitionRecord(entry);
    if (task?.state !== "failed" || !task.failure || !isAcquisitionDenied(task.failure)) return "refresh";
    if (allowInline && task.failure === "http_403" && this.excerptRecoveryVersion(entry, true)) return "inline";
    return "external";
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
    const find = this.db.prepare<[string], { canonical_url: string; original_url: string; saved: number }>(
      `SELECT e.canonical_url, e.original_url, d.entry_id IS NOT NULL AS saved FROM entries e
       LEFT JOIN article_documents d INDEXED BY article_documents_quality ON d.entry_id=e.id AND d.variant='' AND d.quality>=2
       WHERE e.canonical_url=?`);
    return Boolean(resolveArticleUrl(canonicalUrl, key => find.get(key)).row?.saved);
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
  nextAcquisition(preferred?: string): AcquisitionRecord | undefined {
    const now = Date.now();
    if (preferred) {
      const selected = this.db.prepare(`SELECT * FROM article_acquisitions WHERE entry_id=? AND ${DUE}`)
        .get(preferred, now) as AcquisitionRecord | undefined;
      if (selected) return selected;
    }
    return this.db.prepare(`SELECT * FROM article_acquisitions WHERE ${DUE} LIMIT 1`).get(now) as AcquisitionRecord | undefined;
  }
  nextAcquisitionRetry(): number | undefined {
    return (this.db.prepare(`SELECT MIN(next_attempt_at) AS due FROM article_acquisitions
      WHERE ${RETRY} AND attempts<3 AND ${ELIGIBLE}`).get() as { due: number | null }).due ?? undefined;
  }
  beginMedia(row: MediaRecord): boolean {
    return Boolean(this.db.prepare("UPDATE article_media SET state='running',attempts=attempts+1 WHERE entry_id=? AND url=? AND state='pending'").run(row.entry_id, row.url).changes);
  }
  finishMedia(row: MediaRecord, failure: string, retryable: boolean): void {
    this.db.prepare("UPDATE article_media SET state='failed',failure=? WHERE entry_id=? AND url=? AND state!='ready'").run((retryable ? "transient:" : "permanent:") + failure, row.entry_id, row.url);
  }
  beginAcquisition(row: AcquisitionRecord): boolean {
    return Boolean(this.db.prepare(`UPDATE article_acquisitions SET state='running',attempts=attempts+1,next_attempt_at=NULL
      WHERE entry_id=? AND attempts=? AND ${DUE}`).run(row.entry_id, row.attempts, Date.now()).changes);
  }
  releaseAttempt(entryId: string, attempt: number): void {
    this.db.prepare(`UPDATE article_acquisitions SET state='pending',attempts=attempts-1
      WHERE entry_id=? AND state='running' AND attempts=?`).run(entryId, attempt);
  }
  private runningAttempt(entryId: string, attempt: number): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM article_acquisitions WHERE entry_id=? AND state='running' AND attempts=?").get(entryId, attempt));
  }
  finishAttempt(entry: RecoveryEntry, attempt: number, base: DocumentVersion, failure?: string): void {
    this.db.transaction(() => {
      if (!this.runningAttempt(entry.id, attempt)) return;
      const current = this.documentVersion(entry);
      if (!current || !sameSource(current, base)) {
        // The old attempt does not belong to the replacement source. Restore
        // only the claim we still own, preserving all previous retry history.
        this.releaseAttempt(entry.id, attempt);
        return;
      }
      this.finishAcquisition(entry.id, failure);
    }).immediate();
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
