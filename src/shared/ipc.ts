import type { ReaderImageResource } from "./reader-image";
import type { ArticleRewrite, RewriteSettings } from "./rewrite";
import type {
  AiModelCatalog,
  AiProviderConfiguration,
  AiProviderId,
  AiProviderSettings,
  AiStreamEvent,
  AiStreamRequest,
  ArticleReadResult,
  CalibrationResult,
  EntryPage,
  EntryPageQuery,
  LibraryCounts,
  OpmlImportResult,
  ProbeResult,
  ReaderLanguageReadResult,
  ReaderArticle,
  Source,
  SourceCollectionSettings,
  SourceFacet,
  SourceSettings,
  SubscriptionDraft,
  SubscriptionScope
} from "./types";

/**
 * The sole shared contract between the sandboxed renderer and Electron's main
 * process. Channel names and callable methods live together so a new feature
 * cannot silently update preload, renderer types, and main handlers out of
 * sync.
 */
export const IPC_CHANNELS = {
  source: {
    preview: "source:preview",
    confirm: "source:confirm",
    importOpml: "source:import-opml",
    list: "source:list",
    remove: "source:delete",
    subscribe: "source:set-subscribed",
    refresh: "source:refresh",
    updateSettings: "source:update-settings",
    collectionSettings: "source:collection-settings",
    updateCollectionScope: "source:update-collection-scope",
    inspectCollectionFacets: "source:inspect-collection-facets",
    updateRule: "source:update-rule",
    calibration: "source:calibration",
    loadIcon: "source:load-icon"
  },
  entry: {
    listPage: "entry:list-page",
    counts: "entry:counts",
    readContent: "entry:read-content",
    readLanguageVariant: "entry:read-language-variant",
    cancelRead: "entry:cancel-read",
    openEmbedded: "entry:open-embedded",
    originalPage: "entry:original-page",
    loadImage: "entry:load-image",
    loadVideo: "entry:load-video",
    cancelVideo: "entry:cancel-video",
    cancelImage: "entry:cancel-image",
    markRead: "entry:read",
    markFavorite: "entry:favorite",
    dismiss: "entry:dismiss",
    restore: "entry:restore",
    revision: "library:revision",
    changed: "library:changed"
  },
  rewrite: { get: "rewrite:get", generate: "rewrite:generate", cancel: "rewrite:cancel", remove: "rewrite:remove", settings: "rewrite:settings", configure: "rewrite:configure" },
  ai: {
    listProviders: "ai:list-providers",
    listModels: "ai:list-models",
    configure: "ai:configure",
    clearProvider: "ai:clear-provider",
    askStream: "ai:ask-stream",
    cancelStream: "ai:cancel-stream",
    streamEvent: "ai:stream"
  },
  window: {
    isFullscreen: "window:is-fullscreen",
    fullscreenChanged: "window:fullscreen-changed"
  },
  app: { openExternal: "app:open-external", ready: "app:ready" },
  zhihu: { connect: "zhihu:connect", followLogin: "zhihu:follow-login" },
  academic: { search: "academic:search", subscribe: "academic:subscribe" }
} as const;

export type SourceSyncResult = { inserted: number; source: Source };
export type PendingPreview = Awaited<ReturnType<ReaderApi["previewSource"]>>;

export type OriginalPageBounds = { x: number; y: number; width: number; height: number };
export type OriginalPageResult = ReaderArticle | "interaction" | undefined;
export type OriginalPageAction = "open" | "position" | "close";

