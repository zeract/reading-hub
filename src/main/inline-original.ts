import { BrowserWindow, WebContentsView, type WebContents } from "electron";
import { assertPublicUrl } from "../shared/url";
import { readerPresentation } from "../shared/reader-presentation";
import type { Entry, ReaderArticle } from "../shared/types";
import type { OriginalPageBounds } from "../shared/ipc";
import { observeAccessChallenges } from "./access-challenge";
import type { ArticleLibrary } from "./article-library";
import { awaitWithAbort, throwIfAborted, withRequestTimeout } from "./cancellation";
import { guardMainFrameNavigation } from "./navigation-policy";
import { configureChromiumSession } from "./network";
import { RenderSessionPool } from "./render-session-pool";
import { observeRenderedPage, type RenderedPageCapture } from "./rendered-document";
import type { RobotsPolicy } from "./robots";

type Panel = {
  id: string; entry: Entry; owner: WebContents; parent: BrowserWindow;
  controller: AbortController; bounds: OriginalPageBounds; close(): void;
  view?: WebContentsView; capture?: RenderedPageCapture; version?: string;
  saving: boolean; blocked: boolean;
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
  panel.view.setVisible(visible);
  if (visible) panel.view.setBounds({ x, y, width: w, height: h });
}

/** A visible, user-opened browser surface. No user profile, preload, or
 * connection to the background renderer. Only a separate Save can read it. */
export class InlineOriginalPages {
  private readonly sessions = new RenderSessionPool(1, 1);
  private current?: Panel;

  constructor(private readonly articles: ArticleLibrary, private readonly robots: RobotsPolicy) {}

  async open(owner: WebContents, id: string, entry: Entry, bounds: OriginalPageBounds) {
    const parent = BrowserWindow.fromWebContents(owner);
    if (!parent || parent.webContents !== owner || parent.isDestroyed()) throw new Error("阅读窗口已关闭。");
    const target = assertPublicUrl(entry.url);
    if (target.protocol !== "https:") throw new Error("原网页需要公开 HTTPS 地址。");
    const url = target.href;
    if (this.current && this.current.owner !== owner) throw new Error("已有原网页正在打开。");
    this.current?.close();
    const controller = new AbortController();
    const { signal } = controller;
    let dispose: (() => void) | undefined;
    const close = () => {
      if (signal.aborted) return;
      controller.abort();
      if (this.current === panel) this.current = undefined;
      owner.removeListener("render-process-gone", close);
      owner.removeListener("destroyed", close);
      owner.removeListener("did-start-navigation", close);
      panel.capture?.dispose();
      if (panel.view) {
        if (!parent.isDestroyed()) parent.contentView.removeChildView(panel.view);
        const contents = panel.view.webContents;
        if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
      }
      dispose?.();
    };
    const panel: Panel = { id, owner, entry, parent, controller, bounds, close, saving: false, blocked: false };
    this.current = panel;
    owner.once("render-process-gone", close);
    owner.once("destroyed", close);
    owner.once("did-start-navigation", close);
    try {
      panel.version = await this.articles.visibleOriginalVersion(entry);
      throwIfAborted(signal);
      if (!panel.version) throw new Error("文章状态已更新，请重新打开文章。");
      await this.robots.assertAllowed(url, { signal });
      const lease = await this.sessions.acquire(signal);
      const isolated = lease.session;
      let removeChallenge: (() => void) | undefined;
      const denyDownload = (event: Electron.Event) => event.preventDefault();
      dispose = () => {
        removeChallenge?.();
        isolated.webRequest.onBeforeRequest(null);
        isolated.removeListener("will-download", denyDownload);
        void lease.release().catch(() => console.warn("隔离原网页会话清理失败，已停止复用。"));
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
      removeChallenge = observeAccessChallenges(isolated.webRequest, () => { panel.blocked = true; });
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
      panel.capture = observeRenderedPage(contents);
      parent.contentView.addChildView(view);
      position(panel);
      // Normal visible navigation only. Never reload, interpret a refusal,
      // or take a snapshot in response to a navigation event.
      if (!view.getVisible() || !parent.isVisible()) throw new Error("请在可见的阅读窗口打开原网页。");
      const navigation = withRequestTimeout(signal, 25_000, "原网页打开超时。");
      try {
        // A committed document may navigate again before loadURL settles.
        const committed = new Promise<void>(resolve => contents.once("did-navigate", () => resolve()));
        await awaitWithAbort(Promise.race([committed, contents.loadURL(url)]), navigation.signal);
      } catch {
        if (!signal.aborted) throw new Error("无法打开原网页。");
      } finally { navigation.dispose(); }
    } catch (error) {
      if (signal.aborted) return;
      close();
      throw error;
    }
  }

  async action(owner: WebContents, id: string, entryId: string, action: unknown, rect?: unknown): Promise<ReaderArticle | undefined> {
    const panel = this.current;
    if (!panel || owner !== panel.owner || id !== panel.id || entryId !== panel.entry.id) {
      if (action === "close" || action === "position") return;
      throw new Error("原网页已关闭。");
    }
    if (action === "close") { panel.close(); return; }
    if (action === "position") { panel.bounds = originalBounds(rect); position(panel); return; }
    if (action !== "save" || panel.saving || !panel.capture || !panel.view || !panel.version) throw new Error("当前无法保存原网页。");
    const contents = panel.view.webContents;
    const signal = panel.controller.signal;
    const url = assertPublicUrl(panel.entry.url).href;
    panel.saving = true;
    try {
      await this.robots.assertAllowed(url, { signal });
      throwIfAborted(signal);
      if (panel.blocked || contents.isDestroyed() || contents.isLoadingMainFrame() || contents.getURL() !== url || !panel.parent.isVisible() || !panel.view.getVisible()) {
        throw new Error("请在目标文章正常打开后保存。");
      }
      const page = await panel.capture.read({ signal, requireArticlePage: true });
      throwIfAborted(signal);
      if (page.url !== url || panel.blocked) throw new Error("当前页面与原文不匹配。");
      const article = await this.articles.saveVisibleOriginal(panel.entry, panel.version, page, signal);
      throwIfAborted(signal);
      panel.close();
      return readerPresentation(article);
    } finally { panel.saving = false; }
  }

  close() { this.current?.close(); }
  shutdown() { this.close(); return this.sessions.close(); }
}
