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
  useImperativeHandle(bodyRef, () => body.current!, []);
  useEffect(() => body.current ? renderReaderDiagrams(body.current) : undefined, [document, html, sourceUrl]);
  return <div {...props} ref={body} className="article-body" />;
}
