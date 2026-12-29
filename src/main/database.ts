import {sourceCapabilities} from "../shared/source-capabilities";
import {subscriptionUrlIdentity} from "../shared/subscription-identity";
import {ContentMaintenance} from "./content-maintenance";
import {commitSyncBatch,saveCollectedEntries,type SyncCommitBatch} from "./sync-commit";
import {currentSourceForSync} from "./sync-state";
import type {DatabaseWriteMethod,RewriteMethod} from "./library-write-contract";
import type {StorageWorkerClient} from "./storage-worker-client";
import { articleUrlFromRow, resolveArticleUrl, translateUrlIdentity } from "./persistence/content-url";
import { ArticleStore } from "./persistence/article-store";
import { RewriteStore } from "./persistence/rewrite-store";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type {
  Account,
  AccountStatus,
  ConnectorId,
  ContentIdentityNamespace,
  ContentOrigin,
  Entry,
  EntryPage,
  EntryPageQuery,
  EntryListQuery,
  Facet,
  FacetReference,
  Followee,
  LibraryCounts,
  Source,
  SourceCollectionSettings,
  SourceFacet,
  SourceInput,
  SourceSettings,
  SourceStatus,
  Subscription,
  SubscriptionScope,
  SyncCheckpoint,
  SyncResult
} from "../shared/types";
import { articleRoute, assertPublicUrl } from "../shared/url";
import { isAuthorizedContentIdentity, isIdentityForCanonicalUrl, isRegisteredContentIdentity, isUrlDerivedContentIdentity } from "./content-identity";
import { defaultSubscriptionScope, facetIdentity, normaliseFacetReference, normaliseFacets, normaliseSubscriptionScope, sameFacetSelections } from "../shared/subscription-scope";
import {
  deletePromotedZhihuFollowEntries,
  deleteTaxonomyEntries,
  deleteRecruitmentEntries,
  deleteSupersededSourcePage,
  deleteUnsupportedZhihuFollowEntries,
  removeEntriesForSourceOrigins,
  repairGenericHomepageEntryUrls,
  repairScourRedirectEntries
} from "./persistence/legacy-content-repair";
import { migrateDatabaseSchema } from "./persistence/schema";
import { TODAY_PREVIEW_SIZE } from "../shared/today";
import { afterEntryCursor, entryPageCursor, ENTRY_ORDER_BY } from "./persistence/entry-order";

type SourceRow = {
  subscribed?: number;
  id: string;
  url: string;
  title: string;
  icon_url?: string | null;
  category?: string | null;
  kind: Source["kind"];
  status: SourceStatus;
  extraction_rule: string | null;
  polling_enabled: number;
  refresh_interval_minutes?: number | null;
  etag: string | null;
  validator_url?: string | null;
  last_modified: string | null;
  last_checked_at: number | null;
  last_successful_at?: number | null;
  next_check_at: number | null;
  consecutive_empty: number;
  failure_count: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  connector_id?: ConnectorId | null;
  account_id?: string | null;
  config_json?: string | null;
  metadata_revision?: number | null;
};

type EntryRow = {
  ingestion_kind?: "current" | "history";
  id: string;
  source_id: string;
  canonical_url: string;
  original_url: string;
  title: string;
  author: string | null;
  published_at: number | null;
  summary: string | null;
  image_url: string | null;
  content_hash: string;
  is_read: number;
  is_favorite: number;
  created_at: number;
  observed_at?: number | null;
  provider_id?: ConnectorId | null;
  external_id?: string | null;
  canonical_identity?: string | null;
  provider_label?: string | null;
};

type AccountRow = {
  id: string;
  connector_id: ConnectorId;
  display_name: string;
  subject_id: string | null;
  keychain_account: string | null;
  scopes_json: string;
  status: AccountStatus;
  config_json: string | null;
  created_at: number;
  updated_at: number;
};

type SubscriptionRow = {
  subscribed?: number;
  id: string;
  source_id: string;
  connector_id: ConnectorId;
  account_id: string | null;
  target_id: string | null;
  config_json: string | null;
  created_at: number;
  updated_at: number;
};

type SubscriptionScopeRow = {
  subscription_id: string;
  history_mode: string;
  history_limit: number | null;
  updated_at: number;
};

type FacetRow = {
  id: string;
  scheme: string;
  facet_key: string;
  label: string;
};

type OriginRow = {
  entry_id: string;
  source_id: string;
  provider_id: ConnectorId;
  provider_label: string | null;
  external_id: string;
  original_url: string;
  observed_at: number;
};

type OriginFacetRow = FacetRow & {
  entry_id: string;
  source_id: string;
  provider_id: ConnectorId;
  external_id: string;
};

const toOptionalNumber = (value: number | null): number | undefined => (value === null ? undefined : value);

