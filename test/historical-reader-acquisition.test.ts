import { afterEach, expect, it, vi } from "vitest";
import { AccessChallengeError } from "../src/main/access-challenge";
import { articleDocumentFromHtml } from "../src/main/article-document";
import { ArticleReader } from "../src/main/article-reader";
import { hasFeedSignature } from "../src/main/feed";
import { feedDocumentMode } from "../src/main/feed-document";
import { initialMainWindowSize } from "../src/main/main-window-lifecycle";
import { HttpStatusError, type PublicHttpClient } from "../src/main/http";
import { inspectSavedReader } from "../src/main/reader-audit";
import { type ReaderDiagnostic } from "../src/main/reader-diagnostics";
import { observeRenderResources } from "../src/main/render-resource-readiness";
import { RenderedPageHttpError } from "../src/main/rendered-document";
import { RobotsDisallowedError } from "../src/main/robots";
import { readerLanguageChoices } from "../src/shared/reader-languages";
import type { Entry, ReaderArticle, Source } from "../src/shared/types";

const url = "https://publisher.example/post";
const feed = "https://publisher.example/feed";
const entry = {id: "entry", sourceId: "s", title: "Article", url, canonicalUrl: url,
  summary: "A local introduction to the article that is still available."} as Entry;
const saved: ReaderArticle = {entryId: entry.id, title: entry.title, url, renderProfile: "standard", contentHtml: "<p>Saved</p>"};

afterEach(() => vi.useRealTimers());

// 8c9733f
it("requires a terminal, self-referencing continuation independently of length or inline formatting", () => {
  for (const href of [url, url + "#more", url + "?edition=other"]) {
    for (const label of ["Read more", "[…]", "继续阅读", "Related"]) {
      for (const tail of [" \n", "<p>After</p>"]) {
        for (const depth of [0, 1, 4]) {
          const link = `<a href="${href}">${label}</a>`;
          const doc = articleDocumentFromHtml("x".repeat(1 + 1000 * depth) + "<strong>".repeat(depth) + link + "</strong>".repeat(depth) + tail);
          const excerpt = !tail.trim() && !href.includes("?") && label !== "Related";
          expect(feedDocumentMode(doc, url), link).toBe(excerpt ? "feed_excerpt" : "feed_body");
        }
      }
    }
  }
});

// f22f0fc
it("recognizes styled XML only at the root for every short comment and instruction sequence", () => {
  for (let mask = 0; mask < 16; ++mask) {
    const prolog = Array.from({length: 4}, (_, i) => mask & (1 << i) ? "<!-- comment -->" : '<?xml-stylesheet href="feed.xsl"?>').join("\n");
    for (const root of ["feed", "rss", "rdf:RDF"]) {
      const xml = `<${root}></${root}>`;
      expect(hasFeedSignature(prolog + xml)).toBe(true);
      expect(hasFeedSignature(prolog + "<html>" + xml + "</html>")).toBe(false);
    }
  }
});

// 292a080 4446cb1 db99b42 056bda5 a56fc2d 7144084
it("keeps denial diagnostics and subscription quality distinct, then tries the original on the next read", async () => {
  const denials = [
    [new AccessChallengeError(), "access_challenge"], [new RobotsDisallowedError(), "robots_disallowed"],
    [new HttpStatusError(401), "http"], [new HttpStatusError(403), "http"]
  ] as const;
  for (const [error, reason] of denials) {
    for (const kind of ["rss", "generic"] as const) {
      for (const matched of [false, true]) {
        const source = {id: "s", kind, url: feed, extractionRule: {version: 1, feedUrl: feed}} as Source;
        const link = matched ? url : url + "?edition=other";
        const getText = vi.fn(async (requested: string) => {
          if (requested === url) throw error;
          const item = `<item><title>Article</title><link>${link}</link><description><![CDATA[<p>${"Supplied prose. ".repeat(20)}</p>]]></description></item>`;
          return {url: feed, status: 200, contentType: "application/rss+xml", text: `<rss version="2.0"><channel><title>Feed</title>${item}</channel></rss>`};
        });
        const renderer = {render: vi.fn()};
        const reader = new ArticleReader({getText} as unknown as PublicHttpClient, renderer);
        const diagnostics: ReaderDiagnostic[] = [];
        const result = reader.read(entry, source, {onDiagnostic: d => diagnostics.push(d)});
        if (!matched && kind === "generic") await expect(result).rejects.toBe(error);
        else expect((await result).contentMode).toBe(matched ? "feed_body" : "feed_summary");
        expect(diagnostics[0]).toEqual({stage: "static", reason, ...(error instanceof HttpStatusError ? {status: error.status} : {})});
        getText.mockResolvedValueOnce({url, status: 200, contentType: "text/html",
          text: `<div data-permalink-context="${url}"><p>${"Original prose. ".repeat(30)}</p></div>`});
        const article = await reader.read(entry, source);
        expect(article.contentHtml).toContain("Original prose.");
        expect(getText.mock.calls.map(([requested]) => requested)).toEqual([url, feed, url]);
        expect(renderer.render).not.toHaveBeenCalled();
      }
    }
  }
});

