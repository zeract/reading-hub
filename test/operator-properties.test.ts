import { load } from "cheerio";
import { beforeAll, expect, it } from "vitest";
import { ScientificMathRenderer } from "../src/main/mathjax-renderer";
import { extractReaderArticle, extractReaderArticleAsync } from "../src/main/reader-extraction";
import type { Entry } from "../src/shared/types";

const math = new ScientificMathRenderer();
beforeAll(() => math.ready());
const url = "https://example.org/paper";
const entry = { id: "paper", url, title: "Notes" } as Entry;
const formula = (tex: string, display = false) =>
  `<script type="math/tex${display ? "; mode=display" : ""}">${tex}</script>`;
const page = (body: string) => `<div data-permalink-context="${url}"><p>${"Authored article text. ".repeat(18)}</p>
  ${formula("\\newcommand{\\score}{z}")}${body}</div>`;
// Comparing glyph references ignores MathJax's per-render ID counter.
function glyphs(html: string) {
  const $ = load(html);
  return $("use").toArray().map(node => $(node).attr("href")!.replace(/^#MJX-\d+-/, ""));
}

// 2378035. A local recovery must handle repeated calls without registering a macro.
it.each([false, true])("recovers a repeated undefined function in scientific documents (display %s)", async display => {
  for (const name of ["Var", "customScore", "Frob"]) {
    for (const [open, close] of [["(", ")"], [" \\left(", "\\right)"]]) {
      const call = (arg: string) => `\\${name}${open}${arg}${close}`;
      const tex = `${call("\\hat g")} < ${call("g")}`;
      const expected = await math.renderAsync(tex.replaceAll("\\" + name, `\\operatorname{${name}}`), display, {});
      const input = page(formula(tex, display));
      const article = (await extractReaderArticleAsync(input, url, entry, math))!.article;
      expect(article.formulaDiagnostics, tex).toMatchObject({ formulaRenderPolicy: "scientific-document", fallback: 0, dropped: 0 });
      for (const result of [article, extractReaderArticle(input, url, entry, math)!.article]) {
        const $ = load(result.contentHtml);
        expect($("mjx-container").attr("data-reader-tex"), tex).toBe(tex);
        expect($("mjx-container").attr("data-reader-math-display")).toBe(String(display));
        expect($(".reader-math-source, .katex, [data-mjx-error]")).toHaveLength(0);
        expect(glyphs(result.contentHtml)).toEqual(glyphs(expected!));
      }
    }
  }
});

it("keeps declared macros and built-ins intact without leaking recovered operators into another expression", async () => {
  for (const tex of ["\\score(g)", "\\sin(g)", "\\score(g)+\\Var(g)"]) {
    const input = page(formula(tex));
    const article = (await extractReaderArticleAsync(input, url, entry, math))!.article;
    const reference = await math.renderAsync(tex.replace("\\score", "z").replace("\\Var", "\\operatorname{Var}"), false, {});
    expect(glyphs(reference!)).not.toHaveLength(0);
    expect(glyphs(article.contentHtml), tex).toEqual(glyphs(reference!));
  }
  expect(await math.renderAsync("\\Var(g)", false, {})).toBeUndefined();
});

it("leaves ambiguous or invalid operators as TeX without discarding independent expressions", async () => {
  const invalid = ["\\Lost", "\\Lost(", "\\Lost{x}", "\\Lost[x]", "\\Lost(x)+\\Lost{x}", "\\Lost(x)+\\Other(x)", "\\Lost(\\frac{1}{x)"];
  const input = page(invalid.map(tex => formula(tex)).join("") + formula("\\score(g)"));
  const article = (await extractReaderArticleAsync(input, url, entry, math))!.article;
  const $ = load(article.contentHtml);
  expect($(".reader-math-source").toArray().map(node => $(node).text())).toEqual(invalid);
  expect($("mjx-container").attr("data-reader-tex")).toBe("\\score(g)");
  expect(article.formulaDiagnostics).toMatchObject({ fallback: invalid.length, dropped: 0 });
});

it("keeps equation numbering and reference targets stable after a recovered expression", async () => {
  const input = page(formula("\\Var(g)\\label{first}", true) + formula("z\\label{second}", true)
    + formula("\\eqref{first}") + formula("\\eqref{second}"));
  const article = (await extractReaderArticleAsync(input, url, entry, math))!.article;
  const $ = load(article.contentHtml);
  expect(article.formulaDiagnostics).toMatchObject({ fallback: 0, dropped: 0 });
  expect($(".reader-equation__tag").toArray().map(node => $(node).text())).toEqual(["(1)", "(2)"]);
  expect($("[data-reader-target]")).toHaveLength(2);
  expect($("[data-reader-ref]").toArray().map(node => $(node).attr("data-reader-ref")))
    .toEqual($("[data-reader-target]").toArray().map(node => $(node).attr("data-reader-target")));
});

it("leaves letters immediately following a TeX row break literal while preserving native tags", async () => {
  const tex = "\\begin{align}x&=\\Var(g)\\tag{2}\\\\Var(g)&=x\\tag{3}\\end{align}";
  const reference = await math.renderAsync(tex.replace("\\Var(g)", "\\operatorname{Var}(g)"), true, {});
  const article = (await extractReaderArticleAsync(page(formula(tex, true)), url, entry, math))!.article;
  expect(glyphs(article.contentHtml)).toEqual(glyphs(reference!));
  expect(load(article.contentHtml)(".reader-equation__tag")).toHaveLength(0);
});
