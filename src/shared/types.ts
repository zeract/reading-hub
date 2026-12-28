/**
 * `SourceKind` remains the small, user-facing compatibility layer used by the
 * existing UI. New integrations are selected through `connectorId`, rather
 * than adding more special cases to the scheduler.
 */
export type SourceKind = "rss" | "generic" | "manual" | "zhihu" | "zhihu_follow" | "academic";
export type SourceStatus = "active" | "needs_review" | "paused" | "error";
/**
 * Connector IDs are host-owned opaque keys. `SourceKind` remains the compact
 * UI compatibility category; a future built-in connector need not force a
 * scheduler or database switch on every source kind.
 */
export type ConnectorId = string;
export type AccountStatus = "active" | "expired" | "revoked" | "error";

export interface ExtractionRule {
  version: 1;
  /** Host-owned provenance: confirmed selectors must not be auto-replaced. */
  selection?: "automatic" | "manual";
  /** Internal revision used to perform one safe automatic rule audit. */
  autoRepairRevision?: number;
  /** Internal revision used to re-read published dates after parser upgrades. */
  publicationDateRevision?: number;
  /** Internal revision used to discover a declared Feed on older web sources. */
  feedDiscoveryRevision?: number;
  /** A public Feed declared by the source page and verified by the host. */
  feedUrl?: string;
  itemRootSelector?: string;
  titleSelector?: string;
  timeSelector?: string;
  authorSelector?: string;
  imageSelector?: string;
  summarySelector?: string;
  rendererRequired?: boolean;
}

