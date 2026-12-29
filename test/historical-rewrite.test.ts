import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { articleDocumentFromHtml } from "../src/main/article-document";
import { rewriteArticleDocument, type DocumentCheckpoint } from "../src/main/document-rewrite";
import { protectRewriteSection, restoreRewriteBlocks, rewriteModelText } from "../src/main/rewrite-assets";
import { generateRewrite } from "../src/main/rewrite-generation";
import { rewriteText } from "../src/main/rewrite-content";
import { prepareRewriteParagraphs } from "../src/main/rewrite-paragraphs";
import { parseRewriteResponse } from "../src/main/rewrite-response";
import { articleDocumentHtml, documentTextNodes } from "../src/shared/article-document";
import type { ArticleRewrite } from "../src/shared/rewrite";

const protocol = { kind: "paragraphs", version: 13 } as const;
const signal = new AbortController().signal;

// bda08ab — the contents must survive the envelope; only complete responses may be unwrapped.
it("round-trips strings inside a single fence and rejects every truncation or extra commentary", () => {
  for (const char of ["`", "~"]) for (const length of [3, 4]) for (const tag of ["", "jSoN"]) {
    const fence = char.repeat(length);
    const value = { blocks: [{ id: "N1", text: "中🧪\n" + fence + '"\\}' }] };
    const response = fence + tag + "\r\n" + JSON.stringify(value) + "\n" + fence;
    expect(parseRewriteResponse(response)).toEqual(value);
    for (let cut = 0; cut < response.length; cut++) expect(() => parseRewriteResponse(response.slice(0, cut))).toThrow();
    for (const extra of ["note", response]) {
      expect(() => parseRewriteResponse(extra + response)).toThrow();
      expect(() => parseRewriteResponse(response + extra)).toThrow();
    }
  }
});

// 6f5d0bb, daa27a9 — each source-owned subtree is movable, its children and cardinality are not.
it("permits a complete sibling swap but rejects violations of owner, parent, type or multiplicity", () => {
  for (const tag of ["strong", "em", "span", "sup"]) for (const literal of ["word", "⟦N1/⟧", "A🧪"]) {
    const link = '<a href="https://example.com/p"><' + tag + '>' + literal + '</' + tag + '></a>';
    const code = "<code>immutable</code>";
    const html = "<p>" + link + " and " + code + "</p><p>Other <code>foreign</code></p>";
    const p = prepareRewriteParagraphs(articleDocumentFromHtml(html));
    const [block, other] = documentTextNodes(p.document);
    const [anchor, , asset] = p.toParts(block);
    if (typeof anchor === "string" || !("parts" in anchor) || typeof asset === "string") throw Error("missing source references");
    const render = (parts: unknown) => {
      const doc = structuredClone(p.document);
      documentTextNodes(doc)[0].text = p.fromParts(block.id, parts);
      return articleDocumentHtml(p.restore(doc));
    };
    expect(render([asset, " 和 ", anchor])).toBe("<p>" + code + " 和 " + link + "</p><p>Other <code>foreign</code></p>");
    for (const invalid of [[anchor], [asset, anchor, asset], [anchor, ...anchor.parts, asset],
      [{ ...anchor, parts: ["moved"] }, ...anchor.parts, asset], [anchor, p.toParts(other).at(-1)],
      [anchor, { ...asset, parts: ["replaced"] }], [{ ...anchor, parts: [] }, asset]]) {
      expect(() => render(invalid)).toThrow();
    }
    expect(render(p.toParts(block))).toBe(html);
  }
});

// 629d02a — a model echo and a repeated label authored in the source have distinct outcomes.
it("retains exactly the authored label occurrences on each side of a link", () => {
  for (const label of ["参考指南", "Guide", "KV cache"]) for (const left of [true, false]) for (const right of [true, false]) {
    const html = "<p>。" + (left ? label : "") + '<a href="https://example.com/">' + label + "</a>" + (right ? label : "") + "。</p>";
    const prepared = prepareRewriteParagraphs(articleDocumentFromHtml(html));
    const [block] = documentTextNodes(prepared.document);
    const [link] = prepared.references(new Set([block.id]));
    block.text = "。" + label + link.open + label + link.close + label + "。";
    expect(articleDocumentHtml(prepared.restore(prepared.document))).toBe(html);
  }
});

