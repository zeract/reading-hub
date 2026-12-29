import { load } from "cheerio";
import { expect, it } from "vitest";
import { articleDocumentFromHtml } from "../src/main/article-document";
import { splitEquationRows } from "../src/main/reader-equation-rows";
import { extractReaderArticle, prepareSanitizedContent } from "../src/main/reader-extraction";
import { zhihuAnswerContentReadiness } from "../src/main/zhihu-answer-identity";
import { articleDocumentHtml } from "../src/shared/article-document";
import { normalizeTeXText } from "../src/shared/tex";
import type { Entry } from "../src/shared/types";

const page = "https://example.org/blog/example";
function read(body: string, url = page) {
  return extractReaderArticle(body, url, { id: "example", title: "Example", url } as Entry)!.article;
}

// ca6886d 4431a21 74d2967 1246baa ab607c5 a8fbf02 e214a3d 1adb78a
it("selects exactly the requested short annotated answer, even beside larger answers and nested discussions", () => {
  for (const id of ["123", "2082915784234374666"]) {
    const url = "https://www.zhihu.com/question/123/answer/" + id;
    const answer = (key: string, text: string) =>
      `<div data-zop='{"type":"answer","itemId":${key}}' class="AnswerItem">
        <div class="AuthorInfo-name">Author ${key}</div><div class="RichContent-inner">${text}</div></div>`;
    const other = answer(String(BigInt(id) + 1n), "Different answer ".repeat(60));
    const replies = '<section class="CommentList"><div class="CommentItem">Reply</div></section>';
    expect(zhihuAnswerContentReadiness(load(other + answer(id, replies)), url)).toBe("pending");
    expect(() => read(other, url)).toThrow("身份");
    for (const [tag, marker] of [
      ["a", "CommentLink"], ["button", "RichContent-commentLink"], ["span", "RichContent-commented-inline"],
      ["div", "CommentItem"], ["blockquote", "CommentItem RichContent-commented"]
    ]) {
      const text = `<${tag} class="${marker}">作者<strong>原句</strong></${tag}>`;
      const target = answer(id, text + '<a class="CommentLink">3 条评论</a>' + replies);
      for (const body of [target + other, other + target]) {
        expect(zhihuAnswerContentReadiness(load(body), url), body).toBe("ready");
        const article = read(body, url);
        expect(article.author).toBe("Author " + id);
        expect(load(article.contentHtml)("body").text().trim(), body).toBe("作者原句");
      }
    }
  }
});

// 1320df6 1f070fa 5b238b1 a375dd1
it("preserves authored TeX through different carriers while leaving adjacent prices and code literal", () => {
  for (const tex of ["t", "a_i", "(4,16,16)", "\\text{test_set} + x_i"]) {
    const expressions = [`$${tex}$`, `\\(${tex}\\)`, `<script type="math/tex">${tex}</script>`,
      `<span class="ztext-math" data-tex="${tex}"><span class="MathJax_SVG">Preview</span></span>`];
    for (const price of [1, 10, 19.95]) {
      const cost = `$${price}/input and $${2 * price}/output.`;
      const paragraph = `<p>${cost} ${expressions.join(" and ")} <code>$${tex}$</code></p>`;
      const article = read(`<div data-permalink-context="${page}">${paragraph}</div><aside>Related</aside>`);
      const $ = load(article.contentHtml);
      expect($("annotation").toArray().map(node => $(node).text()), paragraph).toEqual(expressions.map(() => tex));
      expect($("code").text()).toBe(`$${tex}$`);
      expect($("body").text()).toContain(cost);
      expect($("body").text()).not.toMatch(/Preview|Related/);
    }
  }
});

// a375dd1
it("normalizes text identifiers once, independently of existing escapes, comments and math subscripts", () => {
  for (const command of ["text", "texttt", "textbf", "textrm", "textnormal"]) {
    for (let mask = 0; mask < 16; mask++) {
      const value = Array.from({length: 4}, (_, i) => (mask & (1 << i) ? "\\_" : "_") + i).join("");
      const tex = (name: string) => `x_i+\\${command}{${name}}+\\mathrm{x_i} % \\text{raw_id}`;
      const expected = tex("\\_0\\_1\\_2\\_3");
      expect(normalizeTeXText(tex(value))).toBe(expected);
      expect(normalizeTeXText(expected)).toBe(expected);
    }
  }
});

// 4672da7
it("recovers the original AMS rows regardless of nested environments and commented breaks", () => {
  for (const outer of ["align", "align*", "gather"]) {
    for (const inner of ["cases", "matrix", "gathered"]) {
      for (let count = 1; count <= 6; count++) {
        const rows = Array.from({length: count}, (_, i) =>
          `a_${i}=\\begin{${inner}}x\\\\y\\end{${inner}}+\\substack{z\\\\w}\\label{eq${i}}% ignore \\\\\n`);
        rows[0] = `\\begin{${outer}}` + rows[0];
        rows[count - 1] += `\\end{${outer}}`;
        expect(splitEquationRows(rows.join("\\\\"))).toEqual(rows);
      }
    }
  }
});

