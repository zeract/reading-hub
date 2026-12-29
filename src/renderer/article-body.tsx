import { useEffect, useImperativeHandle, useLayoutEffect, useRef, type HTMLAttributes, type Ref } from "react";
import { articleDocumentHtml, type ArticleDocument } from "../shared/article-document";
import { renderReaderDiagrams } from "./reader-diagrams";

const LARGE_MARKUP_LENGTH = 256 * 1024;
const MAX_ESTIMATED_BLOCK_LENGTH = 4096;
const COMPLEX_CONTENT = [
  "a, button, [tabindex], img, picture, video, br, pre, div, p, ul, ol, dl, blockquote, figure, details, table",
  "[data-reader-equation], .katex-display, mjx-container[display=true]"
].join(", ");

// Restrict containment to leaf prose. Tables need intrinsic column widths,
// and media, controls, diagrams and display equations own their own geometry.
function deferOffscreenProse(body: HTMLDivElement) {
  for (const block of body.querySelectorAll<HTMLElement>("p, li")) {
    if (block.closest("table, figure, details, [tabindex]") || block.querySelector(COMPLEX_CONTENT)) continue;
    const text = block.textContent;
    if (!text || text.length > MAX_ESTIMATED_BLOCK_LENGTH) continue;
    // Estimate unwrapped width without forcing layout. The browser remembers
    // the measured height after first display, including inline math.
    let width = 0;
    for (const character of text) width += character.charCodeAt(0) < 128 ? .5 : 1;
    // MathML annotations repeat the author's TeX without taking visual space.
    for (const annotation of block.querySelectorAll("math annotation")) width -= (annotation.textContent?.length ?? 0) / 2;
    if (width <= 0) continue;
    block.style.setProperty("--reader-text-width", `${width}em`);
    block.dataset.readerProse = "";
  }
}

// KaTeX can wrap between terms, but a single term can exceed the column.
// Making all inline math scrollable changes its baseline, even when it fits.
function constrainInlineMath(body: HTMLDivElement) {
  const formulas = body.querySelectorAll<HTMLElement>(".katex:not([data-reader-equation] *, .katex-display *, table *, pre *)");
  if (!formulas.length) return;

  const deferred = body.querySelector("[data-reader-prose] .katex");
  let width = 0, font = "", frame = 0;
  const measure = () => {
    width = body.clientWidth;
    font = getComputedStyle(body).fontSize;
    if (!width) return;
    // Containment can keep an overflowing paragraph out of body.scrollWidth.
    // Avoid forcing layout for one that Chromium is still deferring.
    const overflow = body.scrollWidth > width + 1;
    const column = body.getBoundingClientRect();
    const changes: HTMLElement[] = [];
    for (const formula of formulas) {
      const scrolling = formula.hasAttribute("data-reader-inline-scroll");
      if (!scrolling && !overflow && !deferred) continue;
      if (deferred && formula.checkVisibility?.({ contentVisibilityAuto: true }) === false) continue;
      if (scrolling) {
        if (formula.scrollWidth <= formula.clientWidth + 1) changes.push(formula);
        continue;
      }
      const rect = formula.getBoundingClientRect();
      if (rect.width && (rect.right > column.right + 1 || rect.left < column.left - 1)) changes.push(formula);
    }
    for (const formula of changes) formula.toggleAttribute("data-reader-inline-scroll");
  };
  const schedule = () => { frame ||= requestAnimationFrame(() => { frame = 0; measure(); }); };
  measure();
  const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
    if (width !== body.clientWidth || font !== getComputedStyle(body).fontSize) schedule();
  });
  resize?.observe(body);
  body.ownerDocument.fonts?.addEventListener("loadingdone", measure);
  body.addEventListener("toggle", schedule, true);
  body.addEventListener("contentvisibilityautostatechange", schedule, true);
  return () => {
    resize?.disconnect();
    body.ownerDocument.fonts?.removeEventListener("loadingdone", measure);
    body.removeEventListener("toggle", schedule, true);
    body.removeEventListener("contentvisibilityautostatechange", schedule, true);
    if (frame) cancelAnimationFrame(frame);
  };
}

type BodyContent = {
  document?: ArticleDocument;
  html?: string;
  sourceUrl?: string;
};

/** Both language versions use this presentation boundary and reader media hooks. */
export function ArticleBody({ document, html = "", sourceUrl, bodyRef, ...props }: BodyContent & {
  bodyRef?: Ref<HTMLDivElement>;
} & Omit<HTMLAttributes<HTMLDivElement>, "children" | "dangerouslySetInnerHTML">) {
  const body = useRef<HTMLDivElement>(null);
  const committed = useRef<(BodyContent & { element: HTMLDivElement }) | null>(null);
  useLayoutEffect(() => {
    // StrictMode can replay this mount after the reader has bound image
    // observers. Replacing identical markup would detach their targets.
    const element = body.current!;
    const previous = committed.current;
    if (previous?.element === element && previous.document === document &&
        previous.html === html && previous.sourceUrl === sourceUrl) return;

    // Only the validated tree (or legacy sanitized HTML) survives the commit.
    // Keep the actual DOM complete for navigation, search and range selection.
    const markup = document ? articleDocumentHtml(document, true, sourceUrl) : html;
    element.innerHTML = markup;
    if (markup.length >= LARGE_MARKUP_LENGTH) deferOffscreenProse(element);
    committed.current = { element, document, html, sourceUrl };
  }, [document, html, sourceUrl]);
  useLayoutEffect(() => constrainInlineMath(body.current!), [document, html, sourceUrl]);
  useImperativeHandle(bodyRef, () => body.current!, []);
  useEffect(() => body.current ? renderReaderDiagrams(body.current) : undefined, [document, html, sourceUrl]);
  return <div {...props} ref={body} className="article-body" />;
}