// 2cc59e8, 4b13e48, faffc0b, 6f5d0bb — all 4³ corruption assignments, including no corruption.
it("repairs exactly the bad paragraph set once, preserving good translations and their ordering", async () => {
  const source = articleDocumentFromHtml([1, 2, 3].map(i => "<p>Source" + i + " <em>text</em></p>").join(""));
  for (let mask = 0; mask < 64; mask++) {
    const failures = [0, 1, 2].map(index => (mask >> (2 * index)) & 3);
    const damaged: string[] = [];
    const result = await rewriteArticleDocument(source, "Title", async (_, raw) => {
      const { section, repair } = JSON.parse(raw);
      const blocks: Array<{ id: string; text: string }> = section.blocks;
      if (repair) {
        expect(blocks.map(b => b.id)).toEqual(damaged);
        expect(repair.issues.map((issue: { paragraph: string }) => issue.paragraph).sort()).toEqual([...damaged].sort());
        expect(raw).not.toContain("discarded");
        return JSON.stringify({ blocks: blocks.reverse() });
      }
      return JSON.stringify({ blocks: blocks.flatMap((b, i) => {
        if (i === 0) return [{ id: b.id, text: "标题" }];
        const good = { id: b.id, text: b.text.replace("Source", "译文") };
        const defect = failures[i - 1];
        if (!defect) return [good];
        damaged.push(b.id);
        if (defect === 1) return [];
        if (defect === 2) return [good, { id: b.id, text: "discarded" }];
        return [{ id: b.id, text: good.text.replace(/⟦\/[^⟧]+⟧/, "") }];
      }).reverse() });
    }, signal, undefined, undefined, undefined, protocol);
    expect(result.rewrittenTitle).toBe("标题");
    expect(result.quality.requests).toBe(mask === 0 ? 1 : 2);
    expect(articleDocumentHtml(result.content)).toBe(failures.map((bad, i) =>
      "<p>" + (bad ? "Source" : "译文") + (i + 1) + " <em>text</em></p>").join(""));
  }
});

// RETIRED 408c047 ec1f956 — 9359240 removed mandatory planning and review.
// bda08ab, 4b13e48 — mixed failures share one repair budget, at every interruption point.
it("resumes only the unwritten suffix after one unsuccessful repair, without saving partial data", async () => {
  const paragraphs = Array.from({ length: 4 }, (_, i) => "<p>" + i + "x".repeat(3200) + "</p>").join("");
  const source = articleDocumentFromHtml(paragraphs);
  const sections = ["S1", "S2", "S3", "S4"];
  for (const [index, section] of sections.entries()) for (const invalid of ["{bad", '{"blocks":[]}', '{"blocks":[{"id":"private","text":"discard"}]}']) {
    const requests: string[] = [];
    let saved: DocumentCheckpoint | undefined;
    const rewrite = (fail: boolean) => rewriteArticleDocument(source, "Title", async (_, prompt) => {
      const input = JSON.parse(prompt);
      requests.push(input.section.id);
      expect(prompt).not.toContain("private");
      if (fail && input.section.id === section) return input.repair ? "{bad" : invalid;
      return JSON.stringify({ blocks: input.section.blocks });
    }, signal, undefined, saved, cp => { saved = cp; }, protocol);
    await expect(rewrite(true)).rejects.toThrow("已自动重试本节一次");
    expect(saved?.patches.length ?? 0).toBe(index);
    const previous = structuredClone(saved?.patches ?? []);
    expect(requests.splice(0)).toEqual([...sections.slice(0, index + 1), section]);
    expect(articleDocumentHtml((await rewrite(false)).content)).toBe(paragraphs);
    expect(requests).toEqual(sections.slice(index));
    expect(saved?.patches.slice(0, index)).toEqual(previous);
  }
});

