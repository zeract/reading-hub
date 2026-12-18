import { useLayoutEffect, useRef } from "react";
import type { ReaderArticle } from "../shared/types";
import type { OriginalPageBounds } from "../shared/ipc";

export function InlineOriginal({ entryId, url, interactive, onInteraction, onClose, onSaved }: {
  entryId: string; url: string; interactive: boolean; onInteraction(): void; onClose(error?: string): void; onSaved(article: ReaderArticle): void;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const request = useRef<string | undefined>(undefined);
  const interaction = useRef(onInteraction);
  interaction.current = onInteraction;
  const saved = useRef(onSaved);
  saved.current = onSaved;
  useLayoutEffect(() => {
    const host = surface.current!;
    const id = request.current = crypto.randomUUID();
    const bounds = (): OriginalPageBounds => {
      const r = host.getBoundingClientRect();
      if (document.querySelector("dialog[open]") || document.hidden) return { x: 0, y: 0, width: 0, height: 0 };
      return { x: Math.max(0, Math.ceil(r.left)), y: Math.max(0, Math.ceil(r.top)),
        width: Math.floor(r.width), height: Math.floor(r.height) };
    };
    let opened = false;
    let previous = bounds();
    const update = () => {
      const next = bounds();
      if (next.x === previous.x && next.y === previous.y && next.width === previous.width && next.height === previous.height) return;
      previous = next;
      if (!opened) return;
      void window.reader.originalPage("position", entryId, id, next).catch(() => {
        if (request.current === id) close.current("原网页位置更新失败，已保留本地内容。");
      });
    };
    // A superseded mount (including StrictMode's effect replay) must not
    // initiate a second native navigation for the same activation.
    queueMicrotask(() => {
      if (request.current !== id) return;
      if (document.hidden || document.querySelector("dialog[open]")) return close.current();
      opened = true;
      void window.reader.originalPage("open", entryId, id, previous).then(article => {
        if (request.current !== id) return;
        if (article === "interaction") interaction.current();
        else if (article?.entryId === entryId) saved.current(article);
        else close.current("未能取得完整正文，已保留本地内容。");
      }).catch(() => {
        if (request.current === id) close.current("原网页无法打开，已保留本地内容。");
      });
    });
    const resize = new ResizeObserver(update);
    resize.observe(host);
    const onVisibility = () => { if (document.hidden) close.current(); else update(); };
    const dialogs = new MutationObserver(update);
    dialogs.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] });
    window.addEventListener("resize", update);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      request.current = undefined;
      resize.disconnect();
      dialogs.disconnect();
      window.removeEventListener("resize", update);
      document.removeEventListener("visibilitychange", onVisibility);
      if (opened) void window.reader.originalPage("close", entryId, id).catch(() => undefined);
    };
  }, [entryId]);

  return <section className="inline-original" aria-label="隔离原网页" aria-hidden={!interactive} inert={!interactive}>
    <div className="inline-original-actions">
      <button type="button" className="action-button" onClick={() => onClose()}>返回阅读器</button>
      <span title={url}>{new URL(url).hostname}</span>
    </div>
    <div ref={surface} className="inline-original-surface" />
  </section>;
}
