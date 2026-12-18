import type { ArticleDocument, ArticleNode } from "../shared/article-document";
import { articleDocumentText } from "../shared/article-document";
import { sameCanonicalUrl } from "./reader-language-variants";
import { isRewriteCardAction } from "./rewrite-cards";

/** Only an explicit continuation at the end, linking back to this item.
 * Never infer truncation from length, punctuation in prose or related cards. */
export function feedDocumentMode(document: ArticleDocument, url: string): "feed_body" | "feed_excerpt" {
  let nodes: ArticleNode[] = document.children;
  while (nodes.length) {
    let index = nodes.length - 1;
    let tail = nodes[index];
    while (tail?.type === "text" && !tail.text.trim()) tail = nodes[--index];
    if (tail?.type !== "element") break;
    if (tail.tag === "a") {
      if (!tail.attrs.href || !sameCanonicalUrl(tail.attrs.href, url)) break;
      const label = articleDocumentText({ ...document, children: [tail] });
      if (/^\[(?:\.{3}|…)\]$/.test(label) || isRewriteCardAction(label)) return "feed_excerpt";
      break;
    }
    if (!["div", "p", "span", "strong", "em"].includes(tail.tag)) break;
    nodes = tail.children;
  }
  return "feed_body";
}
