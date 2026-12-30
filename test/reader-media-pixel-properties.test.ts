import { load } from "cheerio";
import { expect, it } from "vitest";
import { withArticleDocument } from "../src/main/article-document";
import { articleImageUrls } from "../src/main/persistence/article-store";
import { extractReaderArticle } from "../src/main/reader-extraction";
import { articleDocumentImageUrls } from "../src/shared/article-document";
import type { Entry } from "../src/shared/types";

const page = "https://journal.example/post";
const cover = "https://media.example/cover.jpg";
const image = "https://media.example/diagram.png";
const pixel = "https://stats.example/collect/?pid=123&fmt=gif";
const tiny = 'width="1" height="1"';
const wrap = (html: string, noscript: boolean) => noscript ? `<noscript>${html}</noscript>` : html;

function check(body: string, visible: string[], metadata = true) {
  const head = metadata ? `<meta property="og:image" content="${cover}">` : "";
  const html = `<html><head>${head}</head><body><div data-permalink-context="${page}">
    <p>${"Article prose. ".repeat(24)}</p>${body}</div></body></html>`;
  const article = extractReaderArticle(html, page, { id: "item", title: "Article", url: page } as Entry)!.article;
  const expectedCover = metadata && !visible.length ? cover : undefined;
  const expectedUrls = expectedCover ? [expectedCover] : [...new Set(visible)];
  const $ = load(article.contentHtml);
  expect($("img").toArray().map(node => node.attribs.src), body).toEqual(visible);
  expect(article.coverImageUrl, body).toBe(expectedCover);
  const saved = withArticleDocument(article);
  expect(saved.document!.cover, body).toBe(expectedCover);
  expect(articleDocumentImageUrls(saved.document!), body).toEqual(expectedUrls);
  expect(articleImageUrls(saved), body).toEqual(expectedUrls);
}

// 2e9b30a. Use the same URL for real content and empty, explicitly sized placeholders.
it.each([false, true])("excludes explicitly tiny placeholders before selecting and registering covers (noscript %s)", noscript => {
  for (const width of [1, 0]) for (const height of [1, 0]) {
    for (const dimensions of [
      `width="${width}" height="${height}"`,
      `style="height: ${height}px; width: ${width}px"`,
      `width="${width}" style="height:${height}px"`
    ]) {
      for (const src of [pixel, image]) {
        check(wrap(`<img src="${src}" ${dimensions} alt="">`, noscript), []);
      }
    }
  }
  check(wrap(`<img src="${image}" style="width:0;height:0">`, noscript), [], false);
});

it.each([false, true])("keeps incomplete or overridden size evidence and meaningful images (noscript %s)", noscript => {
  for (const attributes of [
    "", 'width="1"', 'height="1"', 'width="1" height="80"', 'width="20" height="1"',
    'width="1%" height="1%"', 'style="width:1%;height:1%"', 'style="width:1em;height:1em"',
    'style="max-width:1px;max-height:1px"',
    `${tiny} style="width:320px;height:auto"`, `${tiny} style="height:20%"`,
    `${tiny} alt="A one-pixel illustration"`, `${tiny} alt=" " title="Sample"`, `${tiny} aria-label="Sample"`
  ]) check(wrap(`<img src="${pixel}" ${attributes}>`, noscript), [pixel]);
  check(`<figure>${wrap(`<img src="${image}" ${tiny}>`, noscript)}<figcaption>Sample</figcaption></figure>`, [image]);
});

it("keeps sibling order across runs of empty noscript replacements", () => {
  const empty = wrap(`<img src="${pixel}" ${tiny}>`, true);
  const photo = wrap(`<img src="${image}">`, true);
  for (const gap of ["", " ", "<!-- comment -->"]) {
    const run = [empty, empty, empty].join(gap);
    check(run, []);
    check(run + gap + photo + gap + run, [image]);
  }
});

it.each([false, true])("keeps declared candidates despite placeholder dimensions (noscript %s)", noscript => {
  for (const attr of ["data-src", "data-original", "data-lazy-src", "data-actualsrc", "data-original-src", "srcset", "data-srcset", "data-lazy-srcset"]) {
    const candidate = attr.endsWith("srcset") ? `${image} 800w` : image;
    check(wrap(`<img src="${pixel}" ${tiny} ${attr}="${candidate}">`, noscript), [image]);
  }
});

it("preserves each authored position of the same URL while omitting its tiny placeholder", () => {
  const photo = `<img src="${image}">`;
  const placeholder = `<img src="${image}" ${tiny}>`;
  for (const noscript of [false, true]) {
    check(`${photo}<p>Between.</p>${wrap(placeholder, noscript)}<p>Again.</p>${photo}`, [image, image]);
  }
  check(`<picture><source srcset="${image} 2x"><img src="${pixel}" ${tiny}></picture>`, [image]);
});
