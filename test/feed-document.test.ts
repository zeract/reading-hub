import { expect, it } from "vitest";
import { articleDocumentFromHtml } from "../src/main/article-document";
import { feedDocumentMode } from "../src/main/feed-document";
const url = "https://blog.example/one";
const mode = (suffix: string) => feedDocumentMode(articleDocumentFromHtml("<p>Article opening.</p>" + suffix), url);

it.each(["[...]", "[…]", "继续阅读", "Read more", "Read full article"])("uses an explicit final continuation link %s", label => {
  expect(mode(`<div><p><a href="${url}?utm_source=feed"><strong>${label}</strong></a></p></div> \n`)).toBe("feed_excerpt");
});
it.each(["[...]","<code>[...]</code>",`<a href="${url}">Related</a>`,`<a href="${url}?id=2">Read more</a>`,
  `<a href="${url}">[...]</a><p>More paragraphs</p>`,`<blockquote><a href="${url}">Read more</a></blockquote>`])("does not infer an excerpt from %s", suffix => {
  expect(mode(suffix)).toBe("feed_body");
});
