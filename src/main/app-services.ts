import { ReaderConversionClient } from "./reader-conversion-client";
import { ArticleLibrary } from "./article-library";
import { RewriteService } from "./rewrite-service";
import { AcademicAuthorConnector } from "./academic";
import { AiService } from "./ai-service";
import { ArticleReader } from "./article-reader";
import { ContentMaintenance } from "./content-maintenance";
import { ConnectorRegistry } from "./connector-registry";
import { GenericConnector, ManualConnector, RssConnector } from "./connectors";
import { ReadingDatabase } from "./database";
import { InAppArticleViewer } from "./in-app-article-viewer";
import { NETWORK_REQUEST_MESSAGES, PublicHttpClient } from "./http";
import { configureChromiumNetwork } from "./network";
import { ManagedPageRenderer } from "./render-worker-pool";
import { RobotsNetworkUnavailableError, RobotsPolicy, RobotsUnreachableError } from "./robots";
import { net } from "electron";
import { SecretStore } from "./secrets";
import { SourceProbe } from "./source-probe";
import { SourceService } from "./source-service";
import { SyncManager } from "./sync-manager";
import { ZhihuConnector } from "./zhihu";
import { ZhihuFollowConnector } from "./zhihu-follow";
import { checkPreviewSnapshot } from "./library-checkpoint";
import { startupStep } from "./storage-failure";
import { StorageWorkerClient, type PreviewStartup } from "./storage-worker-client";

/** Main-process dependencies assembled once at application startup. */
export interface ApplicationServices {
  /** Local queries can run while this settles. No other IPC is admitted. */
  ready?: Promise<void>;
  lastFullCheckAt?: number;
  startupReader?: Pick<StorageWorkerClient, "query" | "checkIntegrity" | "closedSnapshot">;
  database: ReadingDatabase;
  http: PublicHttpClient;
  secrets: SecretStore;
  sources: SourceService;
  sync: SyncManager;
  maintenance: ContentMaintenance;
  academic: AcademicAuthorConnector;
  learningAssistant: AiService;
  rewrites: RewriteService;
  articles: ArticleLibrary;
  inAppArticleViewer: InAppArticleViewer;
  stopping(): boolean;
  beginShutdown(): void;
  close(): Promise<void>;
}

/**
 * Keeps composition separate from Electron window lifecycle and IPC routing.
 * Service constructors stay dependency-injected, which makes connector and
 * sync behaviour independently testable without a BrowserWindow.
 */
export async function createApplicationServices(databasePath: string, preview?: PreviewStartup): Promise<ApplicationServices> {
  await configureChromiumNetwork();
  if (preview) checkPreviewSnapshot(preview.snapshot);
  const database = new ReadingDatabase(databasePath, preview ? "readonly" : "initialize");
  let services: ApplicationServices | undefined;
  try {
    if (preview) checkPreviewSnapshot(preview.snapshot);
    const storage = databasePath === ":memory:" ? undefined : new StorageWorkerClient(databasePath, undefined, preview?.snapshot);
    services = assembleApplicationServices(database, storage);
    if (preview) {
      const assembled = services;
      // Warm the local document reader while the window loads. Neither the
      // window nor a cached read should wait behind the integrity scan.
      const ready = Promise.all([
        startupStep("检查文件与数据", () => preview.verified),
        startupStep("打开只读连接", () => storage!.openPreview())
      ]).then(async ([checked]) => {
        const rechecked = await startupStep("复核并开启写入", () => storage!.enableWrites());
        assembled.lastFullCheckAt = rechecked ?? checked;
        // A quit during validation only drains already accepted reading marks.
        // It must not start maintenance, sync or background downloads.
        if (!assembled.stopping()) await startupStep("执行启动维护", () => initializeServices(assembled));
      });
      services.startupReader = storage;
      services.ready = ready;
      // Upgrades, ownership resolution and legacy cleanup must still finish
      // before the first IPC request can observe their result.
      if (preview.prepared) await ready;
      else void ready.catch(() => undefined);
    } else {
      await initializeServices(services);
    }
    return services;
  } catch (error) {
    // Until assembly returns, no caller owns a service capable of closing
    // this connection. Failed initialization must release it here.
    try {
      if (services) await services.close();
      else database.close();
    } catch {
      console.warn("启动失败后的本地服务清理未全部完成。");
    }
    throw error;
  }
}

async function initializeServices(services: ApplicationServices): Promise<void> {
  const { database } = services;
  const resumed = await database.write("resumeLegacyAutoPausedSources");
  if(resumed)console.info(`Reading Hub 已恢复 ${resumed} 个因旧版临时失败而停滞的自动来源。`);
  await database.write("rescheduleLegacyRobotsFailure",new RobotsUnreachableError().message);
  const report=await database.write("runStartupMaintenance");
  if(report.failures.length)console.warn(`Reading Hub 未完成 ${report.failures.length} 项本地历史内容维护；将在下次启动时重试。`);
  await database.write("beginLibrarySession");
  await services.sources.removeUnsubscribedSources();
  if (!services.stopping() && !process.env.READING_HUB_READER_AUDIT) {
    await removeRetiredPlatformAccounts(database, services.secrets);
    await services.rewrites.start();
    if (!services.stopping()) await services.articles.start();
  }
}

/** Assembly is synchronous and does not start timers, children or windows.
 * Only a fully assembled service graph takes ownership of the database. */