// b5de0af
it("cleans only complete same-page line sequences and never mutates the saved tree", () => {
  for (const length of [2, 3, 8, 11]) {
    const lines = Array.from({length}, (_, i) => ["\tcommand \\", "", "  # 中文", page + "#cb3-1"][i % 4]);
    const block = (corrupt: number, legacy: boolean) => "<pre><code>" + lines.map((line, i) => {
      const href = page + "#cb3-" + (i === corrupt ? length + 1 : i + 1);
      return `<span><a href="${href}">${legacy ? href : ""}</a>${line}</span>`;
    }).join("\n") + "</code></pre>";
    const expected = lines.join("\n");
    expect(load(prepareSanitizedContent(block(-1, false), page).html)("code").text()).toBe(expected);
    for (let corrupt = -1; corrupt < length; corrupt++) {
      const doc = articleDocumentFromHtml(block(corrupt, true));
      const original = JSON.stringify(doc);
      const actual = articleDocumentHtml(doc, true, page);
      if (corrupt < 0) expect(load(actual)("code").text()).toBe(expected);
      else expect(actual).toBe(articleDocumentHtml(doc, true));
      expect(articleDocumentHtml(doc, true, page + "-other")).toBe(articleDocumentHtml(doc, true));
      expect(JSON.stringify(doc)).toBe(original);
    }
  }
});

// f6f3d8b da62242 daa27a9
it("retains grid rows and preformatted whitespace while discarding only a proven leading CMS panel", () => {
  const metadata = '<div class="page-metadata">' + '<div class="field"><span class="key">Hidden</span><span class="value">Metadata</span></div>'.repeat(2) + "</div>";
  for (const columns of ["8em 1fr", "35% auto", "1fr"]) {
    for (const pre of ["pre", "pre-wrap"]) {
      for (const count of [1, 2, 4]) {
        const labels = Array.from({length: count}, (_, i) => "Key " + i);
        const rows = labels.map(label => `<div style="display:grid;grid-template-columns:${columns}"><strong>${label}</strong><p>Value</p></div>`).join("");
        const code = `<div style="font-family:monospace;white-space:${pre}">  a<br>    b</div>`;
        const body = `<article><div data-permalink-context="${page}">${metadata}<p>Before the grid and the code block.</p><div>${rows}</div>${code}</div></article>`;
        const $ = load(read(body).contentHtml);
        expect($("body").text()).not.toContain("Hidden");
        expect($("pre code").text()).toBe("  a\n    b");
        const isTable = count >= 2 && columns !== "1fr";
        expect($("tr")).toHaveLength(isTable ? count : 0);
        expect($(isTable ? "th" : "strong").toArray().map(node => $(node).text())).toEqual(labels);
      }
    }
  }
});

// cbc0325
it("keeps one original-page chart reference only for visible full-size frames", () => {
  for (const height of [1, 119, 120, 400]) {
    for (const hidden of ["", "hidden", 'aria-hidden="true"']) {
      for (const wrap of [false, true]) {
        const frame = `<iframe src="/chart" title="Chart" height="${height}" ${hidden}></iframe>`;
        const content = wrap ? `<figure>${frame}<figcaption>Caption</figcaption></figure>` : frame;
        const $ = load(prepareSanitizedContent(content + "<p>After</p>", page).html);
        const expected = height >= 120 && !hidden;
        expect($("iframe,figure figure")).toHaveLength(0);
        expect($("figcaption a").attr("href")).toBe(expected ? page : undefined);
        expect($("body").text().includes("Chart")).toBe(expected);
        if (wrap) expect($("figcaption").text()).toContain("Caption");
        expect($("p").last().text()).toBe("After");
      }
    }
  }
});

// 6e8a249
it("ingests exactly one scientific formula per adjacent source and frame pair in either order", () => {
  for (const tex of ["x_i", "\\frac{a}{b}", "a^2+b^2=c^2"]) {
    const source = `<script type="math/tex; mode=display">${tex}</script>`;
    const frame = `<span class="MathJax_Display" alttext="${tex}"><span class="MathJax">Preview</span></span>`;
    for (const pair of [source + frame, frame + source]) {
      const content = `<div id="PostContent"><p>${"Scientific article. ".repeat(20)}</p>${pair}</div>`;
      const html = `<div id="content">${content}<section id="PostComment">${source}</section></div>`;
      const result = read(html, "https://kexue.fm/archives/123");
      expect(result.formulaDiagnostics).toMatchObject({total: 1, displayRendered: 1, dropped: 0});
      expect(load(result.contentHtml)("annotation").text()).toBe(tex);
      expect(result.contentHtml).not.toContain("Preview");
    }
  }
});

it("keeps unverified answer paths out of generic multi-answer extraction", () => {
  const page = "https://www.zhihu.com/question/123/answer/456";
  const html = ["456", "789"].map(id => `<div class="AnswerItem" data-answer-id="${id}">
    <div class="RichContent-inner">${id === "456" ? "Requested" : "Other answer ".repeat(60)}</div></div>`).join("");
  for (const suffix of ["", "/", "/?utm_source=feed#comment"]) {
    expect(read(html, page + suffix).contentHtml).toContain("Requested");
  }
  for (const suffix of ["//", "///", "/comments", "z"]) {
    expect(() => read(html, page + suffix)).toThrow("身份");
  }
});