// 7572c74, da1469f, f903012, b99625f — legacy blocks, repeated destinations, equivalent code spellings.
it("recovers original link targets and ordered assets regardless of response order and code fence length", () => {
  const url = "https://example.com/a_(b)?v=2#section";
  const source = ["A", "B", "C"].map((label, i) => ({
    id: "B" + (i + 1), text: "[" + label + "](<" + url + ">) ` code" + i + " ` $x_{" + i + "}$"
  }));
  const protectedBlocks = protectRewriteSection(source);
  for (const length of [1, 2, 3]) for (const first of [0, 1, 2]) for (const second of [0, 1, 2].filter(i => i !== first)) {
    const ticks = "`".repeat(length);
    const blocks = [first, second, 3 - first - second].map(i => {
      const { id, material } = protectedBlocks[i];
      return { id, text: rewriteModelText(material).replace("⟦" + material.atoms[0].id + "⟧", ticks + "code" + i + ticks) };
    });
    const restore = () => restoreRewriteBlocks(JSON.stringify({ blocks }), protectedBlocks);
    expect(restore()).toEqual(source.map(block => block.text));
    blocks[0].text = blocks[0].text.replace("code" + first, "code" + second);
    expect(restore).toThrow("asset-marker");
  }
});

// dfef079 — action recognition is local to each source-backed card.
it("removes translated read actions without swallowing repeated links or adjacent prose", () => {
  const url = "https://example.com/story";
  const link = (text: string) => '<a href="' + url + '">' + text + "</a>";
  for (const action of ["阅读完整文章", "阅读全部故事", "继续阅读", "Read more"]) for (const tag of ["h2", "h4"]) {
    const card = "<div>" + link('<img src="https://example.com/p.png">') + link("<" + tag + ">Story</" + tag + ">") + link(action) + "</div>";
    const prose = "<p>" + link(action) + "</p>";
    const doc = articleDocumentFromHtml(card + prose + card);
    expect(doc.children.map(node => node.type)).toEqual(["card", "element", "card"]);
    expect(articleDocumentHtml(doc).split(action)).toHaveLength(2);
  }
});

// f67834d — every compatible legacy checkpoint version crossed with each identity change.
it("reuses a completed legacy section only for unchanged source, title, address and settings", async () => {
  const contentHtml = "<p>" + "x".repeat(100) + "</p>";
  const article = { contentHtml, entryId: "entry", title: "Title", url: "https://example.com/p", renderProfile: "standard" as const };
  const job: ArticleRewrite = {
    entryId: "entry", jobId: "job", status: "running", completedChunks: 0, totalChunks: 1, updatedAt: 0,
    settings: { provider: "deepseek", model: "fixture", effort: "default" }
  };
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const identity = { sourceHash: digest(rewriteText(article)), title: article.title, url: article.url, settings: job.settings };
  for (const version of [6, 7, 8, 9, 10, 11]) for (const change of ["none", "source", "title", "url", "settings"]) {
    const key = digest(JSON.stringify({ ...identity, version }));
    const html = change === "source" ? contentHtml.replace("x", "y") : contentHtml;
    const result = await generateRewrite({
      ...article, contentHtml: html, document: articleDocumentFromHtml(html),
      title: change === "title" ? "Other" : article.title, url: change === "url" ? article.url + "2" : article.url
    }, change === "settings" ? { ...job, settings: { ...job.settings, model: "other" } } : job, {
      hasLegacyCheckpoint: () => true, checkpoint: (_, current) => current === key ? ["旧稿"] : [],
      checkpointDocument: () => undefined, structuredCheckpoint: () => undefined,
      saveCheckpoint() {}, saveStructuredCheckpoint() {}
    }, async (_, prompt) => JSON.stringify({ blocks: JSON.parse(prompt).section.blocks }), signal, () => {});
    const compatible = version >= 7 && version <= 10 && change === "none";
    expect(result.quality.requests).toBe(compatible ? 0 : 1);
    expect("markdown" in result ? result.markdown : articleDocumentHtml(result.content)).toBe(compatible ? "旧稿" : html);
  }
});