function finiteTimestamp(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function boundedLimit(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(1, Math.min(10_000, Math.floor(value)));
}

const DEFAULT_ENTRY_PAGE_SIZE = 100;
const MAX_ENTRY_PAGE_SIZE = 200;
const SOURCE_SELECT = "SELECT sources.*, COALESCE((SELECT subscribed FROM subscriptions WHERE source_id = sources.id), 1) AS subscribed FROM sources";
const VISIBLE_ENTRY = "NOT EXISTS (SELECT 1 FROM dismissed_contents WHERE canonical_identity = COALESCE(entries.canonical_identity, entries.canonical_url))";
const COLLECTED_ORDER_BY = "entries.created_at DESC, entries.id DESC";

function boundedPageSize(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_ENTRY_PAGE_SIZE;
  return Math.max(1, Math.min(MAX_ENTRY_PAGE_SIZE, Math.floor(value)));
}

function originIdentity(origin: Pick<OriginRow, "entry_id" | "source_id" | "provider_id" | "external_id">): string {
  return `${origin.entry_id}\u0000${origin.source_id}\u0000${origin.provider_id}\u0000${origin.external_id}`;
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}

function normaliseSourceCategory(value: string | undefined): string | undefined {
  const category = value?.replace(/\s+/g, " ").trim();
  if (!category) return undefined;
  if (category.length > 60) throw new Error("来源分类最多 60 个字符。");
  return category;
}

function sourceFromRow(row: SourceRow): Source {
  return {
    id: row.id,
    url: row.url,
    title: row.title,
    iconUrl: row.icon_url ?? undefined,
    category: row.category?.trim() || undefined,
    kind: row.kind,
    connectorId: row.connector_id ?? row.kind,
    accountId: row.account_id ?? undefined,
    config: parseJsonRecord(row.config_json),
    metadataRevision: toOptionalNumber(row.metadata_revision ?? null),
    status: row.status,
    extractionRule: row.extraction_rule ? JSON.parse(row.extraction_rule) : undefined,
    subscribed: row.subscribed !== 0,
    pollingEnabled: Boolean(row.polling_enabled),
    refreshIntervalMinutes: toOptionalNumber(row.refresh_interval_minutes ?? null),
    etag: row.etag ?? undefined,
    validatorUrl: row.validator_url ?? undefined,
    lastModified: row.last_modified ?? undefined,
    lastCheckedAt: toOptionalNumber(row.last_checked_at),
    lastSuccessfulAt: toOptionalNumber(row.last_successful_at ?? null),
    nextCheckAt: toOptionalNumber(row.next_check_at),
    consecutiveEmpty: row.consecutive_empty,
    failureCount: row.failure_count,
    lastError: row.last_error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function entryFromRow(row: EntryRow): Entry {
  const canonicalUrl = articleUrlFromRow(row);
  return {
    ingestionKind: row.ingestion_kind ?? "current",
    id: row.id,
    sourceId: row.source_id,
    canonicalUrl,
    url: row.original_url,
    title: row.title,
    author: row.author ?? undefined,
    publishedAt: row.published_at ?? undefined,
    summary: row.summary ?? undefined,
    imageUrl: row.image_url ?? undefined,
    contentHash: row.content_hash,
    read: Boolean(row.is_read),
    favorite: Boolean(row.is_favorite),
    createdAt: row.created_at,
    observedAt: toOptionalNumber(row.observed_at ?? null),
    providerId: row.provider_id ?? undefined,
    providerLabel: row.provider_label ?? undefined,
    externalId: row.external_id ?? undefined,
    canonicalIdentity: row.canonical_identity == null ? undefined : translateUrlIdentity(row.canonical_identity, row.canonical_url, canonicalUrl)
  };
}

function parseJsonRecord(value: string | null | undefined): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function prepareFacetWriter(database: Database.Database) {
  const upsert = database.prepare(`INSERT INTO facets (id, scheme, facet_key, label, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(scheme, facet_key) DO UPDATE SET label = excluded.label, updated_at = excluded.updated_at
      RETURNING id`);
  return (facet: Facet, now: number): string => {
    // Return the retained ID on conflict, not the unused candidate UUID.
    const row = upsert.get(randomUUID(), facet.scheme, facet.key, facet.label, now, now) as { id: string } | undefined;
    if (!row) throw new Error("无法保存文章分类。");
    return row.id;
  };
}

function accountFromRow(row: AccountRow): Account {
  return {
    id: row.id,
    connectorId: row.connector_id,
    displayName: row.display_name,
    subjectId: row.subject_id ?? undefined,
    keychainAccount: row.keychain_account ?? undefined,
    scopes: parseJsonArray(row.scopes_json),
    status: row.status,
    config: parseJsonRecord(row.config_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function facetFromRow(row: FacetRow): Facet {
  return { scheme: row.scheme, key: row.facet_key, label: row.label };
}

function subscriptionFromRow(row: SubscriptionRow, scope: SubscriptionScope = defaultSubscriptionScope()): Subscription {
  return {
    id: row.id,
    sourceId: row.source_id,
    subscribed: row.subscribed !== 0,
    connectorId: row.connector_id,
    accountId: row.account_id ?? undefined,
    targetId: row.target_id ?? undefined,
    config: parseJsonRecord(row.config_json) ?? {},
    scope,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export class ReadingDatabase {
  private readonly db: Database.Database;
  private readonly openingDataVersion?: number;
  readonly rewrites: RewriteStore;
  readonly articles: ArticleStore;
  private readonly changeListeners = new Set<(revision: number) => void>();
  private publishedRevision = -1;
  private publishingChanges = false;
  private previousVisitAt = Date.now();
  private countsSnapshot?: { revision: number; start: number; end: number; previousVisitAt: number; counts: LibraryCounts };

  private writer?: StorageWorkerClient;
  setWriter(writer:StorageWorkerClient):void{this.writer=writer;}
  async write<K extends DatabaseWriteMethod>(method:K,...args:Parameters<ReadingDatabase[K]>):Promise<ReturnType<ReadingDatabase[K]>>{
    const result=this.writer?await this.writer.database(method,...args):Reflect.apply(this[method],this,args);
    if(method==="beginLibrarySession")this.previousVisitAt=result as number;
    this.publishChanges();return result;
  }
  async writeRewrite<K extends RewriteMethod>(method:K,...args:Parameters<RewriteStore[K]>):Promise<ReturnType<RewriteStore[K]>>{
    return this.writer?this.writer.rewrite(method,...args):Reflect.apply(this.rewrites[method],this.rewrites,args);
  }
  createSources(inputs:SourceInput[]):Source[]{return this.writeTransaction(()=>{
    const identities=new Set(this.listSources().map(subscriptionUrlIdentity)),created:Source[]=[];
    for(const input of inputs){const identity=subscriptionUrlIdentity(input);if(identities.has(identity))continue;created.push(this.createSource(input));identities.add(identity);}
    return created;
  });}
  createSourceWithEntries(input:SourceInput,id:string,entries:Entry[],namespaces:readonly ContentIdentityNamespace[]):{source:Source;created:boolean}{
    return this.writeTransaction(()=>{
      const identity=subscriptionUrlIdentity(input),existing=this.getSourceByUrl(input.url)??this.listSources().find(source=>subscriptionUrlIdentity(source)===identity);
      if(existing)return {source:existing,created:false};
      const source=this.insertSource(input,id);
      const saved=saveCollectedEntries(this,source,entries,namespaces);
      if(saved.identityConflicts)this.recordSyncEvent(source.id,"warning",entries.length,saved.inserted,`预览已跳过 ${saved.identityConflicts} 条身份冲突内容`);
      return {source,created:true};
    });
  }
  commitSync(batch:SyncCommitBatch){return commitSyncBatch(this,batch);}
  commitSyncFailure(source:Source,subscription:Subscription|undefined,message:string,retryAfterMs?:number):Source{
    return this.writeTransaction(()=>this.markFailure(currentSourceForSync(this,source,subscription),message,retryAfterMs));
  }
  prepareSourceMaintenance(source:Source){return new ContentMaintenance(this).prepareForSync(source);}
  runStartupMaintenance(){return new ContentMaintenance(this).runStartupMaintenance();}

  beginLibrarySession(now = Date.now()): number {
    const row = this.db.prepare("SELECT last_visit_at FROM library_state WHERE id = 1").get() as { last_visit_at: number | null };
    this.previousVisitAt = row.last_visit_at ?? now;
    this.db.prepare("UPDATE library_state SET last_visit_at = ? WHERE id = 1").run(now);
    return this.previousVisitAt;
  }

  getLibraryRevision(): number {
    return (this.db.prepare("SELECT revision FROM library_state WHERE id = 1").get() as { revision: number }).revision;
  }

  onLibraryChanged(listener: (revision: number) => void): () => void {
    // Only a fresh subscription may establish a baseline, and never from
    // uncommitted writes or while existing observers are receiving a revision.
    if (!this.changeListeners.size && !this.publishingChanges && !this.db.inTransaction) {
      this.publishedRevision = this.getLibraryRevision();
    }
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  publishChanges(): void {
    if (!this.db.open || this.db.inTransaction || !this.changeListeners.size || this.publishingChanges) return;
    this.publishingChanges = true;
    try {
      // Finish each revision before delivering writes made by its callbacks.
      // These are invalidations, so multiple committed writes may coalesce.
      while (this.db.open && !this.db.inTransaction && this.changeListeners.size) {
        const revision = this.getLibraryRevision();
        if (revision === this.publishedRevision) break;
        this.publishedRevision = revision;
        for (const listener of [...this.changeListeners]) {
          if (!this.changeListeners.has(listener)) continue;
          try { listener(revision); } catch { /* A disconnected observer cannot roll back committed library data. */ }
        }
      }
    } finally {
      this.publishingChanges = false;
    }
  }

  constructor(filePath: string, mode: "initialize" | "readonly" | "verified" = "initialize") {
    this.db = new Database(filePath, { readonly: mode === "readonly", fileMustExist: mode !== "initialize" });
    try {
      this.db.pragma("foreign_keys = ON");
      if (mode === "verified") this.openingDataVersion = this.db.pragma("data_version", { simple: true }) as number;
      if (mode === "initialize") {
        this.db.pragma("journal_mode = WAL");
        migrateDatabaseSchema(this.db);
      } else {
        // The preview and serving connections may neither create nor upgrade
        // the library. Counts must use the same last visit before and after
        // the startup transaction, without advancing it on a failed check.
        const row = this.db.prepare("SELECT last_visit_at FROM library_state WHERE id=1").get() as { last_visit_at: number | null };
        this.previousVisitAt = row.last_visit_at ?? this.previousVisitAt;
      }
      this.rewrites = new RewriteStore(this.db);
      this.articles = new ArticleStore(this.db);
      this.publishedRevision = this.getLibraryRevision();
    } catch (error) {
      // A failed constructor has no owner that can later close its handle.
      this.db.close();
      throw error;
    }
  }

  /** A host-owned synchronous unit of work; network work must finish before entry. */
  writeTransaction<T>(write: () => T & (T extends PromiseLike<unknown> ? never : unknown)): T {
    const result = this.db.transaction(write).immediate();
    this.publishChanges();
    return result;
  }

  createSource(input: SourceInput): Source {
    return this.writeTransaction(() => this.getSourceByUrl(input.url) ?? this.insertSource(input));
  }

  private insertSource(input: SourceInput, sourceId: string = randomUUID()): Source {
    const now = Date.now();
    const source: Source = {
      id: sourceId,
      url: input.url,
      title: input.title,
      category: normaliseSourceCategory(input.category),
      kind: input.kind,
      connectorId: input.connectorId ?? input.kind,
      accountId: input.accountId,
      config: input.config,
      status: input.status ?? "active",
      extractionRule: input.extractionRule,
      pollingEnabled: input.pollingEnabled,
      refreshIntervalMinutes: input.refreshIntervalMinutes,
      nextCheckAt: input.pollingEnabled ? now : undefined,
      consecutiveEmpty: 0,
      failureCount: 0,
      createdAt: now,
      updatedAt: now
    };
    this.db
      .prepare(`INSERT INTO sources (
          id, url, title, category, kind, status, extraction_rule, polling_enabled, refresh_interval_minutes, next_check_at,
          consecutive_empty, failure_count, connector_id, account_id, config_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)`)
      .run(
        source.id,
        source.url,
        source.title,
        source.category ?? null,
        source.kind,
        source.status,
        source.extractionRule ? JSON.stringify(source.extractionRule) : null,
        Number(source.pollingEnabled),
        source.refreshIntervalMinutes ?? null,
        source.nextCheckAt ?? null,
        source.connectorId,
        source.accountId ?? null,
        source.config ? JSON.stringify(source.config) : null,
        now,
        now
      );
    this.ensureSubscriptionForSource(source);
    return this.getSource(source.id)!;
  }

  private ensureSubscriptionForSource(source: Source): Subscription {
    const subscription: Subscription = {
      id: source.id,
      sourceId: source.id,
      connectorId: source.connectorId ?? source.kind,
      accountId: source.accountId,
      targetId: typeof source.config?.targetId === "string" ? source.config.targetId : undefined,
      config: source.config ?? {},
      scope: defaultSubscriptionScope(),
      createdAt: source.createdAt,
      updatedAt: source.updatedAt
    };
    this.db.prepare(`INSERT INTO subscriptions (id, source_id, connector_id, account_id, target_id, config_json, created_at, updated_at)
      VALUES (@id, @sourceId, @connectorId, @accountId, @targetId, @configJson, @createdAt, @updatedAt)
      ON CONFLICT(source_id) DO UPDATE SET connector_id = excluded.connector_id, account_id = excluded.account_id, target_id = excluded.target_id,
        config_json = excluded.config_json, updated_at = excluded.updated_at`).run({
      ...subscription,
      accountId: subscription.accountId ?? null,
      configJson: JSON.stringify(subscription.config)
    });
    this.db.prepare(`INSERT OR IGNORE INTO subscription_scopes (subscription_id, history_mode, history_limit, updated_at)
      VALUES (?, 'none', NULL, ?)`).run(subscription.id, subscription.updatedAt);
    return subscription;
  }

  getSource(id: string): Source | undefined {
    const row = this.db.prepare(`${SOURCE_SELECT} WHERE id = ?`).get(id) as SourceRow | undefined;
    return row ? sourceFromRow(row) : undefined;
  }

  updateSourceSettings(sourceId: string, settings: SourceSettings): Source {
    const source = this.getSource(sourceId);
    if (!source) throw new Error("来源不存在。");
    settings={...settings,pollingEnabled:source.subscribed===false||settings.kind==="manual"?false:settings.pollingEnabled};
    const now = Date.now();
    const kindChanged = source.kind !== settings.kind;
    const scheduleChanged = kindChanged || source.pollingEnabled !== settings.pollingEnabled
      || source.refreshIntervalMinutes !== settings.refreshIntervalMinutes;
    // Renaming/moving a source must not postpone an already-due poll or replace
    // a failure backoff. Recompute only when scheduling inputs actually change.
    const nextCheckAt = scheduleChanged
      ? settings.pollingEnabled ? now + refreshDelay(settings.refreshIntervalMinutes) : null
      : source.nextCheckAt ?? null;
    const extractionRule = kindChanged && settings.kind !== "generic" ? null : source.extractionRule ? JSON.stringify(source.extractionRule) : null;
    this.db.transaction(() => {
      this.db.prepare(`UPDATE sources SET title = ?, category = ?, kind = ?, polling_enabled = ?, refresh_interval_minutes = ?,
        metadata_revision = CASE WHEN ? THEN NULL ELSE metadata_revision END,
        extraction_rule = ?,
        status = CASE WHEN ? OR (? AND status = 'paused') THEN 'active' ELSE status END,
        next_check_at = ?, updated_at = ? WHERE id = ?`)
        .run(settings.title, normaliseSourceCategory(settings.category) ?? null, settings.kind, Number(settings.pollingEnabled), settings.refreshIntervalMinutes ?? null,
          Number(kindChanged), extractionRule, Number(kindChanged), Number(settings.pollingEnabled), nextCheckAt, now, sourceId);
      if (kindChanged) {
        // SourceKind is a UI compatibility category, while connectorId identifies
        // the host-owned protocol. Only an explicit kind change switches adapters.
        // A checkpoint belongs to a protocol, not to its UI source identity.
        this.resetSyncProgress(sourceId, now);
        this.db.prepare("UPDATE subscriptions SET connector_id = ?, account_id = NULL, target_id = NULL, config_json = NULL, updated_at = ? WHERE source_id = ?")
          .run(settings.kind, now, sourceId);
        // Facet IDs are provider-scoped. Carrying a selected RSS category
        // into a different connector would silently filter all of its cards,
        // so a user-confirmed connector switch restores the conservative
        // current-Feed/no-selection policy.
        this.db.prepare(`INSERT OR IGNORE INTO subscription_scopes (subscription_id, history_mode, history_limit, updated_at)
          SELECT id, 'none', NULL, ? FROM subscriptions WHERE source_id = ?`).run(now, sourceId);
        this.db.prepare(`DELETE FROM subscription_scope_facets
          WHERE subscription_id IN (SELECT id FROM subscriptions WHERE source_id = ?)`)
          .run(sourceId);
        this.db.prepare(`UPDATE subscription_scopes SET history_mode = 'none', history_limit = NULL, updated_at = ?
          WHERE subscription_id IN (SELECT id FROM subscriptions WHERE source_id = ?)`)
          .run(now, sourceId);
        // A connector switch can expose cards collected by a different legacy
        // path. Let the source-scoped maintenance pass inspect it once again.
        this.db.prepare("DELETE FROM source_maintenance WHERE source_id = ?").run(sourceId);
      }
    })();
    return this.getSource(sourceId)!;
  }

  /** Called within the configuration transaction. A cursor or HTTP validator
   * only proves collection under the protocol and filters that produced it. */
  private resetSyncProgress(sourceId: string, now: number): void {
    this.db.prepare("UPDATE sources SET etag = NULL, last_modified = NULL, validator_url = NULL, updated_at = ? WHERE id = ?")
      .run(now, sourceId);
    this.db.prepare("DELETE FROM sync_checkpoints WHERE subscription_id IN (SELECT id FROM subscriptions WHERE source_id = ?)")
      .run(sourceId);
  }

  pauseSource(sourceId: string, reason: string): Source {
    const source = this.getSource(sourceId);
    if (!source) throw new Error("来源不存在。");
    const now = Date.now();
    this.db.prepare(`UPDATE sources SET status = 'paused', polling_enabled = 0, next_check_at = NULL,
      last_error = ?, updated_at = ? WHERE id = ?`)
      .run(reason.slice(0, 300), now, sourceId);
    return this.getSource(sourceId)!;
  }

  /**
   * Repairs the legacy automatic-failure state machine. Earlier builds wrote
   * `paused + polling_enabled=1` after five transient failures, leaving a
   * source outside the scheduler forever. A genuine pause always disables
   * polling, so this only touches internally inconsistent legacy rows.
   */
  resumeLegacyAutoPausedSources(now = Date.now()): number {
    const sources = this.db.prepare(`SELECT id FROM sources
      WHERE status = 'paused' AND polling_enabled = 1 ORDER BY updated_at ASC`).all() as Array<{ id: string }>;
    const resume = this.db.prepare(`UPDATE sources SET status = 'error', next_check_at = ?, updated_at = ? WHERE id = ?`);
    this.db.transaction(() => {
      for (const source of sources) resume.run(now + legacyResumeJitter(source.id), now, source.id);
    })();
    return sources.length;
  }

  getSourceByUrl(url: string): Source | undefined {
    const row = this.db.prepare(`${SOURCE_SELECT} WHERE url = ?`).get(url) as SourceRow | undefined;
    return row ? sourceFromRow(row) : undefined;
  }

  listSources(): Source[] {
    return (this.db.prepare(`${SOURCE_SELECT} ORDER BY updated_at DESC`).all() as SourceRow[]).map(sourceFromRow);
  }

  /** Internal maintenance state; never exposed over IPC or attached to a source. */
  getSourceMaintenanceRevision(sourceId: string): number | undefined {
    const row = this.db.prepare("SELECT revision FROM source_maintenance WHERE source_id = ?").get(sourceId) as { revision: number } | undefined;
    return row?.revision;
  }

  markSourceMaintenanceRevision(sourceId: string, revision: number): void {
    if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("维护版本必须是正整数。");
    this.db.prepare(`INSERT INTO source_maintenance (source_id, revision, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET revision = excluded.revision, updated_at = excluded.updated_at`)
      .run(sourceId, revision, Date.now());
  }

  getSubscriptionForSource(sourceId: string): Subscription | undefined {
    const row = this.db.prepare("SELECT * FROM subscriptions WHERE source_id = ?").get(sourceId) as SubscriptionRow | undefined;
    return row ? subscriptionFromRow(row, this.getSubscriptionScope(row.id)) : undefined;
  }

  /**
   * Safe, renderer-ready collection metadata. Local source folders remain on
   * `Source.category`; these facets describe only content attributed to this
   * source's connector origins.
   */
  getSourceCollectionSettings(sourceId: string): SourceCollectionSettings {
    const subscription = this.getSubscriptionForSource(sourceId);
    if (!subscription) throw new Error("来源不存在。");
    return { scope: subscription.scope, facets: this.listSourceFacets(sourceId) };
  }

  listSourceFacets(sourceId: string): SourceFacet[] {
    const rows = this.db.prepare(`SELECT facets.scheme, facets.facet_key, facets.label, COUNT(DISTINCT entry_origin_facets.entry_id) AS entry_count
      FROM entry_origin_facets
      INNER JOIN facets ON facets.id = entry_origin_facets.facet_id
      WHERE entry_origin_facets.source_id = ?
      GROUP BY facets.id, facets.scheme, facets.facet_key, facets.label
      ORDER BY entry_count DESC, facets.label COLLATE NOCASE ASC, facets.scheme ASC, facets.facet_key ASC`).all(sourceId) as Array<FacetRow & { entry_count: number }>;
    return rows.map((row) => ({ ...facetFromRow(row), sourceId, entryCount: row.entry_count }));
  }

  /**
   * Replaces the selection and invalidates progress atomically when current
   * collection filters change. Retained content and connector config survive.
   */
  updateSubscriptionScope(sourceId: string, requestedScope: SubscriptionScope): Subscription {
    const subscription = this.getSubscriptionForSource(sourceId);
    if (!subscription) throw new Error("来源不存在。");
    const scope = normaliseSubscriptionScope(requestedScope);
    if (scope.history.mode === "selected" && !scope.facetSelections.length) {
      throw new Error("选择分类历史时至少选择一个分类。");
    }
    if (scope.history.mode === "all" && scope.facetSelections.length) {
      throw new Error("导入全部历史时不能同时筛选文章分类。");
    }
    const now = Date.now();
    const writeFacet = prepareFacetWriter(this.db);
    const insertScopeFacet = this.db.prepare("INSERT OR IGNORE INTO subscription_scope_facets (subscription_id, facet_id) VALUES (?, ?)");
    const clearScopeFacets = this.db.prepare("DELETE FROM subscription_scope_facets WHERE subscription_id = ?");
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO subscription_scopes (subscription_id, history_mode, history_limit, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(subscription_id) DO UPDATE SET history_mode = excluded.history_mode,
          history_limit = excluded.history_limit, updated_at = excluded.updated_at`)
        .run(subscription.id, scope.history.mode, scope.history.limit ?? null, now);
      clearScopeFacets.run(subscription.id);
      for (const facet of scope.facetSelections) {
        insertScopeFacet.run(subscription.id, writeFacet(facet, now));
      }
      if (!sameFacetSelections(subscription.scope.facetSelections, scope.facetSelections)) {
        this.resetSyncProgress(sourceId, now);
      }
    })();
    return this.getSubscriptionForSource(sourceId)!;
  }

  private getSubscriptionScope(subscriptionId: string): SubscriptionScope {
    const row = this.db.prepare("SELECT * FROM subscription_scopes WHERE subscription_id = ?").get(subscriptionId) as SubscriptionScopeRow | undefined;
    if (!row) return defaultSubscriptionScope();
    const facets = this.db.prepare(`SELECT facets.id, facets.scheme, facets.facet_key, facets.label
      FROM subscription_scope_facets
      INNER JOIN facets ON facets.id = subscription_scope_facets.facet_id
      WHERE subscription_scope_facets.subscription_id = ?
      ORDER BY facets.label COLLATE NOCASE ASC, facets.scheme ASC, facets.facet_key ASC`).all(subscriptionId) as FacetRow[];
    return normaliseSubscriptionScope({
      facetSelections: facets.map(facetFromRow),
      history: {
        mode: row.history_mode as SubscriptionScope["history"]["mode"],
        ...(row.history_limit === null ? {} : { limit: row.history_limit })
      }
    });
  }

  getCheckpoint(subscriptionId: string): SyncCheckpoint | undefined {
    const row = this.db.prepare("SELECT * FROM sync_checkpoints WHERE subscription_id = ?").get(subscriptionId) as {
      subscription_id: string; cursor: string | null; since_id: string | null; data_json: string | null; updated_at: number;
    } | undefined;
    if (!row) return undefined;
    return {
      subscriptionId: row.subscription_id,
      cursor: row.cursor ?? undefined,
      sinceId: row.since_id ?? undefined,
      data: parseJsonRecord(row.data_json),
      updatedAt: row.updated_at
    };
  }

  saveCheckpoint(subscriptionId: string, checkpoint: Omit<SyncCheckpoint, "subscriptionId" | "updatedAt">): SyncCheckpoint {
    const now = Date.now();
    this.db.prepare(`INSERT INTO sync_checkpoints (subscription_id, cursor, since_id, data_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(subscription_id) DO UPDATE SET cursor = excluded.cursor, since_id = excluded.since_id,
        data_json = excluded.data_json, updated_at = excluded.updated_at`)
      .run(subscriptionId, checkpoint.cursor ?? null, checkpoint.sinceId ?? null, checkpoint.data ? JSON.stringify(checkpoint.data) : null, now);
    return this.getCheckpoint(subscriptionId)!;
  }

  getAccount(id: string): Account | undefined {
    const row = this.db.prepare("SELECT * FROM accounts WHERE id = ?").get(id) as AccountRow | undefined;
    return row ? accountFromRow(row) : undefined;
  }

  listAccounts(connectorId?: ConnectorId): Account[] {
    const rows = connectorId
      ? this.db.prepare("SELECT * FROM accounts WHERE connector_id = ? ORDER BY updated_at DESC").all(connectorId)
      : this.db.prepare("SELECT * FROM accounts ORDER BY updated_at DESC").all();
    return (rows as AccountRow[]).map(accountFromRow);
  }

  saveAccount(input: Omit<Account, "id" | "createdAt" | "updatedAt"> & { id?: string }): Account {
    const now = Date.now();
    const id = input.id ?? randomUUID();
    this.db.prepare(`INSERT INTO accounts (id, connector_id, display_name, subject_id, keychain_account, scopes_json, status, config_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name, subject_id = excluded.subject_id,
        keychain_account = excluded.keychain_account, scopes_json = excluded.scopes_json, status = excluded.status,
        config_json = excluded.config_json, updated_at = excluded.updated_at`)
      .run(id, input.connectorId, input.displayName, input.subjectId ?? null, input.keychainAccount ?? null,
        JSON.stringify(input.scopes), input.status, input.config ? JSON.stringify(input.config) : null, now, now);
    return this.getAccount(id)!;
  }

  /** Credential cleanup may only remove an account already detached from sources. */
  deleteAccount(id: string): void {
    this.db.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM sources WHERE account_id = ? UNION ALL SELECT 1 FROM subscriptions WHERE account_id = ? LIMIT 1").get(id, id)) {
        throw new Error("账号仍被来源引用，不能删除。");
      }
      this.db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
    })();
  }

  recordSyncEvent(sourceId: string, outcome: "success" | "failure" | "warning", fetchedCount = 0, insertedCount = 0, message?: string): void {
    this.db.prepare(`INSERT INTO sync_events (id, source_id, outcome, fetched_count, inserted_count, message, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), sourceId, outcome, fetchedCount, insertedCount, message?.slice(0, 300) ?? null, Date.now());
  }

  listSyncEvents(sourceId?: string, limit = 100): Array<{ sourceId: string; outcome: string; fetchedCount: number; insertedCount: number; message?: string; createdAt: number }> {
    const rows = sourceId
      ? this.db.prepare("SELECT source_id, outcome, fetched_count, inserted_count, message, created_at FROM sync_events WHERE source_id = ? ORDER BY created_at DESC LIMIT ?").all(sourceId, limit)
      : this.db.prepare("SELECT source_id, outcome, fetched_count, inserted_count, message, created_at FROM sync_events ORDER BY created_at DESC LIMIT ?").all(limit);
    return (rows as Array<any>).map((row) => ({
      sourceId: row.source_id,
      outcome: row.outcome,
      fetchedCount: row.fetched_count,
      insertedCount: row.inserted_count,
      message: row.message ?? undefined,
      createdAt: row.created_at
    }));
  }

  listDueSources(now = Date.now()): Source[] {
    return (
      this.db
        .prepare(`SELECT * FROM sources
          WHERE EXISTS (SELECT 1 FROM subscriptions WHERE source_id = sources.id AND subscribed = 1) AND polling_enabled = 1 AND status IN ('active', 'error') AND next_check_at IS NOT NULL AND next_check_at <= ?
          ORDER BY next_check_at ASC`)
        .all(now) as SourceRow[]
    ).map(sourceFromRow);
  }

  listEntries(sourceId?: string, limit?: number): Entry[];
  listEntries(query?: EntryListQuery): Entry[];
  listEntries(sourceOrQuery?: string | EntryListQuery, legacyLimit = 200): Entry[] {
    const query: EntryListQuery = typeof sourceOrQuery === "string"
      ? { sourceId: sourceOrQuery, limit: legacyLimit }
      : sourceOrQuery ?? { limit: legacyLimit };
    const filter = this.entryFilter(query);
    if (!filter) return [];
    const { conditions, parameters } = filter;
    const limit = boundedLimit(query.limit);
    const statement = this.db.prepare(`SELECT id, source_id, canonical_url, original_url, title, author, published_at, summary,
      image_url, content_hash, is_read, is_favorite, created_at, observed_at, provider_id, provider_label, external_id, canonical_identity, ingestion_kind
      FROM entries${conditions.length ? ` WHERE ${conditions.join(" AND ")}` : ""}
      ORDER BY ${query.sort === "collected" ? COLLECTED_ORDER_BY : ENTRY_ORDER_BY}${limit ? " LIMIT ?" : ""}`);
    if (limit) parameters.push(limit);
    const rows = statement.all(...parameters) as EntryRow[];
    return this.withOrigins(rows.map(entryFromRow));
  }

  /**
   * The renderer's timeline never asks SQLite to materialise an arbitrary
   * source history. It reads small, stable pages and offers an explicit
   * continuation, preserving responsiveness for large feeds without a hidden
   * 200-entry ceiling.
   */
  listEntryPage(query: EntryPageQuery = {}): EntryPage {
    const filter = this.entryFilter(query);
    if (!filter) return { entries: [] };
    const { conditions, parameters } = filter;
    const omitted = query.todayAttention?.occasional;
    if (query.todayGroup && omitted?.length) {
      // Restrict before ranking and pagination. Keep the query plan independent
      // of the number of choices and stay below SQLite's bound variable limit.
      conditions.push("entries.source_id NOT IN (SELECT value FROM json_each(?))");
      parameters.push(JSON.stringify(omitted));
    }
    if (query.todayGroup === "preview") return this.todayPreview(query, conditions, parameters);
    if (query.todayGroup) {
      // Shared entries are attributed to their displayed primary source once.
      // Opening a source from its header still includes all of its origins.
      conditions.push("entries.source_id = ?");
      parameters.push(query.todayGroup.sourceId);
    }
    if (query.cursor) {
      // A row-value comparison lets entries_collection seek directly to the
      // cursor and retain index order, instead of merging two OR ranges or
      // scanning all newer entries. Both columns are non-null in saved cards.
      const cursor = query.sort === "collected"
        ? { sql: "(entries.created_at, entries.id) < (?, ?)", parameters: [query.cursor.createdAt, query.cursor.id] }
        : afterEntryCursor(query.cursor);
      conditions.push(cursor.sql);
      parameters.push(...cursor.parameters);
    }
    const pageSize = boundedPageSize(query.pageSize);
    const rows = this.db.prepare(`SELECT id, source_id, canonical_url, original_url, title, author, published_at, summary,
      image_url, content_hash, is_read, is_favorite, created_at, observed_at, provider_id, provider_label, external_id, canonical_identity, ingestion_kind
      FROM entries${conditions.length ? ` WHERE ${conditions.join(" AND ")}` : ""}
      ORDER BY ${query.sort === "collected" ? COLLECTED_ORDER_BY : ENTRY_ORDER_BY} LIMIT ?`)
      .all(...parameters, pageSize + 1) as EntryRow[];
    const pageRows = rows.slice(0, pageSize);
    const entries = this.withOrigins(pageRows.map(entryFromRow));
    const lastEntry = entries.at(-1);
    return {
      entries,
      ...(rows.length > pageSize && lastEntry ? { nextCursor: entryPageCursor(lastEntry) } : {})
    };
  }

  /** Rank just today's keys, then fetch card fields only for the visible
   * previews. A page ends on a source boundary. Its cursor is the last
   * group's newest entry, independent of that group's overflow cursor. */
  private todayPreview(query: EntryPageQuery, conditions: string[], parameters: Array<string | number>): EntryPage {
    const capacity = boundedPageSize(query.pageSize);
    const limit = Math.max(1, Math.floor(capacity / TODAY_PREVIEW_SIZE));
    const after = query.cursor && afterEntryCursor(query.cursor);
    const projected = Boolean(query.todayAttention);
    const priority = new Set(query.todayAttention?.priority);
    // If the entire visible day fits, include priority articles immediately.
    // Larger days retain the same bounded preview and continuation cursors.
    const includePriority = priority.size
      ? "OR (ranked.visible_total <= ? AND ranked.source_id IN (SELECT value FROM json_each(?)))" : "";
    const rows = this.db.prepare(`WITH ranked AS (
      SELECT id, source_id, timeline_group, timeline_published, timeline_observed, created_at,
        ${projected ? "COUNT(*) OVER () AS visible_total," : ""}
        ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY ${ENTRY_ORDER_BY}) AS ordinal,
        COUNT(*) OVER (PARTITION BY source_id) AS total
      FROM entries WHERE ${conditions.join(" AND ")}
    ), heads AS (
      SELECT source_id, ROW_NUMBER() OVER (ORDER BY ${ENTRY_ORDER_BY}) AS position
      FROM ranked entries WHERE ordinal = 1 ${after ? "AND " + after.sql : ""}
      ORDER BY ${ENTRY_ORDER_BY} LIMIT ?
    )
    SELECT entries.*, ranked.ordinal, ranked.total, heads.position ${projected ? ", ranked.visible_total" : ""}
    FROM heads JOIN ranked USING(source_id) JOIN entries ON entries.id = ranked.id
    WHERE ranked.ordinal <= ? ${includePriority} ORDER BY heads.position, ranked.ordinal`)
      .all(...parameters, ...(after?.parameters ?? []), limit + 1, TODAY_PREVIEW_SIZE,
        ...(priority.size ? [capacity, JSON.stringify(query.todayAttention!.priority)] : [])) as Array<EntryRow & {
        total: number; ordinal: number; position: number; visible_total?: number;
      }>;
    const entries: Entry[] = [];
    const todayGroups: NonNullable<EntryPage["todayGroups"]> = [];
    let head: Entry | undefined;
    for (const [index, row] of rows.entries()) {
      if (row.position > limit) break;
      const entry = entryFromRow(row);
      entries.push(entry);
      if (row.ordinal === 1) {
        head = entry;
        todayGroups.push({ sourceId: entry.sourceId, total: row.total, ...(priority.has(entry.sourceId) ? { priority: true } : {}) });
      }
      if (row.total > row.ordinal && rows[index + 1]?.source_id !== row.source_id) {
        todayGroups[todayGroups.length - 1].nextCursor = entryPageCursor(entry);
      }
    }
    return {
      entries: this.withOrigins(entries), todayGroups,
      ...(projected ? { todayTotal: rows[0]?.visible_total ?? 0 } : {}),
      ...(head && rows.at(-1)!.position > limit ? { nextCursor: entryPageCursor(head) } : {})
    };
  }

  /** Shared filter compiler for bounded and legacy entry list reads. */
  private entryFilter(query: Omit<EntryListQuery, "limit">): { conditions: string[]; parameters: Array<string | number> } | undefined {
    const startAt = finiteTimestamp(query.startAt);
    const endAt = finiteTimestamp(query.endAt);
    if (startAt !== undefined && endAt !== undefined && endAt <= startAt) return undefined;

    const conditions: string[] = [query.dismissed ? `NOT (${VISIBLE_ENTRY})` : VISIBLE_ENTRY];
    if (query.publishedOnly) conditions.push("entries.published_at IS NOT NULL");
    const parameters: Array<string | number> = [];
    if (query.sourceId) {
      conditions.push(`(entries.source_id = ? OR EXISTS (
        SELECT 1 FROM entry_origins WHERE entry_origins.entry_id = entries.id AND entry_origins.source_id = ?
      ))`);
      parameters.push(query.sourceId, query.sourceId);
    }
    if (query.collection) {
      conditions.push("entries.ingestion_kind = ?");
      parameters.push(query.collection);
    }
    for (const term of entrySearchTerms(query.search)) {
      const pattern = `%${escapeLikePattern(term)}%`;
      conditions.push(`(
        entries.title LIKE ? ESCAPE '\\' COLLATE NOCASE
        OR COALESCE(entries.author, '') LIKE ? ESCAPE '\\' COLLATE NOCASE
        OR COALESCE(entries.summary, '') LIKE ? ESCAPE '\\' COLLATE NOCASE
      )`);
      parameters.push(pattern, pattern, pattern);
    }
    // Selecting a source means “show this subscription as configured”.  An
    // explicit empty array remains an escape hatch for maintenance/auditing
    // callers that deliberately need every retained origin.
    const implicitSelections = query.sourceId && query.facetSelections === undefined
      ? this.getSubscriptionForSource(query.sourceId)?.scope.facetSelections ?? []
      : query.facetSelections ?? [];
    const facetSelections = new Map<string, FacetReference>();
    for (const selection of implicitSelections) {
      const normalised = normaliseFacetReference(selection);
      if (normalised) facetSelections.set(facetIdentity(normalised), normalised);
    }
    if (facetSelections.size) {
      const selections = [...facetSelections.values()];
      const sameSource = query.sourceId ? " AND entry_origin_facets.source_id = ?" : "";
      const selectedFacetSql = selections.map(() => "(facets.scheme = ? AND facets.facet_key = ?)").join(" OR ");
      conditions.push(`EXISTS (
        SELECT 1 FROM entry_origin_facets
        INNER JOIN facets ON facets.id = entry_origin_facets.facet_id
        WHERE entry_origin_facets.entry_id = entries.id${sameSource}
          AND (${selectedFacetSql})
      )`);
      if (query.sourceId) parameters.push(query.sourceId);
      for (const selection of selections) parameters.push(selection.scheme, selection.key);
    }
    const dateFilter = entryDateFilter(startAt, endAt, query.collectedToday ? "today" : query.publishedOnly ? "published" : "timeline");
    if (dateFilter.sql) conditions.push(dateFilter.sql);
    parameters.push(...dateFilter.parameters);
    if (query.read !== undefined) {
      conditions.push("entries.is_read = ?");
      parameters.push(query.read ? 1 : 0);
    }
    if (query.favorite !== undefined) {
      conditions.push("entries.is_favorite = ?");
      parameters.push(query.favorite ? 1 : 0);
    }
    return { conditions, parameters };
  }

  getLibraryCounts(now = Date.now()): LibraryCounts {
    const current = new Date(now);
    const start = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime();
    const end = new Date(current.getFullYear(), current.getMonth(), current.getDate() + 1).getTime();
    // Never reuse or retain transaction-local counts: a rollback can reuse
    // that numerical revision for a different later commit.
    const revision = this.db.inTransaction ? undefined : this.getLibraryRevision();
    const cached = this.countsSnapshot;
    if (revision !== undefined && cached?.revision === revision && cached.start === start && cached.end === end
      && cached.previousVisitAt === this.previousVisitAt) return { ...cached.counts };
    const today = entryDateFilter(start, end, "today");
    const row = this.db.prepare(`SELECT
      SUM(CASE WHEN ingestion_kind = 'current' THEN 1 ELSE 0 END) AS collected,
      SUM(CASE WHEN ingestion_kind = 'history' THEN 1 ELSE 0 END) AS history,
      SUM(CASE WHEN ingestion_kind = 'current' AND created_at > ? THEN 1 ELSE 0 END) AS new_arrivals,
      SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread,
      SUM(CASE WHEN is_favorite = 1 THEN 1 ELSE 0 END) AS favorite,
      SUM(CASE WHEN ${today.sql} THEN 1 ELSE 0 END) AS today
      FROM entries WHERE ${VISIBLE_ENTRY}`).get(this.previousVisitAt, ...today.parameters) as { collected: number; history: number; new_arrivals: number; unread: number | null; favorite: number | null; today: number | null };
    const counts = { collected: row.collected ?? 0, history: row.history ?? 0, newArrivals: row.new_arrivals ?? 0, unread: row.unread ?? 0, favorite: row.favorite ?? 0, today: row.today ?? 0 };
    if (revision !== undefined) this.countsSnapshot = { revision, start, end, previousVisitAt: this.previousVisitAt, counts };
    return { ...counts };
  }

  getEntry(entryId: string): Entry | undefined {
    const row = this.db
      .prepare(`SELECT id, source_id, canonical_url, original_url, title, author, published_at, summary,
        image_url, content_hash, is_read, is_favorite, created_at, observed_at, provider_id, provider_label, external_id, canonical_identity, ingestion_kind FROM entries WHERE id = ? AND ${VISIBLE_ENTRY}`)
      .get(entryId) as EntryRow | undefined;
    return row ? this.withOrigins([entryFromRow(row)])[0] : undefined;
  }

  /** A deferred action must still target the entry selected before maintenance. */
  requireCurrentEntry(entry: Pick<Entry, "id" | "sourceId" | "createdAt" | "url">): Entry {
    const current = this.getEntry(entry.id);
    if (!current || current.url !== entry.url || current.sourceId !== entry.sourceId || current.createdAt !== entry.createdAt) {
      throw new Error("这篇内容已不存在。请刷新列表后重试。");
    }
    return current;
  }

  /** Indexed exact identity lookup; missing dates remain eligible for enrichment. */
  getPublishedAtByCanonicalUrl(canonicalUrl: string): number | undefined {
    const find = this.db.prepare<[string], Pick<EntryRow, "canonical_url" | "original_url" | "published_at">>(
      "SELECT canonical_url, original_url, published_at FROM entries WHERE canonical_url = ?");
    const { row } = resolveArticleUrl(canonicalUrl, key => find.get(key));
    return row?.published_at ?? undefined;
  }

  private withOrigins(entries: Entry[]): Entry[] {
    if (!entries.length) return entries;
    // Historical imports can contain thousands of cards. Fetch their origin
    // graph in bounded batches instead of issuing one query per entry (and a
    // second query for every origin). The batch size stays below SQLite's
    // conservative bind-variable limit while retaining the existing API.
    const originsByEntry = new Map<string, OriginRow[]>();
    const facetsByOrigin = new Map<string, Facet[]>();
    for (const entryIds of chunked(entries.map((entry) => entry.id), 400)) {
      const placeholders = entryIds.map(() => "?").join(", ");
      const origins = this.db.prepare(`SELECT entry_id, source_id, provider_id, provider_label, external_id, original_url, observed_at
        FROM entry_origins WHERE entry_id IN (${placeholders}) ORDER BY entry_id ASC, observed_at ASC`)
        .all(...entryIds) as OriginRow[];
      for (const origin of origins) {
        const entryOrigins = originsByEntry.get(origin.entry_id) ?? [];
        entryOrigins.push(origin);
        originsByEntry.set(origin.entry_id, entryOrigins);
      }
      const facetRows = this.db.prepare(`SELECT entry_origin_facets.entry_id, entry_origin_facets.source_id,
          entry_origin_facets.provider_id, entry_origin_facets.external_id, facets.id, facets.scheme, facets.facet_key, facets.label
        FROM entry_origin_facets
        INNER JOIN facets ON facets.id = entry_origin_facets.facet_id
        WHERE entry_origin_facets.entry_id IN (${placeholders})
        ORDER BY entry_origin_facets.entry_id ASC, entry_origin_facets.source_id ASC, entry_origin_facets.provider_id ASC,
          entry_origin_facets.external_id ASC, facets.label COLLATE NOCASE ASC, facets.scheme ASC, facets.facet_key ASC`)
        .all(...entryIds) as OriginFacetRow[];
      for (const row of facetRows) {
        const key = originIdentity(row);
        const facets = facetsByOrigin.get(key) ?? [];
        facets.push(facetFromRow(row));
        facetsByOrigin.set(key, facets);
      }
    }
    return entries.map((entry) => {
      const facetMap = new Map<string, Facet>();
      const origins = (originsByEntry.get(entry.id) ?? []).map((origin): ContentOrigin => {
        const facets = facetsByOrigin.get(originIdentity(origin)) ?? [];
        for (const facet of facets) facetMap.set(facetIdentity(facet), facet);
        return {
          sourceId: origin.source_id,
          providerId: origin.provider_id,
          providerLabel: origin.provider_label ?? undefined,
          externalId: origin.external_id || undefined,
          originalUrl: origin.original_url,
          observedAt: origin.observed_at,
          facets
        };
      });
      return { ...entry, facets: [...facetMap.values()], origins };
    });
  }

  setSubscribed(sourceId: string, subscribed: boolean): Source {
    const source = this.getSource(sourceId);
    if (!source) throw new Error("来源不存在。");
    // Subscription membership is independent of polling preferences and retry
    // state. Reaffirming membership must not resume or reschedule the source.
    if ((source.subscribed !== false) === subscribed) return source;
    const status = subscribed && source.status === "paused" ? source.failureCount ? "error" : "active" : source.status;
    return this.writeTransaction(() => {
      this.db.prepare("UPDATE subscriptions SET subscribed = ?, updated_at = ? WHERE source_id = ?").run(Number(subscribed), Date.now(), sourceId);
      this.db.prepare("UPDATE sources SET polling_enabled = ?, status = ?, next_check_at = ?, updated_at = ? WHERE id = ?")
        .run(Number(subscribed && source.kind !== "manual"), status, subscribed && source.kind !== "manual" && status !== "needs_review" ? Date.now() : null, Date.now(), sourceId);
      return this.getSource(sourceId)!;
    });
  }

  deleteSource(sourceId: string): void {
    const source = this.getSource(sourceId);
    if (!source) throw new Error("来源不存在。");
    this.db.transaction(() => {
      const identities = this.db.prepare("SELECT COALESCE(canonical_identity, canonical_url) AS identity FROM entries WHERE source_id = ?").all(sourceId) as Array<{ identity: string }>;
      this.removeSourceOrigins(sourceId);
      this.db.prepare("DELETE FROM sources WHERE id = ?").run(sourceId);
      const removeDismissal = this.db.prepare("DELETE FROM dismissed_contents WHERE canonical_identity = ? AND NOT EXISTS (SELECT 1 FROM entries WHERE COALESCE(canonical_identity, canonical_url) = ?)");
      for (const { identity } of identities) removeDismissal.run(identity, identity);
      if (source.kind === "zhihu") this.db.prepare("DELETE FROM followees").run();
    })();
  }

  /**
   * Entries are user-level content, not source rows. Before a source is
   * removed, retain an item that is also attributed to a different source and
   * only delete content that no longer has any origin.
   */
  private removeSourceOrigins(sourceId: string, preserveSaved = false): void {
    const affected = this.db.prepare("SELECT id, source_id FROM entries WHERE source_id = ? OR id IN (SELECT entry_id FROM entry_origins WHERE source_id = ?)")
      .all(sourceId, sourceId) as Array<{ id: string; source_id: string }>;
    removeEntriesForSourceOrigins(this.db, sourceId, affected, preserveSaved);
  }

  deleteRecruitmentEntries(sourceId: string): number {
    return deleteRecruitmentEntries(this.db, sourceId);
  }

  deleteSupersededSourcePage(source: Source): number {
    return deleteSupersededSourcePage(this.db, source);
  }

  /** @deprecated ContentMaintenance owns legacy repair scheduling. */
  deleteTaxonomyEntries(sourceId: string): number {
    return deleteTaxonomyEntries(this.db, sourceId);
  }

  /** @deprecated ContentMaintenance owns legacy repair scheduling. */
  deleteUnsupportedZhihuFollowEntries(sourceId: string): number {
    return deleteUnsupportedZhihuFollowEntries(this.db, sourceId);
  }

  /** @deprecated ContentMaintenance owns legacy repair scheduling. */
  deletePromotedZhihuFollowEntries(sourceId: string): number {
    return deletePromotedZhihuFollowEntries(this.db, sourceId);
  }

  /** @deprecated ContentMaintenance owns legacy repair scheduling. */
  repairScourRedirectEntries(sourceId: string): number {
    return repairScourRedirectEntries(this.db, sourceId);
  }

  /** @deprecated ContentMaintenance owns legacy repair scheduling. */
  repairGenericHomepageEntryUrls(source: Source): number {
    return repairGenericHomepageEntryUrls(this.db, source);
  }

  /**
   * Remove a card from the reader and remember its stable content identity.
   * Active feeds often keep old items in their response, so a tombstone is
   * necessary to make a user deletion survive the next scheduled sync.
   */
  dismissEntry(entryId: string): void {
    const entry = this.db.prepare("SELECT canonical_identity, canonical_url FROM entries WHERE id = ?")
      .get(entryId) as { canonical_identity: string | null; canonical_url: string } | undefined;
    if (!entry) throw new Error("这篇内容已不存在。请刷新列表后重试。");
    const identity = entry.canonical_identity || entry.canonical_url;
    this.db.transaction(() => {
      this.db.prepare("INSERT OR REPLACE INTO dismissed_contents (canonical_identity, dismissed_at) VALUES (?, ?)")
        .run(identity, Date.now());
    })();
  }

  restoreEntry(entryId: string): void {
    if (!this.db.prepare("SELECT 1 FROM entries WHERE id = ?").get(entryId)) throw new Error("这篇内容已合并或不存在，请从最近删除列表中重新选择。");
    this.db.prepare("DELETE FROM dismissed_contents WHERE canonical_identity IN (SELECT COALESCE(canonical_identity, canonical_url) FROM entries WHERE id = ?)").run(entryId);
  }

  /**
   * Removes only legacy cards that are demonstrably feed-navigation links:
   * they have no publication time, body, summary or image and either point
   * back to the subscription endpoint or carry a social-network label. This
   * is deliberately narrower than pruning absent feed entries, since feeds
   * routinely paginate historical articles.
   */
  deleteNonContentFeedNavigationEntries(source: Pick<Source, "id" | "url">, removeDeclaredFeedHomepage = false): number {
    const candidates = this.db.prepare(`SELECT id, source_id, original_url, title, published_at, summary, image_url
      FROM entries WHERE source_id = ? AND published_at IS NULL`).all(source.id) as Array<{
      id: string;
      source_id: string;
      original_url: string;
      title: string;
      published_at: number | null;
      summary: string | null;
      image_url: string | null;
    }>;
    let sourceUrl: URL | undefined;
    try {
      sourceUrl = new URL(source.url);
    } catch {
      return 0;
    }
    const doomed = candidates.filter((entry) => {
      try {
        const url = new URL(entry.original_url);
        if (articleRoute(url) !== articleRoute(sourceUrl)) return false;
        const emptyMetadata = !entry.summary?.trim() && !entry.image_url?.trim();
        if (url.origin === sourceUrl.origin && url.pathname === sourceUrl.pathname && url.search === sourceUrl.search) {
          return removeDeclaredFeedHomepage || emptyMetadata;
        }
        if (!emptyMetadata) return false;
        if (!/^(?:www\.)?(?:github|x|twitter|facebook|linkedin|instagram|youtube)\.com$/i.test(url.hostname)) return false;
        return /^(?:github|x(?:\s*\(@[^)]+\))?|twitter|facebook|linkedin|instagram|youtube)$/i.test(entry.title);
      } catch {
        return false;
      }
    });
    return removeEntriesForSourceOrigins(this.db, source.id, doomed);
  }

  saveEntries(entries: Entry[], options?: { initialCollection?: boolean; collectionKind?: "initial" | "recovery" | "live"; identityNamespaces?: readonly ContentIdentityNamespace[]; onSaved?: (entry: Entry, storedId: string) => boolean | void }): number {
    return this.saveEntriesWithReport(entries, options).inserted;
  }

  saveEntriesWithReport(
    entries: Entry[],
    options?: { initialCollection?: boolean; collectionKind?: "initial" | "recovery" | "live"; identityNamespaces?: readonly ContentIdentityNamespace[]; onSaved?: (entry: Entry, storedId: string) => boolean | void }
  ): { inserted: number; identityConflicts: number } {
    const insert = this.db.prepare(`INSERT INTO entries (
      id, source_id, canonical_url, original_url, title, author, published_at, summary, image_url,
      content_hash, is_read, is_favorite, created_at, observed_at, provider_id, provider_label, external_id, canonical_identity, ingestion_kind, initial_collection, recovery_collection
    ) VALUES (@id, @sourceId, @canonicalUrl, @url, @title, @author, @publishedAt, @summary, @imageUrl,
      @contentHash, 0, 0, @createdAt, @observedAt, @providerId, @providerLabel, @externalId, @canonicalIdentity, @ingestionKind, @initialCollection, @recoveryCollection)
    ON CONFLICT(canonical_url) DO UPDATE SET
      title = CASE WHEN @updatePrimary = 1 THEN excluded.title ELSE entries.title END,
      author = CASE WHEN @updatePrimary = 1 THEN COALESCE(excluded.author, entries.author) ELSE entries.author END,
      published_at = CASE WHEN @updatePrimary = 1 THEN COALESCE(excluded.published_at, entries.published_at) ELSE entries.published_at END,
      summary = CASE WHEN @updatePrimary = 1 THEN COALESCE(excluded.summary, entries.summary) ELSE entries.summary END,
      image_url = CASE WHEN @updatePrimary = 1 THEN COALESCE(excluded.image_url, entries.image_url) ELSE entries.image_url END,
      content_hash = CASE WHEN @updatePrimary = 1 THEN excluded.content_hash ELSE entries.content_hash END,
      provider_id = CASE WHEN @updatePrimary = 1 THEN COALESCE(excluded.provider_id, entries.provider_id) ELSE entries.provider_id END,
      provider_label = CASE WHEN @updatePrimary = 1 THEN COALESCE(excluded.provider_label, entries.provider_label) ELSE entries.provider_label END,
      external_id = CASE WHEN @updatePrimary = 1 THEN COALESCE(excluded.external_id, entries.external_id) ELSE entries.external_id END,
      canonical_identity = CASE WHEN @promoteIdentity = 1 THEN excluded.canonical_identity ELSE entries.canonical_identity END`);
    type ExistingEntry = Pick<EntryRow, "id" | "source_id" | "canonical_url" | "original_url" | "canonical_identity" | "image_url">;
    const fields = "id, source_id, canonical_url, original_url, canonical_identity, image_url";
    const exists = this.db.prepare<[string], ExistingEntry>(`SELECT ${fields} FROM entries WHERE canonical_url = ?`);
    const matchingStableIdentity = this.db.prepare<[string], ExistingEntry>(`SELECT ${fields} FROM entries WHERE canonical_identity = ? LIMIT 2`);
    const isDismissed = this.db.prepare("SELECT 1 FROM dismissed_contents WHERE canonical_identity = ?");
    const upsertOrigin = this.db.prepare(`INSERT INTO entry_origins (entry_id, source_id, provider_id, provider_label, external_id, original_url, observed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(entry_id, source_id, provider_id, external_id) DO UPDATE SET
        provider_label = COALESCE(excluded.provider_label, entry_origins.provider_label), original_url = excluded.original_url, observed_at = excluded.observed_at`);
    const writeFacet = prepareFacetWriter(this.db);
    const clearOriginFacets = this.db.prepare(`DELETE FROM entry_origin_facets
      WHERE entry_id = ? AND source_id = ? AND provider_id = ? AND external_id = ?`);
    const upsertOriginFacet = this.db.prepare(`INSERT OR IGNORE INTO entry_origin_facets
      (entry_id, source_id, provider_id, external_id, facet_id) VALUES (?, ?, ?, ?, ?)`);
    let inserted = 0;
    let identityConflicts = 0;
    const transaction = this.db.transaction((records: Entry[]) => {
      for (const entry of records) {
        const proposedIdentity = entry.canonicalIdentity ?? entry.canonicalUrl;
        const authorized = isAuthorizedContentIdentity(proposedIdentity, options?.identityNamespaces);
        // A connector with a declaration may emit an unrecognised key, but
        // that key has no authority over other cards or their tombstones.
        const { key, row: byUrl } = resolveArticleUrl(entry.canonicalUrl, url => exists.get(url));
        const identity = options?.identityNamespaces !== undefined && !authorized && !isUrlDerivedContentIdentity(proposedIdentity)
          ? key
          : translateUrlIdentity(proposedIdentity, entry.canonicalUrl, key);
        // Check even when the URL exists: a different row may already own the
        // declared identity. Never rekey one old row into a second old row.
        const identityMatches = authorized
          ? matchingStableIdentity.all(identity)
          : [];
        if (identityMatches.length > 1 || (byUrl && identityMatches.length === 1 && identityMatches[0].id !== byUrl.id)) {
          identityConflicts += 1;
          continue;
        }
        const existing = byUrl ?? (identityMatches.length === 1 ? identityMatches[0] : undefined);
        const previousIdentity = existing?.canonical_identity ?? existing?.canonical_url ?? key;
        const sameIdentity = !existing || previousIdentity === identity;
        const incomingUrlIdentity = Boolean(byUrl && isIdentityForCanonicalUrl(identity, byUrl.canonical_url));
        const previousUrlIdentity = Boolean(byUrl && isIdentityForCanonicalUrl(previousIdentity, byUrl.canonical_url));
        const sameUrlIdentity = incomingUrlIdentity && previousUrlIdentity;
        const urlAliasOfStableIdentity = incomingUrlIdentity && isRegisteredContentIdentity(previousIdentity);
        const promoteUrlIdentity = previousUrlIdentity && authorized && identityMatches.length === 0;
        if (!sameIdentity && !sameUrlIdentity && !urlAliasOfStableIdentity && !promoteUrlIdentity) {
          identityConflicts += 1;
          continue;
        }
        // A canonical match normally has the same identity. Its first lookup
        // already checked the tombstone; only a distinct stored identity needs
        // a second check to prevent a provider rekey from reviving deletion.
        if (isDismissed.get(identity) || (existing && previousIdentity !== identity && isDismissed.get(previousIdentity))) continue;
        const isNew = !existing;
        const providerId = entry.providerId ?? this.getSource(entry.sourceId)?.connectorId ?? "generic";
        const externalId = entry.externalId ?? "";
        const observedAt = entry.observedAt ?? entry.createdAt;
        insert.run({
          ...entry,
          canonicalUrl: existing?.canonical_url ?? key,
          updatePrimary: Number(!existing || existing.source_id === entry.sourceId),
          promoteIdentity: Number(promoteUrlIdentity),
          author: entry.author ?? null,
          publishedAt: entry.publishedAt ?? null,
          summary: entry.summary ?? null,
          imageUrl: entry.imageUrl ?? null,
          observedAt,
          providerId,
          providerLabel: entry.providerLabel ?? null,
          externalId: entry.externalId ?? null,
          ingestionKind: entry.ingestionKind ?? "current",
          initialCollection: Number(options?.collectionKind === "initial" || options?.initialCollection === true),
          recoveryCollection: Number(options?.collectionKind === "recovery"),
          canonicalIdentity: !existing || promoteUrlIdentity ? identity : previousIdentity
        });
        // The upsert retains an existing ID or inserts the supplied ID. Both
        // are known in this transaction; no second canonical lookup is needed.
        const storedId = existing?.id ?? entry.id;
        const documentSaved=options?.onSaved?.(entry, storedId);
        upsertOrigin.run(
          storedId,
          entry.sourceId,
          providerId,
          entry.providerLabel ?? null,
          externalId,
          entry.url,
          observedAt
        );
        // Undefined means the connector has no facet capability, not that an
        // existing source-origin taxonomy should be erased. An explicit empty
        // array is authoritative and clears stale facets for that origin.
        if (entry.facets !== undefined) {
          clearOriginFacets.run(storedId, entry.sourceId, providerId, externalId);
          for (const facet of normaliseFacets(entry.facets)) {
            upsertOriginFacet.run(storedId, entry.sourceId, providerId, externalId, writeFacet(facet, Date.now()));
          }
        }
        if (!documentSaved && (!existing || existing.source_id === entry.sourceId && entry.imageUrl !== undefined && entry.imageUrl !== existing.image_url)) this.articles.reconcileMedia(storedId);
        if (isNew) inserted += 1;
      }
    });
    transaction(entries);
    return { inserted, identityConflicts };
  }

  // Read the revision on the writer while it still owns the transaction.
  // A later read on the main connection could include an unrelated sync.
  private markEntry(entryId: string, column: "is_read" | "is_favorite", value: boolean,
    expected?: Pick<Entry, "sourceId" | "createdAt" | "url">): number | undefined {
    return this.db.transaction(() => {
      if (expected) this.requireCurrentEntry({ ...expected, id: entryId });
      const before = this.getLibraryRevision();
      const result = this.db.prepare(`UPDATE entries SET ${column} = ? WHERE id = ?`).run(Number(value), entryId);
      const revision = this.getLibraryRevision();
      return result.changes === 1 && revision === before + 1 ? revision : undefined;
    }).immediate();
  }

  markRead(entryId: string, read: boolean, expected?: Pick<Entry, "sourceId" | "createdAt" | "url">): number | undefined {
    return this.markEntry(entryId, "is_read", read, expected);
  }

  markFavorite(entryId: string, favorite: boolean, expected?: Pick<Entry, "sourceId" | "createdAt" | "url">): number | undefined {
    return this.markEntry(entryId, "is_favorite", favorite, expected);
  }

  getCollectionKind(sourceId: string): "initial" | "recovery" | "live" {
    const state = this.db.prepare("SELECT baseline_ready, recovery_pending FROM source_collection_state WHERE source_id = ?")
      .get(sourceId) as { baseline_ready: number; recovery_pending: number } | undefined;
    return !state?.baseline_ready ? "initial" : state.recovery_pending ? "recovery" : "live";
  }

  markSuccess(source: Source, update: Pick<SyncResult, "etag" | "lastModified" | "validatorUrl"> & { empty?: boolean; requiresReview?: boolean; collectionComplete?: boolean }): Source {
    return this.writeTransaction(() => {
      const now = Date.now();
      const emptyCount = update.empty ? source.consecutiveEmpty + 1 : 0;
      const requiresReview = update.requiresReview || (source.kind === "generic" && emptyCount >= 3);
      const status: SourceStatus = requiresReview ? "needs_review" : "active";
      const nextCheckAt = status === "active" && source.pollingEnabled ? now + refreshDelay(source.refreshIntervalMinutes) : null;
      this.db
        .prepare(`UPDATE sources SET status = ?, etag = CASE WHEN ? THEN ? ELSE etag END,
          last_modified = CASE WHEN ? THEN ? ELSE last_modified END,
          validator_url = CASE WHEN ? THEN ? ELSE validator_url END,
          last_checked_at = ?, last_successful_at = ?, next_check_at = ?, consecutive_empty = ?, failure_count = 0, last_error = NULL,
          updated_at = ? WHERE id = ?`)
        .run(status, Number(update.etag !== undefined), update.etag ?? null,
          Number(update.lastModified !== undefined), update.lastModified ?? null,
          Number(update.validatorUrl !== undefined), update.validatorUrl ?? null, now, now, nextCheckAt, emptyCount, now, source.id);
      if (update.collectionComplete) this.db.prepare(`INSERT INTO source_collection_state(source_id, baseline_ready, recovery_pending)
        VALUES (?, 1, 0) ON CONFLICT(source_id) DO UPDATE SET baseline_ready = 1, recovery_pending = 0`).run(source.id);
      return this.getSource(source.id)!;
    });
  }

  updateMetadataRevision(sourceId: string, metadataRevision: number): Source {
    this.db.prepare("UPDATE sources SET metadata_revision = ?, updated_at = ? WHERE id = ?")
      .run(metadataRevision, Date.now(), sourceId);
    return this.getSource(sourceId)!;
  }

  /** Stores only a public Feed-declared icon URL; image bytes remain in memory. */
  updateSourceIcon(sourceId: string, rawIconUrl: string | undefined): Source {
    if (!rawIconUrl) return this.getSource(sourceId)!;
    let iconUrl: string;
    try {
      iconUrl = assertPublicUrl(rawIconUrl).toString();
    } catch {
      return this.getSource(sourceId)!;
    }
    const source = this.getSource(sourceId);
    if (!source) throw new Error("来源不存在。");
    if (source.iconUrl === iconUrl) return source;
    this.db.prepare("UPDATE sources SET icon_url = ?, updated_at = ? WHERE id = ?").run(iconUrl, Date.now(), sourceId);
    return this.getSource(sourceId)!;
  }

  markFailure(source: Source, message: string, retryAfterMs?: number): Source {
    const now = Date.now();
    const failures = source.failureCount + 1;
    return this.writeTransaction(() => {
      this.db
        .prepare(`UPDATE sources SET status = ?, failure_count = ?, last_error = ?, last_checked_at = ?,
          next_check_at = ?, updated_at = ? WHERE id = ?`)
        // Network/parser failures remain retryable indefinitely. `paused` is
        // reserved for an explicit user or compliance stop through pauseSource.
        .run("error", failures, message.slice(0, 300), now, now + (retryAfterMs ?? retryDelay(failures)), now, source.id);
      this.db.prepare(`INSERT INTO source_collection_state(source_id, baseline_ready, recovery_pending)
        VALUES (?, 0, 0) ON CONFLICT(source_id) DO UPDATE SET recovery_pending = baseline_ready`).run(source.id);
      this.recordSyncEvent(source.id, "failure", 0, 0, message);
      return this.getSource(source.id)!;
    });
  }

  /** Only automatic, still-subscribed network failures may wake early on reconnection. */
  expediteNetworkFailures(messages: readonly string[], now = Date.now()): number {
    if (!messages.length) return 0;
    return this.writeTransaction(() => {
      const placeholders = messages.map(() => "?").join(", ");
      const result = this.db.prepare(`UPDATE sources SET next_check_at = ?, updated_at = ?
        WHERE status = 'error' AND polling_enabled = 1 AND last_error IN (${placeholders})
          AND EXISTS (SELECT 1 FROM subscriptions WHERE source_id = sources.id AND subscribed = 1)`)
        .run(now, now, ...messages);
      return result.changes;
    });
  }

  /** Older builds stored the same robots message for 429 and 5xx. Give each
   * legacy failure one bounded recheck, without moving an earlier deadline or
   * repeatedly resetting it on application restart. New 429s use a distinct
   * message and retain their longer cooldown. */
  rescheduleLegacyRobotsFailure(message: string, now = Date.now()): number {
    const deadline = now + 5 * 60_000;
    return this.writeTransaction(() => {
      const result = this.db.prepare(`UPDATE sources SET next_check_at = ?, updated_at = ?
        WHERE status = 'error' AND polling_enabled = 1 AND last_error = ?
          AND next_check_at > ?
          AND EXISTS (SELECT 1 FROM subscriptions WHERE source_id = sources.id AND subscribed = 1)`)
        .run(deadline, now, message, deadline);
      return result.changes;
    });
  }

  updateCalibratedRule(sourceId:string,rule:Source["extractionRule"]):void{
    this.writeTransaction(()=>{
      const source=this.getSource(sourceId);if(!source)throw new Error("来源不存在。");
      if(!sourceCapabilities(source).canCalibrate)throw new Error(source.kind!=="generic"?"只有普通网页来源需要校准。":"来源已取消订阅，请重新订阅后再校准。");
      this.updateRule(sourceId,rule);
    });
  }

  updateRule(sourceId: string, rule: Source["extractionRule"]): void {
    this.db.transaction(() => {
      this.db
        .prepare(`UPDATE sources SET extraction_rule = ?, status = 'active', consecutive_empty = 0,
          etag = NULL, last_modified = NULL, validator_url = NULL, next_check_at = ?, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify(rule), Date.now(), Date.now(), sourceId);
      // A rule correction replaces uncertain extraction output with a verified
      // replay, while keeping favorites, recoverable deletions and shared origins.
      // Invalidate HTTP validators in this transaction: a 304 cannot rebuild
      // the removed cards, even when the user confirms the same rule again.
      this.removeSourceOrigins(sourceId, true);
    })();
  }

  /** Refresh an automatically repaired rule without discarding read state. */
  replaceAutomaticRule(sourceId: string, rule: Source["extractionRule"]): Source {
    const now = Date.now();
    this.db
      .prepare("UPDATE sources SET extraction_rule = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(rule), now, sourceId);
    return this.getSource(sourceId)!;
  }

  upsertFollowees(followees: Followee[]): void {
    const query = this.db.prepare(`INSERT INTO followees (url_token, fullname, url, avatar_url, headline, follower_count, updated_at)
      VALUES (@urlToken, @fullname, @url, @avatarUrl, @headline, @followerCount, @updatedAt)
      ON CONFLICT(url_token) DO UPDATE SET fullname = excluded.fullname, url = excluded.url,
        avatar_url = excluded.avatar_url, headline = excluded.headline, follower_count = excluded.follower_count,
        updated_at = excluded.updated_at`);
    this.db.transaction((items: Followee[]) => items.forEach((item) => query.run({
      ...item,
      avatarUrl: item.avatarUrl ?? null,
      headline: item.headline ?? null,
      followerCount: item.followerCount ?? null
    })))(followees);
  }

  /** Only the verified worker calls this, after draining its final request.
   * data_version is comparable only on this connection. External commits or
   * readers pinning the WAL disqualify the next fast start. */
  checkpointForShutdown(): boolean {
    const unchanged = () => this.db.pragma("data_version", { simple: true }) === this.openingDataVersion;
    if (this.openingDataVersion === undefined || !unchanged()) return false;
    this.db.pragma("busy_timeout = 0");
    const [result] = this.db.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number; log: number }>;
    return result.busy === 0 && result.log === 0 && unchanged();
  }

  close(): void {
    this.db.close();
  }
}

/**
 * Search remains deliberately small and local: each whitespace-separated
 * term must occur in one retained card field. SQLite parameters carry the
 * terms, while this helper only escapes LIKE's three pattern characters.
 */
function entrySearchTerms(search?: string): string[] {
  return search?.trim().split(/\s+/u).filter(Boolean) ?? [];
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/gu, "\\$&");
}

export function randomRefreshDelay(): number {
  return (30 + Math.floor(Math.random() * 31)) * 60_000;
}

/** Keep a small jitter around user-selected cadence to avoid predictable bursts per domain. */
export function refreshDelay(intervalMinutes?: number): number {
  if (!intervalMinutes) return randomRefreshDelay();
  const jitter = Math.round(intervalMinutes * 0.1 * (Math.random() * 2 - 1));
  return Math.max(5, intervalMinutes + jitter) * 60_000;
}

export function retryDelay(failures: number): number {
  return Math.min(6 * 60 * 60_000, 5 * 60_000 * 2 ** Math.max(0, failures - 1));
}

/** Spread recovered legacy sources over a short window without using Math.random in persistence. */
function legacyResumeJitter(sourceId: string): number {
  let hash = 0;
  for (let index = 0; index < sourceId.length; index += 1) hash = (hash * 31 + sourceId.charCodeAt(index)) >>> 0;
  return hash % (15 * 60_000);
}

/** Lists, pages and Today counts share collection/provenance semantics. */
function entryDateFilter(start: number | undefined, end: number | undefined, mode: "timeline" | "published" | "today" = "timeline"): { sql: string; parameters: number[] } {
  const parameters: number[] = [];
  const range = (column: string) => {
    const parts: string[] = [];
    if (start !== undefined) { parts.push(`${column} >= ?`); parameters.push(start); }
    if (end !== undefined) { parts.push(`${column} < ?`); parameters.push(end); }
    return parts.length ? `(${parts.join(" AND ")})` : "";
  };
  if (mode === "today") {
    const collected = range("entries.created_at");
    if (!collected) return { sql: "", parameters };
    const published = range("entries.published_at");
    return { sql: `(${collected} AND ((entries.initial_collection = 0 AND entries.recovery_collection = 0) OR ${published}))`, parameters };
  }
  return { sql: range(mode === "published" ? "entries.published_at" : "COALESCE(entries.published_at, entries.observed_at, entries.created_at)"), parameters };
}
