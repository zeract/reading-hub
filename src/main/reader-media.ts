import { load, type Cheerio } from "cheerio";
import type { Element } from "domhandler";
import { parseSrcset } from "../shared/srcset";
import { publicDocumentUrl as safeUrl } from "./html-document-url";
import { normalText } from "./reader-html";
const GENERATED_IMAGE_SIZE = /-(\d{1,5})x(\d{1,5})(?=\.[a-z0-9]{2,5}$)/i;
const ORIGINAL_SOURCES = ["data-original", "data-original-src", "data-reader-noscript-src"];
const RESOLUTION_SETS = ["data-srcset", "data-lazy-srcset", "data-reader-picture-srcset", "data-reader-noscript-srcset", "srcset"];
const LAZY_SOURCES = ["data-actualsrc", "data-src", "data-lazy-src"];
const IMAGE_ALTERNATIVES = [...ORIGINAL_SOURCES, ...RESOLUTION_SETS, ...LAZY_SOURCES];

// An empty list is transparent spacing. Undefined ends a run, including
// authored text nodes that element-only sibling traversal would skip.
function mediaImages($: ReturnType<typeof load>, node: any, allowWrappers: boolean): any[] | undefined {
  if (node.type === "comment" || (node.type === "text" && !node.data.trim()) || node.name === "source") return [];
  if (node.name === "img") return [node];
  if (!allowWrappers || !["a", "span", "div", "picture"].includes(node.name)) return;
  const wrapper = $(node);
  if (!normalText(wrapper.text()) && !wrapper.find("figure, figcaption, video").length) return wrapper.find("img").toArray();
}

// Inspect the authored dimensions before noscript expansion or sanitization
// discards them. Never infer a beacon from the URL, host or position.
function isEmptyPixel(image: Cheerio<Element>, container = image): boolean {
  const style = image.attr("style")?.split(";").map(s => s.trim()) ?? [];
  const tiny = (axis: "width" | "height") => {
    const rules = style.filter(s => s.split(":")[0].trim().toLowerCase() === axis);
    if (rules.length) return rules.every(s => /^(?:width|height)\s*:\s*(?:0|[01]px)\s*(?:!important)?$/i.test(s));
    return /^[01]$/.test(image.attr(axis)?.trim() || "");
  };
  if (!tiny("width") || !tiny("height")) return false;
  if (["alt", "title", "aria-label", ...IMAGE_ALTERNATIVES].some(name => normalText(image.attr(name) || ""))) return false;
  return ![image, container].some(node => node.closest("picture,a").length
    || normalText(node.closest("figure").find("figcaption").text()));
}

