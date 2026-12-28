import { useLayoutEffect, useRef, type RefObject } from "react";
import type { RewriteResult } from "../shared/rewrite";
import type { Entry, ReaderArticle } from "../shared/types";

type Anchor = { path: number[]; block: string; offset: number };
export type VisitReference = (target: HTMLElement) => () => void;
const prefix = "reading-hub.reading-progress.v1.";
const maxDepth = 64;
const fallback = new Map<string, Anchor | null>();

// Opaque local lookup keys. Never copy an article URL, text or markup into
// browser storage. The block check also guards against a changed document.
function token(input: string): string {
  let a = 2166136261, b = 5381;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619);
    b = Math.imul(b, 33) ^ c;
  }
  return (a >>> 0).toString(36) + "-" + (b >>> 0).toString(36);
}

function readPosition(key: string): Anchor | undefined {
  if (fallback.has(key)) return fallback.get(key) ?? undefined;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw || raw.length > 1024) return;
    const value: Anchor = JSON.parse(raw);
    if (Array.isArray(value.path) && value.path.length <= maxDepth &&
        value.path.every(i => Number.isSafeInteger(i) && i >= 0) && typeof value.block === "string" &&
        Number.isFinite(value.offset) && value.offset >= -10000 && value.offset <= 1) return value;
  } catch { /* Corrupt or unavailable preferences cannot prevent reading. */ }
}

function savePosition(key: string, position: Anchor | undefined) {
  try {
    if (position) window.localStorage.setItem(key, JSON.stringify(position));
    else window.localStorage.removeItem(key);
    fallback.delete(key);
  } catch {
    // Keep recent moves usable in this session even if the profile is full.
    fallback.set(key, position ?? null);
    if (fallback.size > 64) fallback.delete(fallback.keys().next().value!);
  }
}

function blockToken(element: Element): string {
  // Look only at a short prefix of this block, even when the legacy document
  // consists of one large text node. No layout of offscreen paragraphs.
  const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let sample = element.tagName;
  for (let i = 0; i < 6 && sample.length < 200; i++) {
    const node = text.nextNode();
    if (!node) break;
    sample += node.nodeValue?.slice(0, 200);
  }
  return token(sample);
}

function locate(body: HTMLElement, saved: Anchor): Element | undefined {
  let node: Element = body;
  for (const index of saved.path) {
    const next = node.children.item(index);
    if (!next) return;
    node = next;
  }
  if (blockToken(node) === saved.block) return node;
}

function identify(body: HTMLElement, block: Element): Anchor | undefined {
  const path: number[] = [];
  for (let node = block; node !== body;) {
    const parent = node.parentElement;
    if (!parent || path.length === maxDepth) return;
    path.unshift(Array.prototype.indexOf.call(parent.children, node));
    node = parent;
  }
  return { path, block: blockToken(block), offset: 0 };
}

function visibleBlock(body: HTMLElement, port: DOMRect): Element {
  // Hit-test inside the reading column. Probe past a possible paragraph
  // margin instead of measuring every block on each scroll.
  const x = port.left + port.width / 2;
  let container: Element = body;
  for (const delta of [1, 20, 48]) {
    const hit = document.elementFromPoint?.(x, port.top + delta);
    if (!hit || !body.contains(hit)) continue;
    const block = hit.closest("p,h1,h2,h3,h4,h5,h6,li,pre,tr,dt,dd,figcaption,summary,figure,blockquote,img,video");
    if (block && body.contains(block)) return block;
    container = hit.closest("div") ?? body;
  }
  return container;
}

/** The rendered body is common to source documents, language variants,
 * rewrites and legacy HTML. Anchor to a block and a fraction of its height.
 * Negative offsets represent the small gap just above the next block. */
