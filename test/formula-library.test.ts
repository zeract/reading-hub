import { expect, it } from "vitest";
import { load } from "cheerio";
import { articleDocumentFromHtml } from "../src/main/article-document";
import { ScientificMathRenderer } from "../src/main/mathjax-renderer";
import { convertReaderContent } from "../src/main/reader-conversion";
import { prepareSanitizedContent } from "../src/main/reader-extraction";
import { readerTeXInput } from "../src/main/reader-tex-layout";
import { restoreFormulaPresentation } from "../src/main/saved-formulas";
import { articleDocumentHtml } from "../src/shared/article-document";

const url = "https://journal.example/article";
const entry = { id:"a", sourceId:"s", title:"Sample", url, canonicalUrl:url, createdAt:1, read:false, favorite:false, contentHash:"v" };
const raw = String.raw;
function inspect(html: string) {
  const { html: body, formulas } = prepareSanitizedContent(html, url);
  const $ = load(body);
  const ordered = $("[data-reader-formula-anchor]").toArray().map(node => formulas.anchorRecord(node)!);
  expect(ordered).toHaveLength(formulas.records.length);
  return { text: $("body").text(), tex: ordered.map(m => m.tex), modes: ordered.map(m => m.displayMode) };
}

// 26bde05. Only a source wrap is transparent to inline formula boundaries.
it("pairs inline math across HTML soft wraps while preserving hard boundaries, price text and TeX comments", () => {
  for (const command of ["nu","nabla","theta"]) for (const soft of ["\n","\n  "]) {
    const tex = "\\" + command + " % comment" + soft + "+y";
    const { tex: formulas, text } = inspect("<p>$"+tex+"$ and $ z $表示$w$</p>");
    expect(formulas).toEqual([tex,"z","w"]);
    expect(text).toBe(" and 表示");
  }
  for (const gap of ["<br>","</p><p>","<kbd>key</kbd>","<code>x</code>"]) {
    expect(inspect("<p>$x"+gap+"+y$</p>").tex).toEqual([]);
  }
  expect(inspect("<p>$ 2 x $ and $ y $</p>").tex).toEqual(["2 x","y"]);
  for (const cost of ["$5\nand ", "$ 5 and ", "$1.25 or "]) for (const value of [" x ","中文"]) {
    const found = inspect("<p>"+cost+"$"+value+"$</p>");
    expect(found.text).toBe(cost);
    expect(found.tex).toEqual([value.trim()]);
  }
});

it("restores paired Markdown script or tie boundaries without consuming intervening prose", () => {
  for (const op of ["\\mathbb{K}","\\mathcal{S}"]) for (const gap of ["，再取"," and $y$ then "]) {
    const html = "<p>$"+op+"<em>{j}$"+gap+"$P</em>{i}$</p>";
    const { tex, text } = inspect(html);
    expect(tex).toEqual([op+"_{j}", ...(gap.includes("$")?["y"]:[]), "P_{i}"]);
    expect(text).toBe(gap.replace("$y$",""));
  }
  for (const mid of ["\\mid","\\vert"]) {
    expect(inspect("<p>$f(a~"+mid+"<del>b)/f(c</del>"+mid+"~d)$</p>").tex).toEqual(["f(a~"+mid+"~b)/f(c~"+mid+"~d)"]);
  }
  expect(inspect(raw`<p>$\frac{x}<em>{y}$ and $\frac{z}</em>{w}$</p>`).tex)
    .toEqual([raw`\frac{x}{y}`,raw`\frac{z}{w}`]);
  expect(inspect("<p>$x<del>+y</del>+z$</p>").tex).toEqual(["x+y+z"]);
});

