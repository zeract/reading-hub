import { load } from "cheerio";
import { expect, it } from "vitest";
import { prepareSanitizedContent } from "../src/main/reader-extraction";
import { convertReaderContent } from "../src/main/reader-conversion";
import { ScientificMathRenderer } from "../src/main/mathjax-renderer";
import { articleDocumentHtml } from "../src/shared/article-document";

const url = "https://example.org/text";
const entry = { id:"post", sourceId:"site", url, canonicalUrl:url, title:"Example", createdAt:1, read:false, favorite:false, contentHash:"v" };
const delimiters = [["$", "$"], ["\\(", "\\)"], ["$$", "$$"], ["\\[", "\\]"]];
const raw = String.raw;

function inspect(html: string) {
  const { html: output, formulas } = prepareSanitizedContent(html, url);
  const $ = load(output);
  const ordered = $("[data-reader-formula-anchor]").toArray().map(element => formulas.anchorRecord(element)!);
  expect(ordered.length).toBe(formulas.records.length);
  expect(new Set(ordered).size).toBe(ordered.length);
  expect(ordered.every(item => item && !item.tex.includes("READING_HUB_MATH"))).toBe(true);
  return { $, ordered: ordered.map(({ tex, displayMode }) => [tex, displayMode]) };
}

it("keeps one outer formula and preserves the complete inner source at every inline split", () => {
  for (const [open, close] of delimiters) for (const name of ["cases","array","aligned","matrix","align"]) {
    const tex = raw`f=\begin{${name}}x&y\\z&w\end{${name}}`;
    const formula = open + tex + close;
    for (let i=1; i<formula.length; i++) {
      const tag = ["span", "em", "strong"][i%3];
      const html = "<p>Before " + formula.slice(0,i) + "<"+tag+">" + formula.slice(i) + "</"+tag+"> after</p>";
      const { $, ordered } = inspect(html);
      expect(ordered, html).toEqual([[tex, open === "$$" || open === "\\["]]);
      expect($("p").text()).toBe("Before  after");
    }
  }
});

it("pairs delimiters across Markdown emphasis without turning intervening prose into math", () => {
  for (const op of ["_", "^"]) for (const symbol of ["a","v","\\pi"]) {
    const a = symbol + op, b = "q" + op;
    for (const gap of [" and ", "，到 ", " plus $y_t$ or "]) {
      const { $, ordered } = inspect("<p>$" + a + "<em>(i)$" + gap + "$" + b + "</em>(j)$</p>");
      expect(ordered).toEqual([[a+"*(i)",false], ...(gap.includes("$") ? [["y_t",false]] : []), [b+"*(j)",false]]);
      expect($("p").text()).toBe(gap.replace("$y_t$", ""));
    }
  }
  expect(inspect(raw`<p>$\mathbb{E}<em>\mu [Z</em>{k+1}]$</p>`).ordered)
    .toEqual([[raw`\mathbb{E}_\mu [Z_{k+1}]`,false]]);
  expect(inspect("<p>$x_<em>i</em> + <strong>t</strong>$</p>").ordered).toEqual([["x_i + t",false]]);
});

it("keeps barriers and literal content intact, with line breaks only inside multiline math", () => {
  for (const barrier of ['<code><em>$not$</em></code>', '<kbd>$not$</kbd>', '<a href="/other">link</a>', '<img src="/i.png">','</p><p>']) {
    const { $, ordered } = inspect("<p>$left" + barrier + "right$</p>");
    expect(ordered).toEqual([]);
    expect($("body").text()).toContain("$left");
    expect($("body").text()).toContain("right$");
  }
  const html = raw`<p>\$5 or $10 and $20. \\(text\\) \$$escaped\$$</p><pre><span>\[literal\]</span></pre>`;
  expect(inspect(html).ordered).toEqual([]);
  const { $, ordered } = inspect(raw`<p>\[a<br>+b\] ok<br>\(c<br>+d\)</p>`);
  expect(ordered).toEqual([["a\n+b",true],["c\n+d",false]]);
  expect($("br")).toHaveLength(1);
});

it("round trips nested environments and neighboring language through actual scientific rendering", async () => {
  const conditions = raw`P=\begin{cases}1 & i=0 \\ 0 & i>0\end{cases}`;
  const align = raw`\begin{align}x&=z \\y&=w\end{align}`;
  const html = raw`<p>Before \(${conditions}\) between \(${align}\) after.</p><p>$r_<em>(i)$ and $s_</em>(j)$</p>`;
  const result = await convertReaderContent({kind:"feed",html,url,entry}, new ScientificMathRenderer());
  expect(result?.article.formulaDiagnostics).toMatchObject({total:4,rendered:4,dropped:0,fallback:0});
  const $ = load(articleDocumentHtml(result!.article.document!));
  expect($("mjx-container").toArray().map(el=>$(el).attr("data-reader-tex"))).toEqual([conditions,align,"r_*(i)","s_*(j)"]);
  $("mjx-container").remove();
  expect($("p").first().text()).toBe("Before  between  after.");
  expect($("p").last().text()).toBe(" and ");
});

