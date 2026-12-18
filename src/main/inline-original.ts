import { BrowserWindow, WebContentsView, type WebContents } from "electron";
import { assertPublicUrl } from "../shared/url";
import { readerPresentation } from "../shared/reader-presentation";
import type { Entry, ReaderArticle } from "../shared/types";
import type { OriginalPageBounds } from "../shared/ipc";
import { observeAccessChallenges } from "./access-challenge";
import type { ArticleLibrary } from "./article-library";
import { awaitWithAbort, combineAbortSignals, delayWithAbort, throwIfAborted, withRequestTimeout } from "./cancellation";
import { guardMainFrameNavigation } from "./navigation-policy";
import { configureChromiumSession } from "./network";
import { RenderSessionPool } from "./render-session-pool";
import { observeRenderedPage } from "./rendered-document";
import type { RobotsPolicy } from "./robots";

type Panel = {
  id: string; entry: Entry; owner: WebContents; parent: BrowserWindow;
  bounds: OriginalPageBounds; close(): void;
  view?: WebContentsView; cancelImport(): void;
};

export function originalBounds(value: unknown): OriginalPageBounds {
  const rect = value as OriginalPageBounds;
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 32768)) {
    throw new Error("原网页显示范围无效。");
  }
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

function position(panel: Panel) {
  if (!panel.view || panel.parent.isDestroyed()) return;
  const { width, height } = panel.parent.getContentBounds();
  const scale = panel.owner.getZoomFactor();
  const r = panel.bounds;
  const x = Math.ceil(r.x * scale), y = Math.ceil(r.y * scale);
  const w = Math.min(width - x, Math.floor(r.width * scale));
  const h = Math.min(height - y, Math.floor(r.height * scale));
  const visible = y >= 40 && w > 0 && h > 0;
  if (!visible) panel.cancelImport();
  panel.view.setVisible(visible);
  if (visible) panel.view.setBounds({ x, y, width: w, height: h });
}

/** Navigate exactly once on the user's behalf. Observe only the main frame.
 * Never inspect a denied document or initiate a follow-up navigation. */
async function loadVisibleArticle(contents: WebContents, url: string, signal: AbortSignal) {
  const timeout = withRequestTimeout(signal, 25_000, "原网页打开超时。");
  let committed = false;
  let eligible = false;
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const loaded = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
  const onCommit = (_event: Electron.Event, current: string, status: number) => {
    committed = true;
    eligible = status === 200 && current === url;
  };
  const onLoad = () => { if (eligible && contents.getURL() === url) finish(); };
  contents.on("did-navigate", onCommit);
  contents.on("did-finish-load", onLoad);
  try {
    // A page can navigate again before its original loadURL promise settles.
    void contents.loadURL(url).catch(() => {
      if (!committed) fail(new Error("无法打开原网页。"));
    });
    await awaitWithAbort(loaded, timeout.signal);
  } finally {
    timeout.dispose();
    contents.removeListener("did-navigate", onCommit);
    contents.removeListener("did-finish-load", onLoad);
  }
}

/** Visible, user-opened browser surface. No user profile or preload. */
export class InlineOriginalPages {
  private readonly sessions = new RenderSessionPool(1, 1);
  private current?: Panel;

  constructor(private readonly articles: ArticleLibrary, private readonly robots: RobotsPolicy) {}