it("consumes exactly one declared KaTeX source per plain mode carrier, preserving unmarked text", () => {
  for (const mode of ["inline","display"]) for (const tex of ["x","a \\times b","\\frac{x}{y}"]) {
    const mark = (s:string) => '<span class="math katex '+mode+'">'+s+'</span>';
    const result = inspect(mark(tex) + "<p>"+tex+"</p><code>"+mark(tex)+"</code>");
    expect(result.tex).toEqual([tex]);
    expect(result.modes).toEqual([mode==="display"]);
    expect(result.text).toBe(tex+tex);
    for (const cls of ["katex","math","katex math","katex math inline display"]) {
      expect(inspect('<span class="'+cls+'">'+tex+'</span>').tex).toEqual([]);
    }
    expect(inspect(mark("<strong>"+tex+"</strong>")).text).toBe(tex);
  }
});

it("keeps dollar characters within literal image descriptions without disabling caption math", () => {
  for (const word of ["abc","xy"]) {
    const alt = word+"$ab belongs to {$,a}.";
    const html = '<figure><img src="/plot" alt="'+alt+'"><figcaption>'+alt+'</figcaption></figure>';
    expect(inspect(html)).toMatchObject({tex:[],text:alt});
    expect(inspect(html.replaceAll(alt,"Case$x = 1$ then $ t $")).tex).toEqual(["x = 1","t"]);
    expect(inspect(html.replaceAll(alt,"The slope $m$ is positive.")).tex).toEqual(["m"]);
  }
});

it("recognizes complete environments and removes only paired standalone display wrappers", async () => {
  const engine = new ScientificMathRenderer();
  for (const name of ["eqnarray","eqnarray*","split","align*"]) {
    const tex = "\\begin{"+name+"}a&=b\\\\c&=d\\end{"+name+"}";
    for (const [start,end] of [["\\[","\\]"],["$$","$$"]]) {
      const before = "<p> "+start+" </p>\n", after = "\n<p>"+end+"</p>";
      const found = inspect(before+tex+after);
      expect(found.tex).toEqual([tex]);
      expect(found.modes).toEqual([true]);
      expect(found.text.trim()).toBe("");
      for (const gap of ["word","<p>aside</p>","<img src='/img'>"]) {
        const text = inspect(before+gap+tex+after).text;
        expect(text).toContain(start);
        expect(text).toContain(end);
      }
      expect(inspect(before+"$x$"+after).text).toContain(start);
    }
    const result = await convertReaderContent({kind:"formulas",html:tex,url,entry},engine);
    expect(result!.article.formulaDiagnostics).toMatchObject({total:1,displayRendered:1,dropped:0,fallback:0});
    expect(result!.article.document!.children[0]).toMatchObject({kind:"math",tex});
    expect(inspect(tex.split("\\end")[0]).tex).toEqual([]);
  }
});

it("adapts only unsupported layout directives, preserving source, cells and renderer idempotence", async () => {
  const engine = new ScientificMathRenderer();
  const samples = new Map<string,string>();
  for (const env of ["align","gather"]) {
    const body = env==="align"?"x&=y":"x=y";
    samples.set("\\boxed{\\begin{"+env+"*}"+body+"\\end{"+env+"*}}",
      "\\boxed{\\begin{"+env+"ed}"+body+"\\end{"+env+"ed}}");
  }
  for (const column of ["L","C","R"]) for (const n of [2,3]) {
    const spec = column+"{\\widthof{$\\oplus$}}";
    const tex = "\\begin{array}{*{"+n+"}{"+spec+"}}"+Array(n).fill("x").join("&")+"\\end{array}";
    samples.set(tex,tex.replace(spec,column.toLowerCase()));
  }
  for (const name of ["X","N","items"]) samples.set("\\\\#"+name,"\\#"+name);
  for (const [tex,expected] of samples) {
    expect(readerTeXInput(tex)).toBe(expected);
    expect(readerTeXInput(expected)).toBe(expected);
    const result = await convertReaderContent({kind:"formulas",url,entry,html:'<span data-reader-tex="'+tex+'" data-display="true"></span>'},engine);
    expect(result!.article.formulaDiagnostics).toMatchObject({total:1,displayRendered:1,fallback:0});
    const doc = result!.article.document!;
    expect(doc.children[0]).toMatchObject({kind:"math",tex});
    const $ = load(articleDocumentHtml(doc));
    expect($(".katex-error,.reader-math-source,merror")).toHaveLength(0);
    expect($("[data-reader-tex]").first().attr("data-reader-tex") ?? $("annotation").text()).toBe(tex);
  }
  for (const tex of [raw`\def\f#1{#1}\\#X`,raw`\\#1`,raw`a&b\\#X`,raw`\begin{array}{c}x\\#X\end{array}`,
    raw`\boxed{\begin{align}a&=b\end{align}}`,raw`\boxed{\begin{align*}a&=b\tag{2}\end{align*}}`,
    raw`\text{C{\widthof{x}}}`,raw`\begin{array}{c}C{\widthof{x}}\end{array}`]) {
    expect(readerTeXInput(tex)).toBe(tex);
  }
});

