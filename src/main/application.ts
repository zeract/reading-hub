import path from "node:path";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { app, BrowserWindow, Menu, Tray, dialog, nativeImage, screen } from "electron";
import { IPC_CHANNELS } from "../shared/ipc";
import type { ApplicationServices } from "./app-services";
import { configureChromiumNetwork } from "./network";
import type { ReaderAuditProgress, ReaderAuditResult } from "./reader-audit";
import { installDevelopmentSupervisorGuard } from "./dev-supervisor";
import { initialMainWindowSize, MainWindowLifecycle } from "./main-window-lifecycle";
import { createShutdownHandler } from "./shutdown";
import { publicRenderWorkers } from "./render-worker-pool";
import { LIBRARY_FILE_NAME } from "./data-location-migration";
import { recordCleanShutdown } from "./library-checkpoint";
import { LibraryMaintenance } from "./library-maintenance";
import { prepareStartupLibrary, type PreviewStartup } from "./storage-worker-client";
import { LibraryStartupFailure } from "./storage-failure";

let tray: Tray | undefined;
let services: ApplicationServices | undefined;
let servicesStartup: Promise<ApplicationServices> | undefined;
let libraryStartup: ReturnType<typeof prepareStartupLibrary> | undefined;
let libraryMaintenance: LibraryMaintenance | undefined;
let drainIpc: (() => Promise<void>) | undefined;
let quitting = false;
let startupFailed = false;

const APPLICATION_NAME = "Reading Hub";
const USER_DATA_DIRECTORY = "reading-hub";
// The first development builds ran before the app was branded and therefore
// used Electron's default data root. Later branded previews used this display
// name. Only `reading-hub.sqlite` in these explicit roots is considered.
const LEGACY_USER_DATA_DIRECTORIES = ["Reading Hub", "Electron"] as const;
class DataLocationStartupError extends Error {}
const readerAuditMode = process.env.READING_HUB_READER_AUDIT === "1";
const scientificVisualAuditMode = readerAuditMode && process.env.READING_HUB_AUDIT_SCIENTIFIC_VISUAL === "1";
const isDevelopment = Boolean(process.env.VITE_DEV_SERVER_URL);
const rendererLoadedWindows = new WeakSet<BrowserWindow>();
let mainRendererReady = false;

// A failed public-source request is represented in the source health UI and
// scheduled for retry. Chromium also writes one low-level TLS line for every
// failed connection, which can turn an ordinary offline/proxy outage into an
// unreadable development terminal. Keep application errors intact while
// suppressing only Chromium's verbose network diagnostics by default. Set
// READING_HUB_VERBOSE_CHROMIUM_LOGS=1 when debugging Chromium itself.
if (isDevelopment && process.env.READING_HUB_VERBOSE_CHROMIUM_LOGS !== "1") {
  app.commandLine.appendSwitch("log-level", "3");
}

// productName only applies after packaging. Set the runtime identity as well so
// macOS never presents the development binary as “Electron” in its menus.
// Keep the legacy data directory so a branding change never hides the user's
// existing sources, reading state, local sessions, or Keychain references.
app.setName(APPLICATION_NAME);
const persistentUserDataPath = path.join(app.getPath("appData"), USER_DATA_DIRECTORY);
// Reader audits deliberately run alongside a development instance. Chromium
// otherwise aborts before auditing because both processes contend for the
// profile's SingletonLock. The audit still reads the normal database below;
// only its transient Electron profile is isolated in the OS temp directory.
app.setPath("userData", readerAuditMode
  ? path.join(app.getPath("temp"), `reading-hub-reader-audit-${process.pid}`)
  : persistentUserDataPath);
process.title = APPLICATION_NAME;