// c24f4b7
it("uses a saved Follow summary only on a confirmed 403 and with enough visible text", async () => {
  for (const status of [401, 403, 404, 429, 503]) {
    for (const length of [0, 23, 24, 500]) {
      const failure = new RenderedPageHttpError(status);
      const getText = vi.fn(), render = vi.fn();
      const reader = new ArticleReader({getText} as unknown as PublicHttpClient, {render}, async () => { throw failure; });
      const result = reader.read({...entry, summary: "中".repeat(length)}, {kind: "zhihu_follow"} as Source);
      if (status === 403 && length >= 24) await expect(result).resolves.toMatchObject({contentMode: "source_summary"});
      else await expect(result).rejects.toBe(failure);
      expect(getText).not.toHaveBeenCalled();
      expect(render).not.toHaveBeenCalled();
    }
  }
});

// 9b3d914
it("accounts for each unique stored image including cover across all three-state assignments", () => {
  const media = ["cover", "first", "last"].map(name => url + "/" + name + ".png");
  const document = articleDocumentFromHtml([media[1], media[2], media[1]].map(src => `<img src="${src}">`).join(""));
  for (let code = 0; code < 27; code++) {
    const states = media.map((_, i) => Math.floor(code / 3 ** i) % 3);
    for (const contentMode of [undefined, "feed_body", "feed_excerpt"] as const) {
      const store = {
        read: () => ({...saved, contentHtml: "", document, contentMode, coverImageUrl: media[0]}),
        imageBytes: (_id: string, src: string) => {
          const state = states[media.indexOf(src)];
          if (state === 2) throw new Error("Unreadable media");
          return state === 1 ? {mime: "image/png", bytes: Buffer.from([1])} : undefined;
        }
      };
      const count = (value: number) => states.filter(s => s === value).length;
      expect(inspectSavedReader(store, entry.id)).toEqual({document: "saved",
        quality: !contentMode ? "original" : contentMode === "feed_body" ? "feed" : "excerpt",
        images: {total: 3, stored: count(1), missing: count(0), invalid: count(2)}});
    }
  }
});

// 806f936 f7083ac
it("keeps one choice per supported language and preserves every live entry at cache capacity", () => {
  const reader = new ArticleReader({} as PublicHttpClient, {render: vi.fn()});
  const languages = ["en", "zh", "fr", "zh", "en", "ja"];
  for (let i = 0; i < 240; i++) {
    const variants = languages.map((language, j) => ({language, label: language, url: url + "/" + i + "/" + j}));
    const current = variants[i % variants.length];
    const choices = readerLanguageChoices(variants, current.url, current.language);
    expect(choices.map(item => item.language).sort()).toEqual(["en", "zh"]);
    if (["en", "zh"].includes(current.language)) expect(choices).toContain(current);
    reader.restoreSavedArticle({...entry, id: String(i)}, {...saved, entryId: String(i), url: current.url, activeLanguage: current.language, languageVariants: choices});
  }
  for (let i = 0; i < 240; i++) {
    const selected = url + "/" + i + "/" + (i % languages.length === 3 ? 3 : 1);
    expect(reader.assertLanguageVariant(String(i), selected).variant.language).toBe("zh");
  }
});

// 5002ef9 01e1c59 53cb5d0
it("caps hydration waits for pending content resources without delaying a ready page for media", async () => {
  vi.useFakeTimers();
  for (const resourceType of ["script", "xhr", "stylesheet", "font", "image", "media"]) {
    for (const budget of [0, 199, 805, 12_500]) {
      let start!: (details: {id: number; resourceType: string}, callback: () => void) => void;
      const tracker = observeRenderResources({onBeforeRequest: (fn: typeof start) => {start = fn;}, onCompleted() {}, onErrorOccurred() {}} as never);
      start({id: 1, resourceType}, () => {});
      const before = Date.now();
      const waiting = tracker.wait(undefined, budget).then(() => Date.now() - before);
      await vi.runAllTimersAsync();
      expect(await waiting, resourceType).toBe(Math.min(budget, ["script", "xhr", "stylesheet"].includes(resourceType) ? 12000 : 800));
      tracker.dispose();
    }
  }
});

// 8de567e
it("fits new windows to independent work-area constraints, including either side of every breakpoint", () => {
  for (const width of [640, 859, 860, 861, 1299, 1300, 1301, 2560]) {
    for (const height of [480, 599, 600, 601, 799, 800, 801, 1600]) {
      const size = initialMainWindowSize({width, height});
      expect(size.width).toBe(width < 1300 ? width : 1300);
      expect(size.height).toBe(height < 800 ? height : 800);
      expect(size.minWidth).toBe(width < 860 ? width : 860);
      expect(size.minHeight).toBe(height < 600 ? height : 600);
      expect(initialMainWindowSize(size)).toEqual(size);
    }
  }
});