it("treats complete standalone Greek commands as symbols only in an explicitly mathematical article", () => {
  const commands = ["alpha", "gamma", "pi", "varphi", "Sigma", "Omega"];
  for (const word of commands) {
    const token = "\\" + word;
    const prose = "<p>Compare " + token + " and z_{" + token + "}.</p>";
    expect(inspect(prose).ordered).toEqual([]);
    const { $, ordered } = inspect(prose + "<p>$u$</p>");
    expect(ordered).toEqual([[token,false],[token,false],["u",false]]);
    expect($("p").first().text()).toBe("Compare  and z_{}.");
    for (const other of ["x"+token, token+"extra", token+"_id", token+"{a}", "\\"+token, "C:"+token, token+"/a", "C:<span>"+token+"</span>", token+"<em>extra</em>",
      "<code>"+token+"</code>", "<a href='/link'>"+token+"</a>", "<pre><span>"+token+"</span></pre>"]) {
      expect(inspect("<p>$u$</p>"+other).ordered, other).toEqual([["u",false]]);
    }
  }
});

it("keeps nested same-name environments and preexisting carriers atomic", () => {
  const tex = raw`\begin{matrix}x&\begin{matrix}a\\b\end{matrix}\end{matrix}`;
  const { ordered } = inspect('<p>'+tex+' <span class="ztext-math" data-tex="z_i"></span> $f$</p>');
  expect(ordered).toEqual([[tex,true],["z_i",false],["f",false]]);
});

it("decodes a single explicit delimiter pair in a semantic source exactly as in prose", () => {
  const tex = raw`\#E(\mathbb F_p)=p+1-a_p`;
  for (const [open, close] of delimiters) {
    const wrapped = open + " " + tex + " " + close;
    for (const html of [
      `<span data-reader-tex="${wrapped}"></span>`,
      `<span data-eeimg="1" data-tex="${wrapped}"></span>`,
      `<span class="ztext-math" data-tex="${wrapped}"><span class="katex">preview</span></span>`,
      `<script type="math/tex">${wrapped}</script>`,
      `<mjx-container><mjx-annotation encoding="application/x-tex">${wrapped}</mjx-annotation></mjx-container>`
    ]) {
      expect(inspect(html).ordered, html).toEqual([[tex, open === "$$" || open === "\\["]]);
    }
    expect(inspect(`<span data-display="true" data-reader-tex="${wrapped}"></span>`).ordered).toEqual([[tex,true]]);
  }
});

it("does not peel partial, escaped, adjacent or unmatched wrappers, or reinterpret a TeX environment", () => {
  for (const source of [raw`\\[x\\]`, raw`\[x\\]`, raw`\[x\] + \[y\]`, "$x$ $y$", raw`\[x\] after`,
    raw`\[x\)`, raw`\( \)`, raw`\begin{matrix}x\end{matrix}`, raw`\$5`]) {
    expect(inspect(`<span data-reader-tex="${source}"></span>`).ordered, source).toEqual([[source,false]]);
  }
  const frame = raw`<mjx-container data-latex="\[ x_i \]"></mjx-container>`;
  const script = '<script type="math/tex">x_i</script>';
  for (const html of [frame + script, script + frame]) expect(inspect(html).ordered).toEqual([["x_i",true]]);
  expect(inspect(raw`<pre><span data-reader-tex="\[x\]">literal</span></pre>`).ordered).toEqual([]);
});

it("renders escaped punctuation and both subscripts inside a display carrier through structured storage", async () => {
  const tex = raw`\#E(\mathbb F_p)=p+1-a_p`;
  const html = raw`<p>Before this independent example.</p><p><span data-tex="\[ ${tex} \]" data-eeimg="1"></span></p>`;
  const result = await convertReaderContent({kind:"feed",html,url,entry}, new ScientificMathRenderer());
  expect(result?.article.formulaDiagnostics).toMatchObject({total:1, semantic:1, rendered:1, displayRendered:1, dropped:0, fallback:0});
  const $ = load(articleDocumentHtml(result!.article.document!));
  const block = $("[data-reader-equation]");
  expect(block.find("annotation").text()).toBe(tex);
  expect(block.find("msub")).toHaveLength(2);
  expect(block.find(".katex-html").text()).toContain("#");
  expect(block.find(".mathbb").text()).toBe("F");
});
