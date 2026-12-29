import { validArticleDocument, type ArticleDocument, type ArticleNode, type AssetNode } from "../shared/article-document";
import { readerTeXInput } from "./reader-tex-layout";
import { mathCarrierSource } from "../shared/markdown-math";
import type { ReaderArticle } from "../shared/types";
import { throwIfAborted } from "./cancellation";
import { escapeHtml } from "./reader-html";

/** Old snapshots contain the literal fallback as a math asset. Reuse the
 * conversion worker only for independent expressions. A document-scoped
 * macro or label environment cannot be reconstructed from a lone asset. */
export async function restoreFormulaPresentation(
  article: ReaderArticle,
  render: (html: string) => Promise<ArticleDocument | undefined>,
  signal?: AbortSignal
): Promise<ReaderArticle> {
  throwIfAborted(signal);
  const { document, formulaDiagnostics: counts } = article;
  if (!document || !counts?.fallback || counts.formulaRenderPolicy !== "standard") return article;
  const candidates: { original: AssetNode; tex: string; displayMode: boolean }[] = [];
  function collect(node: ArticleNode): void {
    if (node.type === "element") node.children.forEach(collect);
    if (node.type !== "asset" || node.kind !== "math" || !node.tex) return;
    const { tag, attrs, children } = node.element;
    if (tag !== "code" || attrs.class !== (node.display ? "reader-math-source reader-math-source--block" : "reader-math-source")
      || children.length !== 1 || children[0].type !== "text" || children[0].text !== node.tex) return;
    const source = mathCarrierSource(node.tex, Boolean(node.display));
    if (source.tex !== node.tex || readerTeXInput(node.tex) !== node.tex) candidates.push({ original: node, ...source });
  }
  document.children.forEach(collect);
  if (!candidates.length || candidates.length > counts.fallback) return article;
  const carriers = candidates.map(({ original }) =>
    `<span data-reader-tex="${escapeHtml(original.tex!)}" data-display="${Boolean(original.display)}"></span>`
  ).join("");
  try {
    const batch = await render(carriers);
    throwIfAborted(signal);
    if (!batch || batch.children.length !== candidates.length) return article;
    const replacements = new Map<AssetNode, AssetNode>();
    let oldDisplays = 0, newDisplays = 0;
    batch.children.forEach((node, index) => {
      const { original, tex, displayMode } = candidates[index];
      if (node.type !== "asset" || node.kind !== "math" || node.tex !== tex
        || node.display !== displayMode || node.element.tag === "code") return;
      // Worker IDs belong to the fragment. Preserve the original asset and
      // its private presentation namespace without renumbering later prose.
      let next = 0;
      function rebase(child: ArticleNode): void {
        child.id = original.id + ".P" + ++next;
        if (child.type === "element") child.children.forEach(rebase);
      }
      rebase(node.element);
      // Source TeX and display flags are part of the saved rewrite fingerprint.
      // Only the presentation tree and its diagnostics may change here.
      replacements.set(original, { ...original, element: node.element });
      if (original.display) oldDisplays++;
      if (displayMode) newDisplays++;
    });
    const repaired = replacements.size;
    if (!repaired || oldDisplays > counts.displayFallback || repaired - oldDisplays > counts.fallback - counts.displayFallback) return article;
    function replace(node: ArticleNode): ArticleNode {
      if (node.type === "asset") return replacements.get(node) ?? node;
      if (node.type !== "element") return node;
      const children = node.children.map(replace);
      return children.some((child, i) => child !== node.children[i]) ? { ...node, children } : node;
    }
    const result = { ...document, children: document.children.map(replace) };
    if (!validArticleDocument(result)) return article;
    return { ...article, contentHtml: "", document: result, formulaDiagnostics: { ...counts,
      rendered: counts.rendered + repaired, fallback: counts.fallback - repaired,
      display: counts.display + newDisplays - oldDisplays,
      displayRendered: counts.displayRendered + newDisplays, displayFallback: counts.displayFallback - oldDisplays } };
  } catch {
    throwIfAborted(signal);
    return article;
  }
}