function trackPosition(key: string, body: HTMLElement, scroll: HTMLElement, onRestore: (top: number) => void,
  visit: RefObject<VisitReference | null>) {
  let position = readPosition(key);
  let saved = position;
  let block = position && locate(body, position);
  let lastTop = 0;
  let dirty = false;
  let timer: number | undefined;

  function restore() {
    if (!scroll.clientHeight || scroll.hidden || !body.isConnected || !position) return;
    // An ArticleBody layout effect can remount the same sanitized markup.
    if (!block || !body.contains(block)) block = locate(body, position);
    if (!block) return;
    const box = block.getBoundingClientRect();
    if (!box.height && !block.hasAttribute("data-reader-target")) return;
    const delta = position.offset < 0 ? position.offset : position.offset * box.height;
    const shift = box.top - scroll.getBoundingClientRect().top + delta;
    if (Math.abs(shift) > 0.5) {
      scroll.scrollTop += shift;
      onRestore(scroll.scrollTop);
    }
    lastTop = scroll.scrollTop;
  }
  function flush() {
    window.clearTimeout(timer);
    timer = undefined;
    if (!dirty) return;
    dirty = false;
    saved = position;
    savePosition(key, saved);
  }
  function capture() {
    if (!scroll.clientHeight || scroll.hidden || !body.isConnected || lastTop === scroll.scrollTop) return;
    lastTop = scroll.scrollTop;
    if (lastTop <= 0) {
      block = undefined;
      position = undefined;
      dirty = true;
      flush();
      return;
    }
    const port = scroll.getBoundingClientRect();
    const next = visibleBlock(body, port);
    const box = next.getBoundingClientRect();
    if (!box.height) return;
    if (next !== block) {
      position = identify(body, next);
      block = next;
    }
    if (!position) return;
    const inside = port.top - box.top;
    position.offset = inside < 0 ? inside : Math.min(1, inside / box.height);
    dirty = true;
    timer ??= window.setTimeout(flush, 200);
  }

  // A reference jump is temporary. Preserve the reading anchor on disk and
  // reflow the destination with the same observer as an ordinary paragraph.
  // Actual scrolling after a jump still records a new reading position.
  visit.current = target => {
    capture();
    flush();
    const origin = { block, position, saved, top: scroll.scrollTop };
    block = target;
    position = identify(body, target);
    if (position) position.offset = -24;
    restore();
    return () => {
      block = origin.block;
      position = origin.position;
      if (position && block && body.contains(block)) restore();
      else {
        scroll.scrollTop = origin.top;
        lastTop = scroll.scrollTop;
      }
      // Nested jumps may return to another transient location.
      dirty = false;
      flush();
      if (saved !== origin.saved) {
        saved = origin.saved;
        savePosition(key, saved);
      }
    };
  };

  if (!block) scroll.scrollTop = 0;
  else restore();
  const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(restore);
  resize?.observe(scroll);
  resize?.observe(body.closest("article") ?? body);
  scroll.addEventListener("scroll", capture, { passive: true });
  scroll.addEventListener("scrollend", flush);
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", flush);
  return () => {
    visit.current = null;
    resize?.disconnect();
    scroll.removeEventListener("scroll", capture);
    scroll.removeEventListener("scrollend", flush);
    window.removeEventListener("pagehide", flush);
    document.removeEventListener("visibilitychange", flush);
    flush();
  };
}

export function useReadingProgress(bodyRef: RefObject<HTMLElement | null>, entry: Entry,
  original: ReaderArticle | undefined, rewrite: RewriteResult | undefined, onRestore: (top: number) => void) {
  const { id, createdAt } = entry;
  const visit = useRef<VisitReference | null>(null);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const scroll = body?.closest<HTMLElement>(".reader-scroll");
    if (!body || !scroll || scroll.hidden) return;
    const variant = rewrite ? ["rewrite", rewrite.sourceHash, rewrite.createdAt]
      : original?.entryId === id && (original.document || original.contentHtml)
        ? ["source", original.url, original.activeLanguage, original.contentMode ?? "article"] : undefined;
    if (!variant) return;
    return trackPosition(prefix + token(JSON.stringify([id, createdAt, ...variant])), body, scroll, onRestore, visit);
  }, [bodyRef, id, createdAt, original, rewrite, onRestore]);
  return visit;
}