function applicationIcon() {
  try {
    const svg = readFileSync(path.join(app.getAppPath(), "assets", "reading-hub-icon.svg"), "utf8");
    const icon = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`);
    if (!icon.isEmpty()) return icon;
  } catch {
    // The SVG retains transparent corners. The discarded raster preview made
    // those corners opaque white in the Dock during development.
  }
  return nativeImage.createEmpty();
}

function quitApplication(): void {
  if (quitting) return;
  quitting = true;
  app.quit();
}

/**
 * Stop admission and cancel work before asking windows to close: a remote
 * beforeunload handler can otherwise prevent will-quit from ever running.
 * SQLite still outlives all admitted IPC and connector work, including service
 * creation that was already in progress when the user requested shutdown.
 */
async function closeApplicationServices(): Promise<void> {
  // Validation/backup/index creation owns a worker before services exist.
  // Drain it too, so quitting cannot interrupt an accepted migration write.
  const location = await libraryStartup?.catch(() => undefined);
  const activeServices = services ?? await servicesStartup?.catch(() => undefined);
  activeServices?.beginShutdown();
  const maintenanceDrain = libraryMaintenance?.stop();
  try {
    try { await drainIpc?.(); }
    finally {
      await maintenanceDrain;
      await activeServices?.close();
    }
  } finally {
    if (location?.kind === "preview") await location.verified.catch(() => undefined);
    try { await publicRenderWorkers.close(); }
    finally { services = undefined; }
  }
  const snapshot = activeServices?.startupReader?.closedSnapshot;
  const checked = libraryMaintenance?.lastFullCheckAt;
  if (!startupFailed && snapshot && checked && location?.kind === "preview") {
    await recordCleanShutdown(snapshot, checked).catch(() => {
      console.warn("未能保存正常关闭记录，下次启动将完整检查资料库。");
    });
  }
}

// `scripts/dev.mjs` terminates Electron when the compiled main process changes.
// On macOS, window close normally hides this menu-bar app, so translate terminal
// signals into an explicit app quit instead of leaving a hidden lock owner.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, quitApplication);

// The development launcher provides an IPC parent channel. Unlike a PID
// check, its closure cannot be confused by PID reuse after a terminal crash.
// Keep this strictly development-only: production apps are intentionally
// allowed to remain resident in the macOS menu bar after their window closes.
if (isDevelopment) installDevelopmentSupervisorGuard(process, quitApplication);

const handleQuit = createShutdownHandler(closeApplicationServices, () => {
  // Services and durable writes have settled. Reader/login pages must not
  // veto the user's explicit application quit with remote beforeunload code.
  for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.destroy();
  setImmediate(() => startupFailed ? app.exit(1) : app.quit());
}, () => {
  console.error("Reading Hub 未能正常释放本地服务。");
  app.exit(1);
});
app.on("before-quit", (event) => {
  quitting = true;
  mainRendererReady = false;
  mainWindowLifecycle.beginShutdown();
  handleQuit(event);
});

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    // Startup has asynchronous disk/network work before its first render. A
    // visible window would be activated when that work finishes, even if the
    // user deliberately switched macOS Spaces in the meantime. The lifecycle
    // controller decides whether this instance is shown inactive or focused.
    show: false,
    ...initialMainWindowSize(screen.getPrimaryDisplay().workAreaSize),
    title: APPLICATION_NAME,
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const } : {}),
    icon: applicationIcon(),
    backgroundColor: "#ffffff",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  const publishFullscreenState = () => {
    if (!window.isDestroyed()) window.webContents.send(IPC_CHANNELS.window.fullscreenChanged, window.isFullScreen());
  };
  window.on("enter-full-screen", publishFullscreenState);
  window.on("leave-full-screen", publishFullscreenState);
  window.webContents.on("did-finish-load", publishFullscreenState);
  if (mainRendererReady) loadMainRenderer(window);
  window.on("minimize", () => {
    if (!quitting) mainWindowLifecycle.markHiddenByUser(window);
  });
  window.on("hide", () => {
    if (!quitting) mainWindowLifecycle.markHiddenByUser(window);
  });
  window.on("close", (event) => {
    if (!quitting) {
      if (isDevelopment) {
        event.preventDefault();
        quitApplication();
        return;
      }
      event.preventDefault();
      mainWindowLifecycle.markHiddenByUser(window);
      window.hide();
    }
  });
  return window;
}

const mainWindowLifecycle = new MainWindowLifecycle(createWindow);

/** Load React only after the database and all renderer IPC handlers are ready. */
function loadMainRenderer(window: BrowserWindow): void {
  if (quitting || !mainRendererReady || window.isDestroyed() || rendererLoadedWindows.has(window)) return;
  rendererLoadedWindows.add(window);
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  const load = devUrl
    ? window.loadURL(devUrl)
    : window.loadFile(path.join(app.getAppPath(), "dist", "renderer", "index.html"));
  void load.catch((error: unknown) => {
    rendererLoadedWindows.delete(window);
    if (quitting || startupFailed || window.isDestroyed()) return;
    console.error("Reading Hub renderer failed to load:", error instanceof Error ? error.message : String(error));
  });
}

function showWindow(): void {
  mainWindowLifecycle.presentForUser();
}

function showStartupWindow(): BrowserWindow | undefined {
  // On macOS, automatic startup/restart must not jump from the user's current
  // Space back to Reading Hub. Other platforms retain their conventional
  // launch-to-foreground behaviour.
  return process.platform === "darwin"
    ? mainWindowLifecycle.presentOnStartup()
    : mainWindowLifecycle.presentForUser();
}

function createTray(): void {
  const icon = applicationIcon().resize({ width: 18, height: 18 });
  tray = new Tray(icon);
  tray.setToolTip(APPLICATION_NAME);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `打开 ${APPLICATION_NAME}`, click: showWindow },
      { label: "退出", click: quitApplication }
    ])
  );
  tray.on("click", showWindow);
}

async function bootstrap(): Promise<void> {
  // No window can select a library before directory ownership is resolved.
  const [location, serviceModule, ipcModule] = await Promise.allSettled([
    resolveStartupDatabasePath(),
    import("./app-services"),
    import("./ipc-handlers")
  ]);
  if (location.status === "rejected") throw location.reason;
  if (serviceModule.status === "rejected") throw serviceModule.reason;
  if (ipcModule.status === "rejected") throw ipcModule.reason;
  const preview = location.value;
  const { createApplicationServices } = serviceModule.value;
  const { registerIpcHandlers } = ipcModule.value;
  // Establish a non-activating native window before any disk/network work.
  // Showing it only after the awaited service boot can move macOS back to the
  // original Space even without an explicit BrowserWindow.focus() call.
  const startupWindow = showStartupWindow();
  if (!startupWindow) return;
  app.on("activate", () => mainWindowLifecycle.presentForApplicationActivation());

  const icon = applicationIcon();
  if (process.platform === "darwin" && !icon.isEmpty()) app.dock?.setIcon(icon);
  servicesStartup = createApplicationServices(preview.databasePath, preview);
  try { services = await servicesStartup; }
  catch (error) {
    if (error instanceof LibraryStartupFailure) throw error;
    throw new DataLocationStartupError("无法安全打开本地资料库，已停止启动。请保留原目录并检查文件和权限。");
  }
  if (quitting) return;
  drainIpc = registerIpcHandlers(services);
  mainRendererReady = true;
  loadMainRenderer(startupWindow);
  createTray();
  try { await services.ready; }
  catch (error) {
    throw error instanceof LibraryStartupFailure ? error : new LibraryStartupFailure("初始化服务", error);
  }
  const lastFullCheckAt = services.lastFullCheckAt ?? await preview.verified;
  if (quitting) return;
  const storage = services.startupReader!;
  libraryMaintenance = new LibraryMaintenance(lastFullCheckAt,
    () => storage.checkIntegrity(), () => {
      startupFailed = true;
      services?.beginShutdown();
      dialog.showErrorBox("Reading Hub 资料库检查失败", "已停止写入与同步。请保留资料目录，检查磁盘空间、文件权限和备份后重新启动。");
      quitApplication();
    });
  services.sync.start();
}

async function resolveStartupDatabasePath(): Promise<PreviewStartup> {
  let resolution: Awaited<ReturnType<typeof prepareStartupLibrary>>;
  try {
    libraryStartup = prepareStartupLibrary({
      canonicalDirectory: persistentUserDataPath,
      legacyDirectories: LEGACY_USER_DATA_DIRECTORIES.map((directory) => path.join(app.getPath("appData"), directory)),
      libraryFileName: LIBRARY_FILE_NAME
    });
    resolution = await libraryStartup;
  } catch {
    throw new DataLocationStartupError("无法安全检查或备份本地资料库；应用未继续启动。请保留现有资料目录并检查磁盘空间与文件权限后重试。");
  }
  if (resolution.kind === "blocked" || resolution.kind === "ambiguous") {
    throw new DataLocationStartupError(`${resolution.message}\n\n当前资料目录：${resolution.canonicalDirectory}\n请保留当前与历史目录，勿删除、覆盖或重新订阅后再重试。`);
  }
  if (resolution.prepared?.kind === "migrated") {
    console.info("Reading Hub 已安全接管历史本地资料库；原目录和升级前备份已保留。");
  } else if (resolution.prepared?.kind === "canonical" && resolution.prepared.migrationBackupPath) {
    console.info("Reading Hub 已在升级数据库结构前创建本地备份。");
  }
  return resolution;
}

async function runReaderAudit(): Promise<void> {
  const {auditLocalReader}=await import("./reader-audit");
  const { ScientificArticleVisualAuditor } = await import("./scientific-visual-audit");
  await configureChromiumNetwork();
  const databasePath = process.env.READING_HUB_DB_PATH || path.join(persistentUserDataPath, "reading-hub.sqlite");
  const reportPath = process.env.READING_HUB_AUDIT_REPORT;
  const progress = {
    startedAt: new Date().toISOString(),
    completed: 0,
    total: 0,
    current: undefined as ReaderAuditProgress | undefined,
    results: [] as ReaderAuditResult[]
  };
  let pendingProgressWrite = Promise.resolve();
  const writeProgress = async () => {
    if (!reportPath) return;
    // Heartbeats are intentionally fire-and-forget so a slow report disk does
    // not hold up cancellation. Serialize their snapshots here so an older
    // heartbeat can never overwrite a later finished result.
    const snapshot = JSON.stringify({
      ...progress,
      current: progress.current ? { ...progress.current } : undefined,
      results: [...progress.results],
      updatedAt: new Date().toISOString()
    }, null, 2);
    pendingProgressWrite = pendingProgressWrite.catch(() => undefined).then(() => writeFile(`${reportPath}.progress.json`, snapshot, "utf8"));
    await pendingProgressWrite;
  };
  if (reportPath) {
    await writeFile(`${reportPath}.starting`, `${progress.startedAt}\n`, "utf8");
    await writeProgress();
  }
  // Keep Electron's event loop alive between isolated page windows. Without a
  // persistent host window macOS may terminate this headless audit after the
  // first renderer window closes, before the report is flushed.
  const auditHost = new BrowserWindow({ show: false });
  const scientificVisualAuditor = scientificVisualAuditMode ? new ScientificArticleVisualAuditor() : undefined;
  try {
    const report = JSON.stringify(await auditLocalReader(databasePath, {
      onProgress: async (event) => {
        progress.completed = event.completed;
        progress.total = event.total;
        progress.current = event;
        await writeProgress();
      },
      onResult: async (result) => {
        progress.results.push(result);
        await writeProgress();
      },
      inspectLayout: scientificVisualAuditor
        ? (article) => scientificVisualAuditor.inspect(article)
        : undefined
    }), null, 2);
    if (reportPath) await writeFile(reportPath, report, "utf8");
    console.log(report);
  } catch (error) {
    const message = error instanceof Error ? error.stack || error.message : "未知错误";
    if (reportPath) await writeFile(reportPath, JSON.stringify([{ source: "审计执行", kind: "generic", issues: [message] }], null, 2), "utf8");
    throw error;
  } finally {
    await scientificVisualAuditor?.close();
    if (!auditHost.isDestroyed()) auditHost.destroy();
  }
}

// Development restarts can overlap briefly on macOS. Only the first app may
// own the UI; a subsequent invocation focuses it and exits instead of opening
// another Reading Hub window. Audits deliberately bypass this lock so they can
// run as isolated, read-only release checks.
const ownsReaderInstance = readerAuditMode || app.requestSingleInstanceLock();

if (!ownsReaderInstance) {
  app.quit();
} else {
  if (!readerAuditMode) app.on("second-instance", showWindow);
  const startup = readerAuditMode ? runReaderAudit : bootstrap;
  app.whenReady().then(startup).catch(async (error: unknown) => {
    if (quitting) return;
    const message = error instanceof Error ? error.message : "未知启动错误";
    console.error("Reading Hub startup failed:", message);
    if (readerAuditMode && process.env.READING_HUB_AUDIT_REPORT) {
      await writeFile(process.env.READING_HUB_AUDIT_REPORT, JSON.stringify([{ source: "审计启动", kind: "generic", issues: [message] }], null, 2), "utf8").catch(() => undefined);
      // `app.exit()` terminates native I/O immediately on macOS. Let the shared
      // audit-mode finalizer close the process after the diagnostic has flushed.
      return;
    }
    const support = error instanceof DataLocationStartupError || error instanceof LibraryStartupFailure ? "" : "\n\n请运行 npm run rebuild:electron 后重试。";
    dialog.showErrorBox("Reading Hub 无法启动", `${message}${support}`);
    if (!readerAuditMode) {
      // A visible read-only window may already own IPC and storage work.
      // Use the normal quit path so it cannot outlive a failed check.
      startupFailed = true;
      quitApplication();
      return;
    }
    app.exit(1);
  }).finally(() => {
    if (readerAuditMode) app.quit();
  });
}