function assembleApplicationServices(database: ReadingDatabase, storage?: StorageWorkerClient): ApplicationServices {
  if(storage)database.setWriter(storage);
  const robots = new RobotsPolicy();
  const http = new PublicHttpClient(robots);
  const renderer = new ManagedPageRenderer(robots);
  const probe = new SourceProbe(http, renderer);
  const secrets = new SecretStore();
  const learningAssistant = new AiService(secrets);
  const rss = new RssConnector(http);
  const generic = new GenericConnector(http, renderer);
  const manual = new ManualConnector(http, renderer);
  const zhihu = new ZhihuConnector(() => secrets.getZhihuAccessSecret());
  const zhihuFollow = new ZhihuFollowConnector();
  const registry = createConnectorRegistry(rss, generic, manual, zhihu, zhihuFollow);
  const academic = new AcademicAuthorConnector();
  registry.register(academic);
  const maintenance = new ContentMaintenance(database);
  const articles = new ArticleLibrary(database, new ArticleReader(http, renderer, (url, options) => zhihuFollow.renderArticle(url, options), undefined, new ReaderConversionClient()), http,
    storage, false);
  const sync = new SyncManager(database, registry, maintenance, {
    isOnline: () => net.isOnline(),
    onRestored: () => {
      robots.forgetTransientFailures();
      void articles.onNetworkRestored().catch(() => console.warn("本地正文保存任务未能恢复，已保留待处理记录。"));
      void database.write("expediteNetworkFailures",[
        ...Object.values(RobotsNetworkUnavailableError.messages),
        // Earlier versions persisted this generic message even for offline failures.
        new RobotsUnreachableError().message,
        ...Object.values(NETWORK_REQUEST_MESSAGES)
      ]).catch(()=>console.warn("网络恢复后的同步调度未能更新，已保留原有状态。"));
    }
  }, articles);
  const sources = new SourceService(database, probe, sync, zhihuFollow, registry);

  const inAppArticleViewer = new InAppArticleViewer();
  const rewrites = new RewriteService(database, articles, learningAssistant);

  zhihuFollow.setOnAuthenticated(async () => {
    const source = await sources.ensureZhihuFollowSource();
    await articles.onSourceAuthenticated(source.id);
    await sync.syncSource(source.id);
  });

  let closePromise: Promise<void> | undefined;
  let assistantClose: Promise<void> | undefined;
  let rewriteClose: Promise<void> | undefined;
  const shutdownFailures: unknown[] = [];
  let shuttingDown = false;
  const startClose = (operation: () => void | Promise<void>): Promise<void> => {
    try { return Promise.resolve(operation()); }
    catch (error) { return Promise.reject(error); }
  };
  const beginShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const stops = [
      () => inAppArticleViewer.beginShutdown(),
      () => zhihuFollow.close(),
      () => sync.beginShutdown(),
      () => articles.beginShutdown()
    ];
    for (const stop of stops) {
      try { stop(); }
      catch (error) { shutdownFailures.push(error); }
    }
    rewriteClose ??= startClose(() => rewrites.close());
    assistantClose ??= startClose(() => learningAssistant.close());
    // Begin cleanup before the IPC drain; retain any failure for close().
    void assistantClose.catch(() => undefined);
    void rewriteClose.catch(() => undefined);
  };
  // Failed service assembly is not a library visit. Advance this boundary
  // only after assembly succeeds, so the next launch still sees new arrivals.
  const assembled: ApplicationServices = {
    database,
    http,
    secrets,
    sources,
    sync,
    maintenance,
    academic,
    learningAssistant,
    rewrites,
    articles,
    inAppArticleViewer,
    stopping: () => shuttingDown,
    beginShutdown,
    close: () => {
      beginShutdown();
      closePromise ??= (async () => {
        await assembled.ready?.catch(() => undefined);
        const outcomes = await Promise.allSettled([
          startClose(() => sync.close()), assistantClose!, rewriteClose!,
          startClose(() => articles.close()), startClose(() => inAppArticleViewer.close())
        ]);
        try { await storage?.close(); }
        catch (error) { shutdownFailures.push(error); }
        finally {
          try { database.close(); }
          catch (error) { shutdownFailures.push(error); }
        }
        if (shutdownFailures.length || outcomes.some(result => result.status === "rejected")) {
          throw new Error("本地服务未能完整关闭。");
        }
      })();
      return closePromise;
    }
  };
  return assembled;
}

/** Schema migration detaches retired sources first. Keep a failed cleanup's
 * Keychain reference for a later launch, without blocking unrelated services.
 * Never run this against an audit copy of the user's database. */
async function removeRetiredPlatformAccounts(database: ReadingDatabase, secrets: SecretStore): Promise<void> {
  let failures = 0;
  for (const connectorId of ["x", "xiaohongshu"]) {
    for (const account of database.listAccounts(connectorId)) {
      try {
        // A damaged legacy record must not target another provider's secret.
        if (account.keychainAccount && !account.keychainAccount.startsWith(`${connectorId}:`)) {
          throw new Error("旧授权引用不属于已移除的连接器。");
        }
        await secrets.clearConnectorSecret(account.keychainAccount);
        await database.write("deleteAccount",account.id);
      } catch {
        failures += 1;
      }
    }
  }
  if (failures) console.warn(`Reading Hub 未完成 ${failures} 项旧授权清理；将在下次启动时重试。`);
}

function createConnectorRegistry(rss: RssConnector, generic: GenericConnector, manual: ManualConnector, zhihu: ZhihuConnector, zhihuFollow: ZhihuFollowConnector): ConnectorRegistry {
  const registry = new ConnectorRegistry();
  for (const connector of [rss, generic, manual, zhihu, zhihuFollow]) registry.register(connector);
  return registry;
}
