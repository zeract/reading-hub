import type { WebContents } from "electron";
import { assertPublicUrl } from "../shared/url";
import { CREDENTIAL_INPUTS } from "./reader-conversion-errors";
import { formatByteLimit } from "./byte-limit";
import { awaitWithAbort, throwIfAborted, withRequestTimeout } from "./cancellation";

const DEFAULT_DOCUMENT_MAX_BYTES = 8_000_000;
// Separate from the page's world (0), Electron's preload world (999), and
// the range reserved for Chrome extensions. No application APIs are exposed.
const DOCUMENT_WORLD_ID = 1001;

export interface PageRenderOptions {
  signal?: AbortSignal;
  /** Upper bound for HTML transferred out of the isolated renderer. */
  maxBytes?: number;
  /** Replacing local content requires a full HTML document. */
  requireArticlePage?: boolean;
  /** A user-selected tab can be presented in place when it needs input. */
  detectInteraction?: boolean;
}

export interface RenderedPage {
  /** Actual loaded address; relative URLs belong to this document. */
  url: string;
  html: string;
}

/** Signals an actionable page without transferring form contents to the host. */
export class RenderedPageInteractionError extends Error {}

export class RenderedPageTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`浏览器渲染后的页面仍超过 ${formatByteLimit(maxBytes)}，已停止提取。`);
    this.name = "RenderedPageTooLargeError";
  }
}

export class RenderedPageHttpError extends Error {
  constructor(readonly status: number) {
    super(`页面请求失败（HTTP ${status}），无法读取正文。`);
    this.name = "RenderedPageHttpError";
  }
}

export interface RenderedPageCapture {
  read(options?: PageRenderOptions): Promise<RenderedPage>;
  dispose(): void;
}

/** Observe before navigation: loadURL resolving only proves loading finished,
 * not that the server returned an article. Only main-frame responses count;
 * an image or iframe failure must not invalidate a successful document. */
export function observeRenderedPage(contents: Pick<WebContents, "on" | "removeListener" | "executeJavaScriptInIsolatedWorld">): RenderedPageCapture {
  let status: number | undefined;
  let revision = 0;
  const onNavigation = (_event: Electron.Event, _url: string, responseCode: number) => {
    status = responseCode;
    revision += 1;
  };
  contents.on("did-navigate", onNavigation);
  const assertSuccess = () => {
    if (status === undefined || !Number.isInteger(status) || status < 100) {
      throw new Error("未能确认页面的 HTTP 响应，已停止提取。");
    }
    if (status < 200 || status >= 300) throw new RenderedPageHttpError(status);
  };
  return {
    async read(options) {
      throwIfAborted(options?.signal);
      assertSuccess();
      if (options?.requireArticlePage && status !== 200) throw new Error("当前响应不是完整网页。");
      const capturedRevision = revision;
      const page = await readRenderedPage(contents, options);
      // Even a reload to the same URL is a different document. Its HTTP status
      // must not be paired with a snapshot captured before it committed.
      assertSuccess();
      if (capturedRevision !== revision) throw new Error("页面在读取过程中发生跳转，请重试。");
      return page;
    },
    dispose() { contents.removeListener("did-navigate", onNavigation); }
  };
}

/** Capture a bounded DOM using built-ins that page JavaScript cannot replace.
 * The caller owns navigation, access policy and destruction of its window. */
export async function readRenderedPage(contents: Pick<WebContents, "executeJavaScriptInIsolatedWorld">, options?: PageRenderOptions): Promise<RenderedPage> {
  throwIfAborted(options?.signal);
  const requestedLimit = options?.maxBytes;
  const maxBytes = requestedLimit !== undefined && Number.isFinite(requestedLimit) && requestedLimit > 0
    ? Math.floor(requestedLimit) : DEFAULT_DOCUMENT_MAX_BYTES;
  const request = withRequestTimeout(options?.signal, 5_000, "页面内容读取超时，请重试。");
  try {
    const snapshot: unknown = await awaitWithAbort(contents.executeJavaScriptInIsolatedWorld(DOCUMENT_WORLD_ID, [{ code: `(() => {
      if (${Boolean(options?.requireArticlePage)}) {
        if (!["text/html", "application/xhtml+xml"].includes(document.contentType)) return false;
        if (!${Boolean(options?.detectInteraction)}) {
          if (document.querySelector(${JSON.stringify(CREDENTIAL_INPUTS)})) return false;
        } else {
          const credentials = document.querySelectorAll(${JSON.stringify(CREDENTIAL_INPUTS)});
          const actionable = el => !el.disabled && !el.closest('[hidden], [inert], [aria-hidden="true"]')
            && el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
            && el.getClientRects().length > 0;
          for (const input of credentials) if (actionable(input)) return "interaction";
          if (credentials.length) return false;
          const controls = document.querySelectorAll(':is(dialog:modal, [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]) :is(button, input:not([type="hidden"]), [role="button"])');
          for (const control of controls) if (actionable(control)) return "interaction";
        }
      }
      const html = document.documentElement ? document.documentElement.outerHTML : "";
      return new Blob([html]).size <= ${maxBytes} ? { html, url: document.URL } : null;
    })()` }]), request.signal);
    throwIfAborted(request.signal);
    if (snapshot === "interaction") throw new RenderedPageInteractionError("当前网页需要人工确认。");
    if (snapshot === false) throw new Error("当前网页无法保存为公开正文。");
    if (snapshot === null) throw new RenderedPageTooLargeError(maxBytes);
    if (typeof snapshot !== "object" || !snapshot || Array.isArray(snapshot)
      || !("html" in snapshot) || typeof snapshot.html !== "string"
      || !("url" in snapshot) || typeof snapshot.url !== "string") throw new Error("页面内容读取失败，请重试。");
    // Defense at the host boundary as well. The isolated-world check keeps
    // normal oversized DOMs from crossing IPC in the first place.
    if (Buffer.byteLength(snapshot.html, "utf8") > maxBytes) throw new RenderedPageTooLargeError(maxBytes);
    // URL and HTML were read synchronously in the same isolated script. A later
    // history/fragment update must not change the base of the returned HTML.
    return { html: snapshot.html, url: assertPublicUrl(snapshot.url).toString() };
  } finally {
    request.dispose();
  }
}
