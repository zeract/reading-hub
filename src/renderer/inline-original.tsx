import { useLayoutEffect, useRef, useState } from "react";
import type { ReaderArticle } from "../shared/types";
import type { OriginalPageBounds } from "../shared/ipc";

export function InlineOriginal({ entryId, url, onClose, onSaved }: {
  entryId: string; url: string; onClose(): void; onSaved(article: ReaderArticle): void;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const request = useRef<string | undefined>(undefined);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useLayoutEffect(() => {
    const host = surface.current!;
    const id = request.current = crypto.randomUUID();
    const bounds = (): OriginalPageBounds => {
      const r = host.getBoundingClientRect();
      if (document.querySelector("dialog[open]") || document.hidden) return { x: 0, y: 0, width: 0, height: 0 };
      return { x: Math.max(0, Math.ceil(r.left)), y: Math.max(0, Math.ceil(r.top)),
        width: Math.floor(r.width), height: Math.floor(r.height) };
    };
    let previous = bounds();
    const update = () => {
      const next = bounds();
      if (next.x === previous.x && next.y === previous.y && next.width === previous.width && next.height === previous.height) return;
      previous = next;
      void window.reader.originalPage("position", entryId, id, next).catch(() => {
        if (request.current === id) setError("原网页位置更新失败，请返回后重开。");
      });
    };
    void window.reader.originalPage("open", entryId, id, previous).then(() => {
      if (request.current === id) setReady(true);
    }).catch(() => {
      if (request.current === id) setError("原网页无法打开，已保留本地内容。");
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
      void window.reader.originalPage("close", entryId, id).catch(() => undefined);
    };
  }, [entryId]);

  const save = async () => {
    const id = request.current;
    if (!id || saving) return;
    setSaving(true);
    setError("");
    try {
      const article = await window.reader.originalPage("save", entryId, id);
      if (id !== request.current) return;
      if (!article || article.entryId !== entryId) throw new Error();
      onSaved(article);
    } catch {
      if (id === request.current) setError("未保存。请确认当前页已显示完整原文，本地内容仍保留。");
    } finally {
      if (id === request.current) setSaving(false);
    }
  };

  return <section className="inline-original" aria-label="隔离原网页">
    <div className="inline-original-actions">
      <button type="button" className="action-button" onClick={onClose}>返回阅读器</button>
      <span title={url}>{new URL(url).hostname}</span>
      <button type="button" className="primary-action" disabled={!ready || saving} onClick={() => void save()}>{saving ? "保存中…" : "保存正文"}</button>
    </div>
    {error && <div role="status" className="inline-original-error">{error}</div>}
    <div ref={surface} className="inline-original-surface" />
  </section>;
}