  async open(owner: WebContents, id: string, entry: Entry, bounds: OriginalPageBounds): Promise<ReaderArticle | undefined> {
    const parent = BrowserWindow.fromWebContents(owner);
    if (!parent || parent.webContents !== owner || parent.isDestroyed()) throw new Error("阅读窗口已关闭。");
    const target = assertPublicUrl(entry.url);
    if (target.protocol !== "https:") throw new Error("原网页需要公开 HTTPS 地址。");
    const url = target.href;
    if (this.current && this.current.owner !== owner) throw new Error("已有原网页正在打开。");
    this.current?.close();
    const controller = new AbortController();
    const { signal } = controller;
    const importController = new AbortController();
    let dispose: (() => void) | undefined;
    const close = () => {
      if (signal.aborted) return;
      controller.abort();
      if (this.current === panel) this.current = undefined;
      owner.removeListener("render-process-gone", close);
      owner.removeListener("destroyed", close);
      owner.removeListener("did-start-navigation", close);
      if (panel.view && !parent.isDestroyed()) parent.contentView.removeChildView(panel.view);
      dispose?.();
    };
    const panel: Panel = { id, owner, entry, parent, bounds, close, cancelImport: () => importController.abort() };
    this.current = panel;
    owner.once("render-process-gone", close);
    owner.once("destroyed", close);
    owner.once("did-start-navigation", close);
    try {
      const version = await this.articles.visibleOriginalVersion(entry);
      throwIfAborted(signal);
      if (!version) throw new Error("文章状态已更新，请重新打开文章。");
      await this.robots.assertAllowed(url, { signal });
      const lease = await this.sessions.acquire(signal);
      const isolated = lease.session;
      let removeChallenge: (() => void) | undefined;
      const denyDownload = (event: Electron.Event) => event.preventDefault();
      dispose = () => {
        const contents = panel.view?.webContents;
        const destroyed = new Promise<void>(resolve => {
          if (!contents || contents.isDestroyed()) return resolve();
          contents.once("destroyed", () => resolve());
          contents.close({ waitForBeforeUnload: false });
        }).then(() => {
          removeChallenge?.();
          isolated.webRequest.onBeforeRequest(null);
          isolated.removeListener("will-download", denyDownload);
        });
        void lease.release(destroyed).catch(() => console.warn("隔离原网页会话清理失败，已停止复用。"));
      };
      if (signal.aborted) { dispose(); return; }
      await awaitWithAbort(configureChromiumSession(isolated), signal);
      throwIfAborted(signal);
      isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      isolated.setPermissionCheckHandler(() => false);
      isolated.on("will-download", denyDownload);
      isolated.webRequest.onBeforeRequest((details, callback) => {
        try {
          const target = assertPublicUrl(details.url);
          const main = details.resourceType === "mainFrame";
          callback({ cancel: signal.aborted || target.protocol !== "https:" || details.method !== "GET" || (main && target.href !== url) || details.resourceType === "subFrame" });
        } catch { callback({ cancel: true }); }
      });
      removeChallenge = observeAccessChallenges(isolated.webRequest, panel.cancelImport);
      const view = panel.view = new WebContentsView({ webPreferences: {
        session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
        webviewTag: false, spellcheck: false, disableDialogs: true
      } });
      const contents = view.webContents;
      contents.once("render-process-gone", close);
      contents.setWindowOpenHandler(() => ({ action: "deny" }));
      contents.on("login", (event, _details, _authInfo, callback) => {
        event.preventDefault();
        callback();
      });
      contents.on("will-attach-webview", event => event.preventDefault());
      contents.on("will-prevent-unload", event => event.preventDefault());
      guardMainFrameNavigation(contents, target => target === url);
      parent.contentView.addChildView(view);
      position(panel);
      if (!view.getVisible() || !parent.isVisible()) throw new Error("请在可见的阅读窗口打开原网页。");

      const capture = observeRenderedPage(contents);
      const lifetime = combineAbortSignals(signal, importController.signal);
      const active = lifetime.signal!;
      parent.once("hide", panel.cancelImport);
      parent.once("minimize", panel.cancelImport);
      try {
        await loadVisibleArticle(contents, url, active);
        throwIfAborted(active);
        // Any subsequent navigation invalidates the document, including
        // during conversion. Do not let a late result replace another page.
        contents.once("did-start-navigation", panel.cancelImport);
        contents.once("did-navigate-in-page", panel.cancelImport);
        await delayWithAbort(800, active);
        await this.robots.assertAllowed(url, { signal: active });
        throwIfAborted(active);
        if (!view.getVisible() || !parent.isVisible() || contents.isDestroyed() ||
            contents.isLoadingMainFrame() || contents.getURL() !== url) return;
        const page = await capture.read({ signal: active, requireArticlePage: true });
        throwIfAborted(active);
        if (page.url !== url) return;
        const article = await this.articles.saveVisibleOriginal(entry, version, page, active);
        throwIfAborted(active);
        close();
        return readerPresentation(article);
      } catch {
        // The site can still be read in place if it cannot be imported.
        if (!signal.aborted && !contents.isDestroyed() && !contents.getURL()) close();
        return;
      } finally {
        contents.removeListener("did-start-navigation", panel.cancelImport);
        contents.removeListener("did-navigate-in-page", panel.cancelImport);
        parent.removeListener("hide", panel.cancelImport);
        parent.removeListener("minimize", panel.cancelImport);
        lifetime.dispose();
        capture.dispose();
      }
    } catch (error) {
      if (signal.aborted) return;
      close();
      throw error;
    }
  }

  action(owner: WebContents, id: string, entryId: string, action: unknown, rect?: unknown): void {
    if (action !== "position" && action !== "close") throw new Error("无效的原网页操作。");
    const panel = this.current;
    if (!panel || owner !== panel.owner || id !== panel.id || entryId !== panel.entry.id) return;
    if (action === "close") { panel.close(); return; }
    panel.bounds = originalBounds(rect);
    position(panel);
  }

  close() { this.current?.close(); }
  shutdown() { this.close(); return this.sessions.close(); }
}