/** Hydrates common lazy-image and <picture> patterns before stripping markup. */
export function hydrateLazyImages($: ReturnType<typeof load>, root: any, pageUrl: string): void {
  root.find("img").each((_index: number, node: any) => {
    if (isEmptyPixel($(node))) $(node).remove();
  });
  root.find("picture").each((_index: number, node: any) => {
    const picture = $(node);
    const image = picture.find("img").first();
    const sources = picture.find("source").toArray().map((item: any) => $(item).attr("data-srcset") || $(item).attr("srcset")).filter(Boolean);
    // <source> nodes disappear during sanitisation. Retain every declared
    // resolution set, not just the first (often mobile-only) source.
    if (image.length && sources.length && !image.attr("data-reader-picture-srcset")) image.attr("data-reader-picture-srcset", sources.join(", "));
  });

  root.find("noscript").each((_index: number, node: any) => {
    const fallback = load($(node).text() || $(node).html() || "", {}, false);
    const fallbackImages = fallback("img");
    if (!fallbackImages.length) return;
    const candidates: any[] = [];
    for (const direction of ["prev", "next"] as const) {
      for (let sibling = node[direction]; sibling; sibling = sibling[direction]) {
        const images = mediaImages($, sibling, true);
        if (!images) break;
        candidates.push(...images);
      }
    }
    const previousImage = $(node).prev("img").filter((_index, image) => candidates.includes(image));
    const candidateImages = candidates.map(sibling => $(sibling));
    const replacement = $("<div>");
    fallbackImages.each((_fallbackIndex, fallbackNode) => {
      const fallbackImage = fallback(fallbackNode);
      if (isEmptyPixel(fallbackImage, $(node))) return;
      const fallbackSources = imageSources(fallbackImage, pageUrl);
      const [fallbackSrc] = fallbackSources;
      if (!fallbackSrc) return;
      const fallbackKeys = fallbackSources.map(imageAssetKey);
      const equivalentSibling = candidateImages.find(image => {
        const keys = imageSources(image, pageUrl).map(imageAssetKey);
        return fallbackKeys.includes(keys[0]) || keys.includes(fallbackKeys[0]);
      });
      // WordPress can put the static fallback before a lazy sibling. Merge
      // only an equivalent asset; adjacency alone does not establish identity.
      const targetImage = equivalentSibling || (previousImage.length && !imageSource(previousImage, pageUrl) ? previousImage : undefined);
      if (targetImage) {
        const currentSrc = imageSource(targetImage, pageUrl);
        if (!equivalentSibling || (imageAssetKey(currentSrc) === imageAssetKey(fallbackSrc) && imageVariantScore(fallbackSrc) > imageVariantScore(currentSrc))) {
          targetImage.attr("data-reader-noscript-src", fallbackSrc);
        }
        const srcset = fallbackImage.attr("data-srcset") || fallbackImage.attr("srcset");
        if (srcset && !targetImage.attr("data-reader-noscript-srcset")) targetImage.attr("data-reader-noscript-srcset", srcset);
        const alt = normalText(fallbackImage.attr("alt") || "");
        if (alt && !normalText(targetImage.attr("alt") || "")) targetImage.attr("alt", alt);
        return;
      }
      // Keep every distinct fallback in author order. Copy only validated
      // image data, never the fallback's links, event handlers, or wrappers.
      const image = $("<img>");
      image.attr("src", fallbackSrc);
      const alt = normalText(fallbackImage.attr("alt") || "");
      if (alt) image.attr("alt", alt);
      replacement.append(image);
    });
    const images = replacement.children();
    // Replacing with an empty collection breaks Cheerio's sibling links.
    if (images.length) $(node).replaceWith(images);
    else $(node).remove();
  });
  removeLocalDuplicateImages($, root, pageUrl);
}

/**
 * A source can contain both an accessible fallback and a client-side image in
 * one figure. Dedupe only inside one media container (or direct siblings), so
 * an author can still intentionally use the same illustration in two separate
 * figures elsewhere in the article.
 */
function removeLocalDuplicateImages($: ReturnType<typeof load>, root: any, pageUrl: string): void {
  root.find("figure, picture").each((_index: number, node: any) => removeDuplicateImagesIn($, $(node), pageUrl));
  root.children().each((_index: number, node: any) => {
    const container = $(node);
    if (container.is("figure, picture")) return;
    const images = container.children("img");
    if (images.length > 1) removeDuplicateImagesIn($, container, pageUrl, true);
  });
}

function removeDuplicateImagesIn($: ReturnType<typeof load>, container: any, pageUrl: string, directOnly = false): void {
  const seen = new Map<string, any>();
  for (const node of container.contents().toArray()) {
    const images = mediaImages($, node, !directOnly);
    if (!images) { seen.clear(); continue; }
    for (const candidate of images) {
      const image = $(candidate);
      const src = imageSource(image, pageUrl);
      const key = imageAssetKey(src);
      if (!key) continue;
      const previous = seen.get(key);
      if (!previous) { seen.set(key, image); continue; }
      const keepNew = imageVariantScore(src) > imageVariantScore(imageSource(previous, pageUrl));
      const kept = keepNew ? image : previous;
      const removed = keepNew ? previous : image;
      if (!normalText(kept.attr("alt") || "") && normalText(removed.attr("alt") || "")) kept.attr("alt", removed.attr("alt"));
      const parentLink = removed.parent("a");
      removed.remove();
      if (parentLink.length && !parentLink.find("img").length && !normalText(parentLink.text())) parentLink.remove();
      if (keepNew) seen.set(key, image);
    }
  }
}

