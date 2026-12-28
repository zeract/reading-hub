import type { Cheerio, CheerioAPI } from "cheerio";
import type { Element } from "domhandler";
import { publicDocumentUrl } from "./html-document-url";
import { isNodeWithinRoot } from "./reader-html";

const noteReference = '[role="doc-noteref"], [data-footnote-ref], [rel~="footnote"], .footnote, .footnote-ref, .footnote-reference';
const noteTarget = '[role="doc-footnote"], [role="doc-endnote"], .footnote, .footnote-item, .footnote-definition';
const noteList = '[role="doc-endnotes"], [data-footnotes], .footnotes, .footnote-list';
const backReference = '[role="doc-backlink"], [data-footnote-backref], [rel~="reversefootnote"], .footnote-backref, .footnote-back, .reversefootnote';

/** A fragment is a local link only in the exact document it addresses. Do
 * not collapse different queries, hash routes or links resolved by <base>. */
function localFragment(raw: string | undefined, baseUrl: string, page: string): string | undefined {
  const url = publicDocumentUrl(raw, baseUrl);
  if (!url?.startsWith(page + "#")) return;
  const hash = url.slice(page.length + 1);
  if (!hash || hash.length > 4096 || hash.startsWith("/") || hash.startsWith("!/")) return;
  try { return decodeURIComponent(hash); } catch { return; }
}

/** Keep node identity while origin attributes are available, then install
 * reader-owned keys only on pairs that survived sanitization. No author ID
 * is used as a CSS selector, DOM identifier or navigation instruction. */
export function captureReaderReferences($: CheerioAPI, root: Cheerio<Element>, pageUrl: string, baseUrl: string) {
  const links = root.find('a[href*="#"], sup[role="doc-noteref"][aria-describedby]');
  if (!links.length) return;
  const resolved = publicDocumentUrl(pageUrl, pageUrl);
  if (!resolved || /^#!?\//.test(new URL(resolved).hash)) return;
  const page = resolved.split("#", 1)[0];
  const targets = new Map<string, Element | null>();
  root.find("[id], a[name]").each((_, node) => {
    for (const id of [node.attribs.id, node.name === "a" && node.attribs.name]) {
      if (!id || id.length > 4096) continue;
      targets.set(id, targets.has(id) && targets.get(id) !== node ? null : node);
    }
  });
  const pairs: { link: Element; target: Element; note: boolean; back: boolean }[] = [];
  links.each((_, link) => {
    const source = $(link);
    const id = link.name === "sup" ? source.attr("aria-describedby") : localFragment(source.attr("href"), baseUrl, page);
    if (!id) return;
    let target = targets.get(id);
    if (!target || target === link || source.closest("pre,code").length) return;
    const destination = $(target);
    if (destination.parents("pre,code").length) return;
    if (source.closest("h1,h2,h3,h4,h5,h6").get(0) === target) {
      source.replaceWith(source.contents());
      return;
    }
    const back = source.is(backReference);
    const note = !back && (source.is(noteReference) || destination.is(noteTarget)
      || destination.parents(noteList).length > 0
      || (/^(?:fn|footnote)(?:[:_-]|\d)/i.test(id) && (source.parents("sup").length > 0 || destination.closest("li").length > 0)));
    // A named, empty marker often opens a footnote. Preview its own note
    // block, never a neighbouring list item or the entire notes section.
    if (note && destination.is("a,span") && !destination.contents().length) {
      const block = destination.closest("li,p,dd").get(0);
      if (block?.type === "tag") target = block;
    }
    // Section wrappers and named anchors are normally unwrapped by the
    // sanitizer. Keep an inert position marker, without adding link text.
    if (target.name === "section") target.name = "div";
    if (target.name === "a" && !target.attribs.href) target.name = "span";
    pairs.push({ link, target, note, back });
  });
  return () => {
    const assigned = new Map<Element, string>();
    for (const { link, target, note, back } of pairs) {
      if (!isNodeWithinRoot(root, link) || !isNodeWithinRoot(root, target)) continue;
      const key = assigned.get(target) ?? "r" + (assigned.size + 1);
      assigned.set(target, key);
      $(target).attr("data-reader-target", key);
      $(link).attr("data-reader-ref", key);
      if (note) $(target).attr("data-reader-note", "true");
      if (back) $(link).attr("data-reader-backref", "true");
      if (link.name === "sup") $(link).attr({ role: "link", tabindex: "0" });
    }
  };
}