/** Renderer-safe surface exposed by preload through `window.reader`. */
export interface ReaderApi {
  whenLibraryReady(): Promise<void>;
  getArticleRewrite(entryId: string,metadataOnly?:boolean): Promise<ArticleRewrite | undefined>;
  generateArticleRewrite(entryId: string): Promise<ArticleRewrite>;
  cancelArticleRewrite(entryId: string): Promise<ArticleRewrite | undefined>;
  removeArticleRewrite(entryId: string): Promise<void>;
  getRewriteSettings(): Promise<RewriteSettings | undefined>;
  configureRewrite(settings: RewriteSettings): Promise<RewriteSettings>;
  previewSource(url: string): Promise<{ token: string; probe: ProbeResult }>;
  confirmSource(token: string): Promise<Source>;
  importOpml(): Promise<OpmlImportResult>;
  listSources(): Promise<Source[]>;
  deleteSource(id: string): Promise<void>;
  setSourceSubscribed(id: string, subscribed: boolean): Promise<Source>;
  restoreEntry(id: string): Promise<void>;
  getLibraryRevision(): Promise<number>;
  onLibraryChanged(listener: (revision: number) => void): () => void;
  refreshSource(id: string): Promise<SourceSyncResult>;
  updateSourceSettings(id: string, settings: SourceSettings): Promise<Source>;
  getSourceCollectionSettings(id: string): Promise<SourceCollectionSettings>;
  updateSourceCollectionScope(id: string, scope: SubscriptionScope): Promise<SourceCollectionSettings>;
  inspectSourceCollectionFacets(id: string): Promise<SourceFacet[]>;
  updateRule(id: string, rule: Source["extractionRule"]): Promise<void>;
  calibrateSource(id: string): Promise<CalibrationResult>;
  listEntryPage(query?: EntryPageQuery): Promise<EntryPage>;
  getLibraryCounts(): Promise<LibraryCounts>;
  readEntry(id: string, requestId: string, refresh?: boolean | "recover-excerpt" | "open-excerpt"): Promise<ArticleReadResult>;
  /** Opens only a language URL declared by the currently loaded article. */
  readEntryLanguageVariant(id: string, url: string, requestId: string, inlineLanguage?: string): Promise<ReaderLanguageReadResult>;
  cancelEntryRead(requestId: string): Promise<void>;
  originalPage(action: OriginalPageAction, entryId: string, requestId: string, bounds?: OriginalPageBounds): Promise<OriginalPageResult>;
  openEmbeddedEntry(id: string): Promise<void>;
  loadArticleVideo(id: string, url: string, requestId: string): Promise<{ bytes: Uint8Array; contentType: string }>;
  cancelArticleVideo(requestId: string): Promise<void>;
  loadArticleImage(id: string, imageUrl: string, requestId: string): Promise<ReaderImageResource>;
  cancelArticleImage(requestId: string): Promise<void>;
  loadSourceIcon(id: string): Promise<string | undefined>;
  /** Revision of this one committed row update. Absent means re-read the list. */
  markRead(id: string, read: boolean): Promise<number | undefined>;
  markFavorite(id: string, favorite: boolean): Promise<number | undefined>;
  dismissEntry(id: string): Promise<void>;
  listAiModels(provider: AiProviderId, refresh?: boolean): Promise<AiModelCatalog>;
  listAiProviders(): Promise<AiProviderSettings[]>;
  configureAiProvider(configuration: AiProviderConfiguration): Promise<AiProviderSettings>;
  clearAiProvider(provider: AiProviderId): Promise<void>;
  startAiStream(request: AiStreamRequest): Promise<{ requestId: string }>;
  /** Best-effort cancellation for an in-flight request owned by this renderer. */
  cancelAiStream(requestId: string): Promise<void>;
  onAiStream(listener: (event: AiStreamEvent) => void): () => void;
  isWindowFullscreen(): Promise<boolean>;
  onWindowFullscreenChange(listener: (fullscreen: boolean) => void): () => void;
  openExternal(url: string): Promise<void>;
  connectZhihu(accessSecret: string): Promise<SourceSyncResult>;
  connectZhihuFollow(): Promise<void>;
  searchAcademicAuthors(query: string): Promise<SubscriptionDraft[]>;
  subscribeAcademicAuthor(draft: SubscriptionDraft): Promise<SourceSyncResult>;
}