it("collapses only adjacent identical source previews, preserving targets, visible repetitions and the saved tree", () => {
  const tex = "\\begin{align*} x=y \\end{align*}\\\\";
  const script = '<script type="math/tex; mode=display">'+tex+'</script>';
  const display = '<span data-reader-tex="'+tex+'" data-reader-math-display="true">rendered</span>';
  const copy = "<span>"+tex+"</span>";
  expect(inspect(script+copy).tex).toEqual([tex]);
  const child = '<span data-reader-tex="\\begin{align*}x=y\\end{align*}" data-reader-math-display="true">second</span>';
  for (const preview of [copy,"<span>"+child+"\\\\</span>"]) {
    const doc = articleDocumentFromHtml(display+preview);
    const saved = JSON.stringify(doc);
    expect(load(articleDocumentHtml(doc)).text()).toBe("rendered");
    expect(JSON.stringify(doc)).toBe(saved);
  }
  for (const other of [copy.replace("y","z"),"<p>"+tex+"</p>",'<span data-reader-target="r2">'+tex+"</span>",
    "<span>"+child+"</span>","<code>"+tex+"</code>","<a href='/'>"+tex+"</a>", " intervening "+copy,display]) {
    expect(load(articleDocumentHtml(articleDocumentFromHtml(display+other))).text()).not.toBe("rendered");
  }
});

it("uses the same standalone Greek names in originals and old rewrites without changing paths, code or links", () => {
  for (const kind of ["source","legacy","rewrite"] as const) {
    const mark = '<span data-reader-tex="x">X</span>';
    const text = raw`<p>\rho(\theta) \pi. \pi.txt C:<i>\pi</i> \theta<b>suffix</b> \times <code>\pi</code> <a href="/k">\pi</a></p>`;
    const doc = articleDocumentFromHtml(mark+text,kind);
    expect(load(articleDocumentHtml(doc))("p").text()).toBe(raw`ρ(θ) π. \pi.txt C:\pi \thetasuffix \times \pi \pi`);
    expect(load(articleDocumentHtml(articleDocumentFromHtml(text,kind)))("p").text()).toContain("\\rho");
    expect(inspect("<p>$x$</p>"+text).tex).toEqual(["x","\\rho","\\theta","\\pi"]);
  }
});

it("does not replay a scientific fallback after declaration extraction erased the original scope", async () => {
  const tex = raw`\begin{align*}\alpha=\text{#x}\end{align*}`;
  const document = articleDocumentFromHtml('<code class="reader-math-source reader-math-source--block">'+tex+"</code>");
  const article = {entryId:entry.id,url,title:entry.title,contentHtml:"",document,renderProfile:"scientific" as const,
    formulaDiagnostics:{total:1,semantic:0,mathJaxScript:0,mathJaxFrame:0,text:1,display:1,rendered:0,fallback:1,dropped:0,
      displayRendered:0,displayFallback:1,displayDropped:0,formulaRenderPolicy:"scientific-document" as const}};
  let calls = 0;
  expect(await restoreFormulaPresentation(article,async () => { calls++; return document; })).toBe(article);
  expect(calls).toBe(0);
});
