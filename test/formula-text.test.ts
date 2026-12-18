import { load } from "cheerio";
import { expect, it } from "vitest";
import { normalizeTeXText } from "../src/shared/tex";
import { articleDocumentHtml, articleDocumentText } from "../src/shared/article-document";
import { articleDocumentFromMarkdown } from "../src/main/article-document";
import { convertReaderContent } from "../src/main/reader-conversion";
import { ScientificMathRenderer } from "../src/main/mathjax-renderer";
import { renderAiTeX } from "../src/renderer/ai-math";

const entry = { id: "entry", sourceId: "source", url: "https://example.org/post", canonicalUrl: "https://example.org/post",
  title: "Fixture", contentHash: "hash", createdAt: 1, read: false, favorite: false };
const table = String.raw`\begin{array}{l|cc}\hline \text{试验组} & \begin{gathered}x_i \\ y_j\end{gathered} & \text{值} \\ \hline \text{trial_run_2} & 3 & \mathbf{4}\\ \hline\end{array}`;

it("escapes only literal underscores in explicit plain text arguments, once", () => {
  const tex = String.raw`a_i+\text {v_1\_2}+\texttt{key_id}+\text{中_文}`;
  const expected = String.raw`a_i+\text {v\_1\_2}+\texttt{key\_id}+\text{中\_文}`;
  expect(normalizeTeXText(tex)).toBe(expected);
  expect(normalizeTeXText(expected)).toBe(expected);
  for (const value of [
    String.raw`\text{cost $x_i$} + \text{a \(x_i\)} + \text{a \ensuremath{v_k}}`,
    String.raw`\text{not_closed_x`, String.raw`\\text{a_b}+\verb|\text{a_b}| % \text{a_b}`,
    String.raw`\textual{a_b}+\mathrm{x_i}+\mathbf{a_i}+\label{a_b}+\ref{a_b}`
  ]) expect(normalizeTeXText(value)).toBe(value);
});

it("renders an authored table without changing its TeX, math subscripts, or code", async () => {
  const html = '<p>Independent example with a table and code.</p><script type="math/tex; mode=display">' + table +
    '</script><pre><code>\\text{trial_run_2}</code></pre><span class="ztext-math" data-tex="q_i+\\text{test_set}"></span>';
  const result = await convertReaderContent({ kind:"feed", entry, html, url:entry.url }, new ScientificMathRenderer());
  expect(result?.article.formulaDiagnostics).toMatchObject({ rendered:2, displayRendered:1, fallback:0, dropped:0, formulaRenderPolicy:"standard" });
  const $ = load(articleDocumentHtml(result!.article.document!));
  expect($(".reader-equation__viewport mtable").first().children()).toHaveLength(2);
  expect($(".reader-equation__viewport mtable").first().children().first().children()).toHaveLength(3);
  expect($("msub")).toHaveLength(3);
  expect($("mtext").text()).toContain("trial_run_2");
  expect($("annotation").first().text()).toBe(table);
  expect($("pre code").text()).toBe("\\text{trial_run_2}");
});

it("uses the same text semantics with numbered MathJax SVG and keeps failures literal", async () => {
  const tex = String.raw`x_i + \text{test_set}\tag{4}`;
  const invalid = String.raw`\unknownCommandXYZ{\text{a_b}}`;
  const html = '<p>Independent example with a numbered formula.</p>' + [tex,invalid].map(value =>
    '<script type="math/tex; mode=display">' + value + '</script>').join("");
  const result = await convertReaderContent({ kind:"feed", entry, html, url:entry.url }, new ScientificMathRenderer());
  const $ = load(articleDocumentHtml(result!.article.document!));
  expect(result?.article.formulaDiagnostics).toMatchObject({ rendered:1, fallback:1, formulaRenderPolicy:"scientific-document" });
  expect($(".reader-equation--native-tags mjx-container").attr("data-reader-tex")).toBe(tex);
  expect($("mjx-container svg").length).toBeGreaterThan(0);
  expect($(".reader-math-source").text()).toBe(invalid);
});

it("renders text identifiers in AI answers and legacy Markdown without rewriting the asset", () => {
  const tex = String.raw`x_i+\text{trial_2}`;
  expect(load(renderAiTeX(tex, false).html!)("mtext").text()).toBe("trial_2");
  const doc = articleDocumentFromMarkdown("$" + tex + "$");
  expect(articleDocumentText(doc)).toBe(tex);
  expect(load(articleDocumentHtml(doc))("msub")).toHaveLength(1);
});
