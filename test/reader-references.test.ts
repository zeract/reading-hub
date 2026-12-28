import { load } from "cheerio";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ReadingDatabase } from "../src/main/database";
import { rewriteArticleDocument, structuredSourceHash } from "../src/main/document-rewrite";
import { ScientificMathRenderer } from "../src/main/mathjax-renderer";
import { convertReaderContent } from "../src/main/reader-conversion";
import { extractReaderArticle, extractReaderArticleAsync } from "../src/main/reader-extraction";
import { articleDocumentHtml, safeDocumentAttribute } from "../src/shared/article-document";
import type { Entry } from "../src/shared/types";

const url = "https://example.org/article?v=1";
const entry: Entry = { id: "sample", sourceId: "source", url, canonicalUrl: url, title: "Post",
  createdAt: 1, read: true, favorite: true, contentHash: "test" };
const page = (body: string) => '<article><h1>Post</h1><p>' + 'The same article has a visible introduction. '.repeat(24) + '</p>' + body + '</article>';
const extract = (body: string, head = "") => extractReaderArticle(head + page(body), url, entry)!.article;

it("keeps exact targets through sanitization, paragraph rewrites and a real database reopen", async () => {
  const source = extract(String.raw`<p><a href="#part">Section</a> <a href="#%E8%8A%82">Section Two</a> <sup id="fnref:1"><a class="footnote" href="#fn:1">1</a></sup> <a href="#footnote-2" role="doc-noteref">2</a> <a href="#eq-1">Equation 1</a> See $\eqref{eq:objective}$ and $\ref{eq:objective}$. <input type="checkbox" id="note"><span class="sidenote">My sidenote.</span></p>
<h2 id="part">First part</h2><h3 id="节">Second part</h3><div id="eq-1">\[y=x^2\]</div><p>\begin{equation}a=b\label{eq:objective}\end{equation}</p>
<ol><li id="fn:1">The first note <a href="#fnref:1" role="doc-backlink">↩</a></li><li id="footnote-2" role="doc-endnote">Another note.</li></ol>
<p><a href="/other#part">Other page</a> <a href="#missing">Missing</a> <a href="/article?v=2#part">Different query</a></p>`);
  function check(html: string, rewritten: boolean) {
    const $ = load(html);
    const targets = $("[data-reader-target]");
    expect(targets).toHaveLength(8);
    const links = $("[data-reader-ref]");
    expect(links).toHaveLength(9);
    const destinations = links.toArray().map(node => {
      const key = $(node).attr("data-reader-ref");
      const dest = targets.filter((_, element) => $(element).attr("data-reader-target") === key);
      expect(dest).toHaveLength(1);
      return dest;
    });
    expect(destinations[0].text()).toBe(rewritten ? "第一节" : "First part");
    expect(destinations[1].text()).toBe("Second part");
    expect(destinations[2].text()).toContain(rewritten ? "第一条附注" : "The first note");
    expect(destinations[3].text()).toBe("Another note.");
    expect(destinations[4].find("[data-reader-equation]")).toHaveLength(1);
    expect(destinations[5].is("[data-reader-equation]")).toBe(true);
    expect(destinations[6].get(0)).toBe(destinations[5].get(0));
    expect(destinations[7].text()).toBe("My sidenote.");
    expect(destinations[8].find("a").text()).toBe("1");
    expect($('[data-reader-note="true"]')).toHaveLength(3);
    expect($('[data-reader-backref="true"]').text()).toBe("↩");
    expect($("a[href]").not("[data-reader-ref]").toArray().map(node => $(node).attr("href"))).toEqual([
      "https://example.org/other#part", url + "#missing", "https://example.org/article?v=2#part"
    ]);
    expect($("[id],input,script")).toHaveLength(0);
  }
  check(source.contentHtml, false);
  const { content } = await rewriteArticleDocument(source.document!, "Post", async (_settings, request) => {
    expect(request).not.toContain("data-reader-target");
    const blocks = JSON.parse(request).section.blocks.map(({ id, text }: { id: string; text: string }) => ({
      id, text: text.replace("First part", "第一节").replace("The first note", "第一条附注").replace("Post", "标题")
    }));
    return JSON.stringify({ blocks });
  }, new AbortController().signal, undefined, undefined, undefined, { kind: "paragraphs", version: 13 });
  const directory = mkdtempSync(join(tmpdir(), "reader-references-"));
  const file = join(directory, "refs.sqlite");
  let db = new ReadingDatabase(file);
  try {
    const feed = db.createSource({ title: "Source", kind: "rss", url: "https://example.org/feed", pollingEnabled: true });
    db.saveEntries([{ ...entry, sourceId: feed.id }]);
    expect(db.articles.save(entry.id, source)).toBe(true);
    const job = db.rewrites.enqueue(entry.id, { provider: "deepseek", model: "test", effort: "default" });
    db.rewrites.progress(job, 1, 1);
    db.rewrites.finish(job, { schemaVersion: 2, content, provider: "deepseek", model: "test", createdAt: 2,
      sourceUrl: url, sourceTitle: "Post", sourceHash: structuredSourceHash(source.document!), promptVersion: 13 });
    db.close();
    db = new ReadingDatabase(file);
    check(articleDocumentHtml(db.articles.read(entry.id)!.document!), false);
    check(articleDocumentHtml(db.rewrites.get(entry.id)!.result!.content!), true);
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

it("uses only unique surviving targets and does not trust authored reader markers or cross-page fragments", () => {
  const source = extract('<p><a href="#dup">Duplicate</a> <a href="#removed">Removed</a> <a href="#%xx">Invalid</a>' +
    '<a href="#!/other">Hash route</a><a href="https://other.example.org/article?v=1#part" data-reader-ref="r1">External</a></p>' +
    '<div id="dup">First</div><div id="dup">Second</div><aside id="removed">Advertisement</aside><p id="%xx">Bad</p>' +
    '<p id="!/other">Route</p><div id="part" data-reader-target="r1" data-reader-note="true" onclick="alert(1)">Spoof</div>' +
    '<pre><a href="#part">Literal</a></pre>');
  expect(source.contentHtml).not.toMatch(/data-reader-|Advertisement|onclick/);
  const base = load(extract('<p><a href="#part">Other</a><a href="' + url + '#part">Here</a></p><h3 id="part">Title</h3>',
    '<head><base href="https://cdn.example.org/assets/"></head>').contentHtml);
  expect(base("[data-reader-ref]").text()).toBe("Here");
  expect(base("a").first().attr("href")).toBe("https://cdn.example.org/assets/#part");
  expect(safeDocumentAttribute("data-reader-ref", 'r1" onclick="oops')).toBe(false);
  expect(safeDocumentAttribute("data-reader-target", "original-id")).toBe(false);
  expect(safeDocumentAttribute("data-reader-note", "maybe")).toBe(false);
  for (const route of ["#/post", "#!/post"]) {
    const document = extractReaderArticle(page('<p><a href="#part">Other</a></p><h2 id="part">Title</h2>'), url + route, entry);
    expect(document!.article.contentHtml).not.toContain("data-reader-ref");
  }
});

it("uses a named marker's own footnote and supports repeated references without absorbing neighbouring notes", () => {
  const $ = load(extract('<p><a href="#fn1">1</a> <a href="#fn1">again</a></p>' +
    '<ol><li><a name="fn1"></a>First note</li><li>Next note</li></ol>').contentHtml);
  expect($("[data-reader-ref]")).toHaveLength(2);
  expect($("[data-reader-target]")).toHaveLength(1);
  expect($("li[data-reader-note]").text()).toBe("First note");
});

it("preserves references from a heading and named anchors in Feed and page documents", async () => {
  const html = '<h2 id="section"><a href="#section">Section</a> <a href="#note" role="doc-noteref">1</a></h2>' +
    '<p><a href="#chapter">Chapter</a><a href="#named">Named</a></p><section id="chapter">Chapter text</section>' +
    '<a name="named"></a><p>Author text here.</p><aside id="note" role="doc-footnote">Author note.</aside>';
  const feed = await convertReaderContent({ kind: "feed", html, entry, url }, new ScientificMathRenderer());
  for (const article of [extract(html), feed!.article]) {
    const $ = load(articleDocumentHtml(article.document!));
    expect($("[data-reader-ref]")).toHaveLength(3);
    expect($("[data-reader-target]")).toHaveLength(3);
    expect($("[data-reader-note]").text()).toBe("Author note.");
    expect($("span[data-reader-target]")).toHaveLength(1);
  }
});

it("resolves an independently rendered TeX reference to a unique equation, without consuming expressions or duplicate labels", async () => {
  const html = page('<p>$\\eqref{first}$ $\\ref{first}$ $\\ref{missing}$ $\\ref{ambiguous}$ $1+\\eqref{first}$</p>' +
    '<p>\\begin{equation}a=b\\tag{7}\\label{first}\\end{equation}</p>' +
    '<p>\\[x\\label{ambiguous}\\] \\[y\\label{ambiguous}\\]</p><pre>$\\eqref{first}$</pre>');
  const source = await extractReaderArticleAsync(html, "https://kexue.fm/archives/123", entry, new ScientificMathRenderer());
  expect(source!.article.formulaDiagnostics).toMatchObject({ total: 8, rendered: 8, fallback: 0, display: 3 });
  const $ = load(articleDocumentHtml(source!.article.document!));
  const links = $('[data-reader-ref][role="link"][tabindex="0"]');
  expect(links).toHaveLength(2);
  const key = $("[data-reader-equation][data-reader-target]").attr("data-reader-target");
  expect(key).toMatch(/^t\d+$/);
  for (const node of links.toArray()) {
    expect($(node).attr("data-reader-ref")).toBe(key);
    expect($(node).attr("aria-label")).toBe("公式 7");
  }
  expect($("pre").text()).toBe("$\\eqref{first}$");
});