export interface Source {
  id: string;
  url: string;
  title: string;
  /** Public icon declared by the feed, retained as source metadata only. */
  iconUrl?: string;
  /** A reader-owned local folder label. It never changes a connector or remote subscription. */
  category?: string;
  kind: SourceKind;
  /** Built-in connector ID. It is explicit so future connectors are not tied to SourceKind branches. */
  connectorId?: ConnectorId;
  accountId?: string;
  config?: Record<string, unknown>;
  /** Internal connector metadata schema revision; never user-configurable. */
  metadataRevision?: number;
  status: SourceStatus;
  extractionRule?: ExtractionRule;
  /** False keeps provenance and saved cards after unsubscribe. */
  subscribed?: boolean;
  pollingEnabled: boolean;
  /** Requested cadence in minutes. Undefined retains the conservative 30–60 minute default. */
  refreshIntervalMinutes?: number;
  etag?: string;
  lastModified?: string;
  /** Final HTTP response address to which the stored validators belong. */
  validatorUrl?: string;
  lastCheckedAt?: number;
  lastSuccessfulAt?: number;
  nextCheckAt?: number;
  consecutiveEmpty: number;
  failureCount: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * A provider-defined, stable label attached to a piece of content.
 *
 * `scheme` namespaces a provider's taxonomy so that unrelated labels such as
 * two different sites' “AI” categories are never accidentally merged. `key`
 * is the provider's stable category/tag id (often a slug) and `label` is the
 * user-facing text. The host records the source/origin relationship
 * separately; connectors therefore never need to know database IDs.
 */
export interface Facet {
  scheme: string;
  key: string;
  label: string;
}

/** Stable facet identity without presentation text, suitable for filtering. */
export type FacetReference = Pick<Facet, "scheme" | "key">;

/** A locally-queryable facet count for one source's content origins. */
export interface SourceFacet extends Facet {
  sourceId: string;
  entryCount: number;
}

export type SubscriptionHistoryMode = "none" | "selected" | "all";

/**
 * User-owned collection policy for one connector target.
 *
 * Empty `facetSelections` accepts all current items. Once categories are
 * selected, newly received content must match at least one selected facet;
 * history still defaults to `none`, so discovering a publisher archive can
 * never silently import its entire back catalogue.
 */
export interface SubscriptionScope {
  facetSelections: Facet[];
  history: {
    mode: SubscriptionHistoryMode;
    /** Optional bounded cap when a connector supports historical discovery. */
    limit?: number;
  };
}

/** Returned to source settings without exposing connector credentials. */
export interface SourceCollectionSettings {
  scope: SubscriptionScope;
  facets: SourceFacet[];
  /** Adapter capability metadata; absent only on persistence-only callers. */
  facetDiscoveryAvailable?: boolean;
  historyAvailable?: boolean;
}

/** Connector-provided, metadata-only taxonomy catalogue. */
export interface FacetCatalog {
  facets: Facet[];
  totalEntries?: number;
}

export interface RawEntry {
  ingestionKind?: "current" | "history";
  url: string;
  title: string;
  author?: string;
  publishedAt?: number;
  summary?: string;
  imageUrl?: string;
  /** Provider-stable object id, never shown to the reader. */
  externalId?: string;
  /** DOI, arXiv id, canonical URL, or provider id used for cross-provider grouping. */
  canonicalIdentity?: string;
  /** When a connector first observed an item; distinct from publication time. */
  observedAt?: number;
  providerId?: ConnectorId;
  /** Human-readable provenance such as OpenAlex or ORCID. */
  providerLabel?: string;
  externalUrl?: string;
  /**
   * Provider-declared categories/tags. They are persisted against this
   * source-origin, not as globally authoritative facts about the content.
   */
  facets?: Facet[];
}

export interface Entry extends RawEntry {
  id: string;
  sourceId: string;
  canonicalUrl: string;
  contentHash: string;
  read: boolean;
  favorite: boolean;
  createdAt: number;
  observedAt?: number;
  providerId?: ConnectorId;
  externalId?: string;
  canonicalIdentity?: string;
  providerLabel?: string;
  origins?: ContentOrigin[];
}

/**
 * Timeline query options. `endAt` is exclusive so a selected end date can
 * safely include the entire local calendar day without relying on 23:59:59.
 */
export interface EntryListQuery {
  dismissed?: boolean;
  publishedOnly?: boolean;
  /** First collected in range; initial subscription imports also require publication in range. */
  collectedToday?: boolean;
  todayAttention?: import("./today").TodayAttention;
  collection?: "current" | "history";
  sort?: "published" | "collected";
  sourceId?: string;
  /**
   * Local metadata search across all sources or one selected source. The host matches normalized terms
   * against retained card fields only; it never fetches or indexes article
   * bodies just to satisfy a search.
   */
  search?: string;
  /** Match an entry that has at least one matching source-origin facet. */
  facetSelections?: FacetReference[];
  /** Restrict the server-side timeline to the requested local reading state. */
  read?: boolean;
  /** Restrict the server-side timeline to saved entries. */
  favorite?: boolean;
  startAt?: number;
  endAt?: number;
  /** Omit the limit for an explicitly bounded time-range query. */
  limit?: number;
}

/**
 * Stable continuation point for the timeline's newest-first ordering.
 *
 * The cursor mirrors every order key (including the entry id tie-breaker), so
 * a page cannot skip or duplicate items when several posts share a timestamp.
 * `publishedAt` is intentionally absent for entries whose real publication
 * time is unknown; those entries sort after dated content by observation time.
 */
export interface EntryPageCursor {
  publishedAt?: number;
  observedAt: number;
  createdAt: number;
  id: string;
}

/** A bounded, keyset-paginated timeline request. */
export interface EntryPageQuery extends Omit<EntryListQuery, "limit"> {
  pageSize?: number;
  cursor?: EntryPageCursor;
  /** Page whole preview groups, or continue a single group's primary entries. */
  todayGroup?: "preview" | { sourceId: string };
}

export interface TodayGroup {
  sourceId: string;
  total: number;
  priority?: boolean;
  nextCursor?: EntryPageCursor;
}

/** One page of locally stored entry metadata. */
export interface EntryPage {
  entries: Entry[];
  todayGroups?: TodayGroup[];
  /** Exact projected count when the daily view excludes some sources. */
  todayTotal?: number;
  nextCursor?: EntryPageCursor;
}

/** Small local navigation counters; no article body or remote data is involved. */
export interface LibraryCounts {
  collected?: number;
  history?: number;
  newArrivals?: number;
  unread: number;
  favorite: number;
  today: number;
}

export interface ContentOrigin {
  sourceId: string;
  providerId: ConnectorId;
  providerLabel?: string;
  externalId?: string;
  originalUrl: string;
  observedAt: number;
  /** Facets declared by this exact provider origin. */
  facets?: Facet[];
}

/** A locally authorised provider account. Secret values are only keychain references. */
export interface Account {
  id: string;
  connectorId: ConnectorId;
  displayName: string;
  subjectId?: string;
  keychainAccount?: string;
  scopes: string[];
  status: AccountStatus;
  config?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

/** A connector target. Existing sources have a one-to-one compatibility subscription. */
export interface Subscription {
  subscribed?: boolean;
  id: string;
  sourceId: string;
  connectorId: ConnectorId;
  accountId?: string;
  targetId?: string;
  config: Record<string, unknown>;
  /** Always present; legacy subscriptions resolve to a feed-only default. */
  scope: SubscriptionScope;
  createdAt: number;
  updatedAt: number;
}

export interface SyncCheckpoint {
  subscriptionId: string;
  cursor?: string;
  sinceId?: string;
  data?: Record<string, unknown>;
  updatedAt: number;
}

/** Built-in authorities that may identify one content item across reading URLs. */
export const CONTENT_IDENTITY_NAMESPACES = ["doi", "arxiv", "openalex", "semantic", "orcid"] as const;
export type ContentIdentityNamespace = typeof CONTENT_IDENTITY_NAMESPACES[number];

export interface ConnectorManifest {
  id: ConnectorId;
  version: 1;
  displayName: string;
  builtIn: true;
  requiresAccount?: boolean;
  /** Host-enforced collection policy; a connector cannot bypass this at commit time. */
  entryPolicy?: "article-links" | "all";
  /** Only these known, connector-declared authorities may bridge different URLs. */
  identityNamespaces?: readonly ContentIdentityNamespace[];
}

export interface AuthorizationContext {
  redirectUri?: string;
}

export interface DiscoveryContext {
  account?: Account;
  signal?: AbortSignal;
}

export interface SubscriptionDraft {
  title: string;
  targetId?: string;
  config?: Record<string, unknown>;
}

export interface SyncContext {
  /** Host-owned lookup for this incoming article; no connector database access. */
  knownArticleMetadata?: (entry: RawEntry) => { publishedAt?: number; hasOriginal: boolean };
  signal?: AbortSignal;
  source: Source;
  subscription: Subscription;
  account?: Account;
  checkpoint?: SyncCheckpoint;
}

export interface CollectedArticleBody { url: string; baseUrl: string; html: string }

export interface SyncResult {
  /** Main-process transient input; committed only after host normalization and sanitization. */
  bodies?: CollectedArticleBody[];
  entries: RawEntry[];
  /** Optional current-user followee metadata; committed by the host with this result. */
  followees?: Followee[];
  checkpoint?: Omit<SyncCheckpoint, "subscriptionId" | "updatedAt">;
  /** A successful response without new entries must not be treated as a broken extractor. */
  emptyIsHealthy?: boolean;
  notModified?: boolean;
  /** Undefined keeps the current HTTP validator; null removes it. */
  etag?: string | null;
  lastModified?: string | null;
  /** Undefined preserves the binding; null removes it with the validators. */
  validatorUrl?: string | null;
  extractionRule?: ExtractionRule;
  /** Persisted by the host after a connector has replayed upgraded metadata. */
  metadataRevision?: number;
  /** Public source icon discovered from the synchronised Feed, if provided. */
  iconUrl?: string;
}

export type NormalizedEntry = Entry;

/**
 * A deliberately narrow built-in extension boundary. Sync receives snapshots;
 * the host commits content. OAuth adapters may additionally receive explicit
 * account and secret-store methods at composition time. This is not a sandbox
 * for loading third-party code.
 */
export interface ConnectorAdapter {
  manifest: ConnectorManifest;
  authorize?(context: AuthorizationContext): Promise<Account>;
  discover?(input: string, context: DiscoveryContext): Promise<SubscriptionDraft[]>;
  /** Optional metadata-only taxonomy discovery for the shared collection UI. */
  inspectFacets?(source: Source, context?: DiscoveryContext): Promise<FacetCatalog | undefined>;
  /** Whether this concrete source has an explicit, safely readable history catalogue. */
  supportsHistoricalCollection?(source: Source): boolean;
  sync(context: SyncContext): Promise<SyncResult>;
  normalize(item: RawEntry, source: Source): NormalizedEntry;
}

/**
 * Count-only formula ingestion diagnostics. They are deliberately transient:
 * no TeX, page HTML, credentials, or source URLs are retained here.
 */
export interface ReaderFormulaDiagnostics {
  total: number;
  semantic: number;
  mathJaxScript: number;
  mathJaxFrame: number;
  text: number;
  /** Formula records whose source semantics require block-level layout. */
  display: number;
  rendered: number;
  fallback: number;
  dropped: number;
  /** Display-specific accounting lets audits catch an inline/block semantic loss. */
  displayRendered: number;
  displayFallback: number;
  displayDropped: number;
  /**
   * Transient local renderer policy selected from FormulaDocument features.
   * It contains no source text and lets audits distinguish a simple KaTeX
   * article from a document-scoped MathJax article.
   */
  formulaRenderPolicy?: "standard" | "scientific-document";
}

/**
 * An author-declared native-language version of the current article.
 *
 * This is intentionally transient reader metadata: it is discovered from the
 * page's own alternate-language links and never becomes a subscription,
 * credential, or stored copy of the translated article.
 */
export interface ReaderLanguageVariant {
  /** Present only for a publisher-declared body within the same document. */
  inlineLanguage?: string;
  /** Public URL that the main process has already approved for this article. */
  url: string;
  /** BCP 47 primary language tag where the publisher made it available. */
  language: string;
  /** A compact reader-facing label such as “English” or “中文”. */
  label: string;
}

/** Sanitised local article; only its validated document and metadata are persisted. */
export interface ReaderArticle {
  /** Present when reading a durable local snapshot. */
  savedAt?: number;
  /** Host-derived action for a fallback. Never persisted or used as authorization. */
  originalAction?: ReaderOriginalAction;
  /** Transient sanitized import, used only to finish pre-document-model checkpoints. */
  importHtml?: string;
  document?: import("./article-document").ArticleDocument;
  entryId: string;
  url: string;
  title: string;
  author?: string;
  publishedAt?: number;
  coverImageUrl?: string;
  /** Rendering mode is chosen locally from the URL and document structure. */
  renderProfile: ReaderRenderProfile;
  /**
   * A subscription may provide an explicit body or a safe local summary even
   * when the original article cannot be read. `source_summary` is distinct
   * from a Feed summary: it is card metadata already collected from an
   * authorised provider session, never a substitute for the original body.
   */
  contentMode?: ReaderContentMode;
  /** Safe count-only telemetry used by the local reader audit. */
  formulaDiagnostics?: ReaderFormulaDiagnostics;
  /** Publisher-declared versions available for this article, including this page. */
  languageVariants?: ReaderLanguageVariant[];
  /** Primary language tag for the version currently rendered in this reader. */
  activeLanguage?: string;
  contentHtml: string;
}

export type ReaderContentMode = "article" | "feed_body" | "feed_excerpt" | "feed_summary" | "source_summary";
export type ReaderOriginalAction = "refresh" | "inline" | "external";

/** Feed documents are durable but cannot satisfy an original-page acquisition. */
export function isFeedDocument(mode: ReaderContentMode | undefined): boolean {
  return mode === "feed_body" || mode === "feed_excerpt";
}

export function isIncompleteReaderContent(mode: ReaderContentMode | undefined): boolean {
  return mode === "feed_excerpt" || isReaderSummaryContent(mode);
}

export function isReaderSummaryContent(mode: ReaderContentMode | undefined): boolean {
  return mode === "feed_summary" || mode === "source_summary";
}

export function readerSummaryUnavailableMessage(mode: ReaderContentMode | undefined): string {
  if (mode === "feed_excerpt") return "当前只有订阅节选，无法生成完整改写。请先重新读取原页。";
  return mode === "source_summary"
    ? "当前只有已收集的内容摘要，无法生成完整改写。请先在原文中确认正文可用。"
    : "当前只有订阅摘要，无法生成完整改写。请先在原文中确认正文可用。";
}

export type ReaderRenderProfile = "standard" | "scientific";

/** AI providers supported by the local reading assistant. */
export type AiProviderId = "openai" | "deepseek" | "codex-cli";

/** Validated opaque reasoning levels advertised by the selected provider. */
export type AiReasoningEffort = string;

export interface AiModelOption {
  id: string;
  label: string;
  efforts?: string[];
  defaultEffort?: string;
  isDefault?: boolean;
}
export interface AiModelCatalog {
  models: AiModelOption[];
  updatedAt?: number;
  stale: boolean;
  error?: string;
}

/** Non-secret provider state exposed to the renderer. */
export interface AiProviderSettings {
  id: AiProviderId;
  label: string;
  model: string;
  /** Present for providers whose local execution supports a reasoning dial. */
  effort?: AiReasoningEffort;
  configured: boolean;
  /** API providers require a Keychain-backed key; local Codex CLI does not. */
  requiresApiKey: boolean;
  /** Safe, non-secret availability guidance for the provider selector. */
  availabilityMessage?: string;
}

/** API key input stays in the renderer only long enough to enter Keychain. */
export interface AiProviderConfiguration {
  provider: AiProviderId;
  apiKey?: string;
  model?: string;
  effort?: AiReasoningEffort;
}

/** Plain, size-bounded article context sent to an explicitly selected AI provider. */
export interface AiArticleContext {
  title: string;
  url: string;
  sourceTitle?: string;
  text: string;
}

export interface AiQuestionRequest {
  provider: AiProviderId;
  question: string;
  /** Present only after the reader deliberately invokes an action on selected article text. */
  selection?: AiSelectionContext;
  /**
   * Selected-text translation carries no article context at all. Explanation
   * and free-form questions carry the normal bounded article excerpt.
   */
  article?: AiArticleContext;
}

export type AiSelectionIntent = "translate" | "explain" | "ask";

/** A bounded, user-selected excerpt interpreted against the accompanying article context. */
export interface AiSelectionContext {
  text: string;
  intent: AiSelectionIntent;
}

/** Shared visible-output budget, measured using JavaScript string length. */
export const MAX_AI_ANSWER_LENGTH = 40_000;

export interface AiAnswer {
  provider: AiProviderId;
  model: string;
  text: string;
}

/** A renderer-generated id makes streamed IPC events race-free. */
export interface AiStreamRequest {
  requestId: string;
  request: AiQuestionRequest;
}

/** Safe, one-way updates emitted by the main process for an AI answer. */
export type AiStreamEvent =
  | { type: "delta"; requestId: string; text: string }
  | { type: "complete"; requestId: string; answer: AiAnswer }
  | { type: "error"; requestId: string; message: string };

/** A fully sanitised article returned by the local reader. */
export type ReaderArticleResult = { kind: "article"; article: ReaderArticle };

/** A reader lifecycle, window shutdown, or entry replacement cancelled the request before it settled. */
export type ReaderReadCancelledResult = { kind: "cancelled" };

/** Result of opening an entry in the app. Some sites forbid automated extraction. */
export type ArticleReadResult = ReaderArticleResult | ReaderReadCancelledResult | { kind: "embedded" } | { kind: "open-original" } | { kind: "unchanged"; originalAction: ReaderOriginalAction };

/** Language switches may return an article or be superseded, but never open an embedded view. */
export type ReaderLanguageReadResult = ReaderArticleResult | ReaderReadCancelledResult;

export interface ProbeResult {
  kind: SourceKind;
  title: string;
  url: string;
  confidence: number;
  extractionRule?: ExtractionRule;
  preview: RawEntry[];
  /**
   * An author-linked, same-origin archive descriptor. It is discovery
   * metadata only: a new source remains Feed-only until the user explicitly
   * selects a history scope, at which point the archive is parsed and
   * validated. Article bodies are never fetched or persisted for this.
   */
  historicalArchiveUrl?: string;
  requiresReview: boolean;
  message?: string;
}

export interface CalibrationCandidate {
  label: string;
  rule: ExtractionRule;
  preview: RawEntry[];
  confidence: number;
}

export interface CalibrationResult {
  title: string;
  url: string;
  candidates: CalibrationCandidate[];
  message?: string;
}

export interface SourceInput {
  url: string;
  title: string;
  category?: string;
  kind: SourceKind;
  connectorId?: ConnectorId;
  accountId?: string;
  config?: Record<string, unknown>;
  extractionRule?: ExtractionRule;
  pollingEnabled: boolean;
  refreshIntervalMinutes?: number;
  status?: SourceStatus;
}

export interface OpmlImportResult {
  cancelled: boolean;
  imported: number;
  existing: number;
  skipped: number;
}

/** User-editable metadata for an existing source. Secrets and connector accounts stay out of this surface. */
export interface SourceSettings {
  title: string;
  category?: string;
  kind: SourceKind;
  pollingEnabled: boolean;
  refreshIntervalMinutes?: number;
}

export interface Followee {
  urlToken: string;
  fullname: string;
  url: string;
  avatarUrl?: string;
  headline?: string;
  followerCount?: number;
  updatedAt: number;
}