/**
 * Metadata is a fallback illustration, not authored body content. Social cards
 * can be crops or separately named exports of a body image, so URL identity
 * cannot establish whether adding one would duplicate the publisher's layout.
 * Preserve the body and only supplement image-free articles after sanitization.
 */
export function selectReaderCover(contentHtml: string, candidate?: string): string | undefined {
  return candidate && !isPlaceholderCover(candidate) && !load(contentHtml)("img, video").length ? candidate : undefined;
}

/** Notion uses plain colour assets as a social-card fallback, not as artwork. */
function isPlaceholderCover(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.hostname === "notion.so" || url.hostname.endsWith(".notion.so"))
      && /\/images\/page-cover\/solid_[a-z0-9_-]+\.(?:png|jpe?g|webp)$/i.test(url.pathname);
  } catch {
    return false;
  }
}

function imageUrlKey(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    url.hash = "";
    return url.toString();
  } catch {
    return value;
  }
}

/**
 * A CMS commonly emits the same original image in several generated sizes,
 * for example `Figure1.png` and `Figure1-625x125.png`. These are one visual
 * asset when they coexist in a single article image block. Keep the exact URL
 * for rendering, but compare their stable asset identity for deduplication.
 */
function imageAssetKey(value: string | undefined): string | undefined {
  const key = imageUrlKey(value);
  if (!key) return undefined;
  try {
    const url = new URL(key);
    url.pathname = url.pathname.replace(GENERATED_IMAGE_SIZE, "");
    return url.toString();
  } catch {
    return key.replace(/-\d{1,5}x\d{1,5}(?=\.[a-z0-9]{2,5}(?:[?#]|$))/i, "");
  }
}

/** Compare only variants already proven equivalent inside one media block. */
function imageVariantScore(value: string | undefined): number {
  if (!value) return 0;
  try {
    const match = GENERATED_IMAGE_SIZE.exec(new URL(value).pathname);
    return match ? Number(match[1]) * Number(match[2]) : Number.MAX_SAFE_INTEGER;
  } catch {
    return 0;
  }
}

export function imageSource(element: any, pageUrl: string): string | undefined {
  return imageSources(element, pageUrl)[0];
}

/** Ordered, validated candidates retain the publisher's image equivalence. */
function imageSources(element: any, pageUrl: string): string[] {
  const srcsets = RESOLUTION_SETS.map(name => element.attr(name));
  const parentLink = element.closest("a");
  const linkedImage = parentLink.length && parentLink.find("img").length === 1 && !normalText(parentLink.text())
    ? safeUrl(parentLink.attr("href"), pageUrl) : undefined;
  const linkedOriginal = linkedImage && /\.(?:avif|gif|jpe?g|png|webp)$/i.test(new URL(linkedImage).pathname) ? linkedImage : undefined;
  const values = [
    // An image-only link to an image file explicitly names the full-sized
    // media, unlike a link to an article or an unrelated download.
    linkedOriginal,
    ...ORIGINAL_SOURCES.map(name => element.attr(name)),
    // A srcset describes resolution variants of the same image. The reader
    // has no viewport-specific source selection to preserve, so retain its
    // largest safe candidate instead of a lazy loader's lower-resolution
    // data-src placeholder.
    ...srcsets.flatMap((srcset) => parseSrcset(srcset))
      .sort((left, right) => (right.width ?? right.density ?? 1) - (left.width ?? left.density ?? 1))
      .map((candidate) => candidate.url),
    ...LAZY_SOURCES.map(name => element.attr(name)),
    element.attr("src")
  ];
  return [...new Set(values.map((value) => safeUrl(value, pageUrl)).filter((value): value is string => Boolean(value)))];
}
