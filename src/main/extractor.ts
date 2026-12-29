import { isRecruitmentContext, isRecruitmentUrl } from "./content-eligibility";
import { load } from "cheerio";
import { adjacentPublicationDate, cardPublicationDate, isMetadataField, nodeDateValue, repeatedLinkDates, standaloneDate } from "./publication-metadata";
import { htmlDocumentBaseUrl, publicDocumentUrl } from "./html-document-url";
import { isManualExtractionRule } from "./extraction-rule";
import { compactText, parsePublishedAt } from "../shared/text";
import { canonicalizeContentUrl, isTaxonomyUrl } from "../shared/url";
import type { CalibrationCandidate, ExtractionRule, RawEntry } from "../shared/types";

type ExtractionContext = ReturnType<typeof extractionContext>;

function extractionContext($: ReturnType<typeof load>, pageUrl: string) {
  let dates: ReturnType<typeof repeatedLinkDates> | undefined;
  return { pageUrl, baseUrl: htmlDocumentBaseUrl($, pageUrl), get datedRows() { return dates ??= repeatedLinkDates($); } };
}

export interface ExtractionResult {
  title: string;
  entries: RawEntry[];
  rule?: ExtractionRule;
  confidence: number;
  fallback: boolean;
}

export function extractGenericPage(html: string, pageUrl: string, existingRule?: ExtractionRule): ExtractionResult {
  const $ = load(html);
  const urls = extractionContext($, pageUrl);
  const pageTitle = compactText($("meta[property='og:title']").attr("content") || $("title").text(), 180) || new URL(pageUrl).hostname;
  const manual = isManualExtractionRule(existingRule);
  const jsonLdEntries = manual ? [] : extractJsonLd($, urls.baseUrl);
  if (jsonLdEntries.length >= 1) {
    return { title: pageTitle, entries: jsonLdEntries, confidence: jsonLdEntries.length >= 2 ? 0.91 : 0.7, fallback: false };
  }

  if (existingRule?.itemRootSelector) {
    const entries = extractUsingRule($, urls, existingRule);
    if (manual) return { title: pageTitle, entries, rule: withAutomaticRuleRevision(existingRule), confidence: entries.length ? 0.88 : 0, fallback: !entries.length };
    const detected = detectRepeatedItems($, urls);
    if (shouldReplaceAutomaticRule($, urls, existingRule, entries, detected)) {
      const result = extractionResultFromDetected(pageTitle, detected);
      if (existingRule.rendererRequired && result.rule) result.rule = { ...result.rule, rendererRequired: true };
      return result;
    }
    if (entries.length) return { title: pageTitle, entries, rule: withAutomaticRuleRevision(existingRule), confidence: 0.88, fallback: false };
    const fallback = openGraphFallback($, urls, pageTitle);
    return { title: pageTitle, entries: fallback ? [fallback] : [], confidence: fallback ? 0.2 : 0, fallback: true };
  }

  const detected = detectRepeatedItems($, urls);
  if (detected.entries.length) return extractionResultFromDetected(pageTitle, detected);

  const fallback = openGraphFallback($, urls, pageTitle);
  return { title: pageTitle, entries: fallback ? [fallback] : [], confidence: fallback ? 0.2 : 0, fallback: true };
}

/**
 * Early versions could save a narrow link-path rule (for example only
 * `/openstack/` posts on a blog archive), or a broad `li` rule that captures
 * a publication bibliography before a named Blog Posts section. On later
 * refreshes that rule used to prevent the now-better detector from seeing the
 * intended archive. Confirmed rules retain ownership even without field
 * selectors. Legacy rules retain the conservative ownership fallback.
 */
export const AUTOMATIC_RULE_REVISION = 8;
/**
 * Bump this only when the page-level publish-date parser gains a new safe
 * capability. Generic sources then make one unconditional request so entries
 * collected by an older parser can gain their real publication dates.
 */
export const PUBLICATION_DATE_REVISION = 3;

function withAutomaticRuleRevision(rule: ExtractionRule): ExtractionRule {
  return { ...rule, selection: isManualExtractionRule(rule) ? "manual" : "automatic", autoRepairRevision: AUTOMATIC_RULE_REVISION };
}

export function withPublicationDateRevision(rule?: ExtractionRule): ExtractionRule {
  const base = rule ?? { version: 1 };
  return base.publicationDateRevision === PUBLICATION_DATE_REVISION ? base : { ...base, publicationDateRevision: PUBLICATION_DATE_REVISION };
}

function shouldReplaceAutomaticRule(
  $: ReturnType<typeof load>,
  urls: ExtractionContext,
  rule: ExtractionRule,
  current: RawEntry[],
  detected: DetectedItems
): boolean {
  if (!detected.rule || detected.confidence < 0.7) return false;
  if (isManualExtractionRule(rule)) return false;
  // A saved automatic broad list (`li`, for example) may accidentally
  // collect a bibliography from a personal homepage.  A named Blog Posts
  // section is a more specific replacement even while it has one post.
  if (detected.semanticSection === "blog") return true;
  // A title link and a "read more" / "details" control commonly point at
  // the same article. A saved selector that treats each anchor as an item is
  // not a card rule: persistence can otherwise see the CTA after the title
  // and overwrite useful metadata. Only repair it when a non-anchor card
  // candidate covers the same targets and is demonstrably richer. Valid
  // whole-card anchors do not have this conflicting-target shape.
  if (hasRepeatedCallToActionTarget($, urls, $(rule.itemRootSelector!).toArray())) {
    return isCardContainerRule($, detected.rule)
      && coversSameTargets(current, detected.entries)
      && entriesQuality(detected.entries) > entriesQuality(current) + 0.15;
  }
  if (detected.entries.length < 2) return false;
  if (!current.length) return true;
  return detected.entries.length >= Math.max(current.length + 10, current.length * 2);
}

function extractJsonLd($: ReturnType<typeof load>, pageUrl: string): RawEntry[] {
  const nodes: any[] = [];
  $("script[type='application/ld+json']").each((_, node) => {
    const text = $(node).contents().text();
    try {
      const value = JSON.parse(text);
      visitJsonLd(value, nodes);
    } catch {
      // Bad JSON-LD is common; fall through to DOM extraction.
    }
  });
  const entries: RawEntry[] = [];
  for (const item of nodes) {
    const url = publicDocumentUrl(item.url || item.mainEntityOfPage?.["@id"], pageUrl);
    const title = compactText(item.headline || item.name, 240);
    if (!url || !title || isRecruitmentUrl(url)) continue;
    entries.push({
      url,
      title,
      author: compactText(typeof item.author === "string" ? item.author : item.author?.name, 120),
      publishedAt: parsePublishedAt(item.datePublished || item.dateCreated),
      summary: compactText(item.description || item.articleBody, 500),
      imageUrl: publicDocumentUrl(typeof item.image === "string" ? item.image : item.image?.url || item.thumbnailUrl, pageUrl)
    });
  }
  return entries;
}

function visitJsonLd(value: any, results: any[]): void {
  if (Array.isArray(value)) return value.forEach((child) => visitJsonLd(child, results));
  if (!value || typeof value !== "object") return;
  const type = Array.isArray(value["@type"]) ? value["@type"] : [value["@type"]];
  if (type.some((kind: string) => ["Article", "NewsArticle", "BlogPosting", "VideoObject", "SocialMediaPosting"].includes(kind))) {
    results.push(value);
  }
  if (value["@graph"]) visitJsonLd(value["@graph"], results);
  if (value.itemListElement) visitJsonLd(value.itemListElement.map((item: any) => item.item || item), results);
}

type CandidateGroup = {
  label: string;
  rule: ExtractionRule;
  entries: RawEntry[];
  score: number;
  /**
   * A named Blog Posts section is materially stronger evidence than a page-
   * wide repeated list.  Personal academic homepages often contain both a
   * long publication bibliography and a short blog list; selecting the
   * latter must not depend on it already having two posts.
   */
  semanticSection?: "blog";
};

type DetectedItems = Pick<ExtractionResult, "entries" | "rule" | "confidence"> & {
  semanticSection?: CandidateGroup["semanticSection"];
};

function extractionResultFromDetected(title: string, detected: DetectedItems): ExtractionResult {
  return {
    title,
    entries: detected.entries,
    rule: detected.rule,
    confidence: detected.confidence,
    fallback: false
  };
}

/** Produces human-readable candidates so people can repair a source without knowing CSS. */
export function extractCalibrationCandidates(html: string, pageUrl: string): CalibrationCandidate[] {
  const $ = load(html);
  const urls = extractionContext($, pageUrl);
  // A new or deliberately sparse blog can legitimately have one published
  // card. It remains a user-confirmed calibration candidate by default; only
  // a named Blog Posts section has enough additional structure to auto-enable
  // a single card without mistaking page chrome for content.
  return orderedCandidates([
    ...collectSemanticBlogCandidates($, urls),
    ...collectCandidateGroups($, urls, 1)
  ])
    .slice(0, 5)
    .map((candidate) => ({
      label: candidate.label,
      rule: candidate.rule,
      preview: candidate.entries.slice(0, 4),
      confidence: candidateConfidence(candidate, true)
    }));
}

function detectRepeatedItems($: ReturnType<typeof load>, urls: ExtractionContext): DetectedItems {
  const semantic = collectSemanticBlogCandidates($, urls)[0];
  if (semantic) {
    return {
      entries: semantic.entries,
      rule: semantic.rule,
      confidence: candidateConfidence(semantic),
      semanticSection: semantic.semanticSection
    };
  }
  const best = collectCandidateGroups($, urls)[0];
  if (!best) return { entries: [], confidence: 0 };
  return {
    entries: best.entries,
    rule: best.rule,
    confidence: candidateConfidence(best)
  };
}

function candidateConfidence(candidate: CandidateGroup, calibration = false): number {
  if (candidate.semanticSection === "blog") {
    // A direct, named Blog Posts section with a same-origin permalink and a
    // card-shaped item is sufficiently specific to monitor even when the
    // author has published only one post.  Keep ordinary one-card lists on
    // the existing confirmation-only path.
    const base = calibration ? 0.8 : 0.78;
    return Math.min(0.94, base + Math.min(candidate.entries.length, 6) * 0.025 + Math.min(candidate.score, 3) * 0.03);
  }
  return Math.min(0.89, 0.45 + Math.min(candidate.entries.length, 8) * 0.05 + Math.min(candidate.score, 3) * 0.08);
}

function orderedCandidates(candidates: CandidateGroup[]): CandidateGroup[] {
  return candidates.sort((left, right) => {
    const semanticDifference = Number(Boolean(right.semanticSection)) - Number(Boolean(left.semanticSection));
    return semanticDifference || right.score - left.score;
  });
}

/**
 * Finds a list of post cards immediately following an explicitly named blog
 * section.  This is intentionally narrower than accepting every single card:
 * a generic page title such as "Technical Blog" still requires calibration,
 * while a dedicated "Blog Posts" / `#blogs` section can safely win over a
 * publication bibliography elsewhere on the same page.
 */
function collectSemanticBlogCandidates($: ReturnType<typeof load>, urls: ExtractionContext): CandidateGroup[] {
  const groups = new Map<string, { label: string; rule: ExtractionRule; nodes: any[] }>();
  $("h1,h2,h3,h4,h5,h6").each((_index, heading) => {
    if (!isExplicitBlogSection($, heading)) return;
    for (const scope of sectionSiblings($, heading)) {
      const scopeRoot = $(scope);
      const rootSelectors = new Map<string, any[]>();
      const links = scopeRoot.is("a[href]") ? scopeRoot.add(scopeRoot.find("a[href]")) : scopeRoot.find("a[href]");
      links.each((_linkIndex, link) => {
        if (!isPublicationContentLink($, link, urls)) return;
        const root = semanticCardRoot($, link, scope);
        if (!root || isTaxonomyOrNavigation($, root)) return;
        const selector = semanticCardSelector($, heading, scope, root);
        if (!selector) return;
        const roots = rootSelectors.get(selector) ?? [];
        if (!roots.includes(root)) roots.push(root);
        rootSelectors.set(selector, roots);
      });

      for (const [selector, nodes] of rootSelectors) {
        const rule: ExtractionRule = {
          version: 1,
          selection: "automatic",
          autoRepairRevision: AUTOMATIC_RULE_REVISION,
          itemRootSelector: selector
        };
        const entries = uniqueEntries(
          nodes
            .map((node) => entryFromElement($, node, urls, rule))
            .filter((item): item is RawEntry => Boolean(item))
        );
        if (!entries.length) continue;
        const score = nodes.reduce((sum, node) => sum + semanticCardScore($, node), 0) / nodes.length + Math.min(entries.length, 10) * 0.08;
        // A semantic heading alone is not enough: require a title/link plus a
        // description, date, image, or substantial card text.
        if (score < 2.35) continue;
        const group = groups.get(selector) ?? {
          label: `“博客文章”分区（${entries.length} ${entries.length === 1 ? "篇，单篇监测" : "篇"}）`,
          rule,
          nodes: []
        };
        for (const node of nodes) if (!group.nodes.includes(node)) group.nodes.push(node);
        groups.set(selector, group);
      }
    }
  });

  return orderedCandidates([...groups.values()].map((group) => {
    const entries = uniqueEntries(
      group.nodes
        .map((node) => entryFromElement($, node, urls, group.rule))
        .filter((item): item is RawEntry => Boolean(item))
    );
    const score = group.nodes.reduce((sum, node) => sum + semanticCardScore($, node), 0) / group.nodes.length + Math.min(entries.length, 10) * 0.08;
    return { label: group.label, rule: group.rule, entries, score, semanticSection: "blog" };
  }));
}

function isExplicitBlogSection($: ReturnType<typeof load>, heading: any): boolean {
  const root = $(heading);
  const text = compactText(root.text(), 120)?.toLowerCase() || "";
  const identity = `${root.attr("id") || ""} ${root.attr("class") || ""}`.toLowerCase();
  const namedList = /\b(?:blog\s+(?:posts?|entries|archive)|(?:latest|recent)\s+(?:blog\s+)?posts?|posts?\s+(?:and|&)\s+notes)\b/.test(text);
  const explicitIdentity = /(?:^|[-_\s])blogs?(?:$|[-_\s])/.test(identity);
  return namedList || explicitIdentity || /^(?:all publications|research publications|research articles|全部文章|研究文章)$/.test(text);
}

function sectionSiblings($: ReturnType<typeof load>, heading: any): any[] {
  const level = Number((heading.tagName || heading.name || "h6").slice(1)) || 6;
  const siblings: any[] = [];
  for (const sibling of $(heading).nextAll().toArray()) {
    const tag = sibling.tagName || sibling.name || "";
    if (/^h[1-6]$/i.test(tag)) {
      const siblingLevel = Number(tag.slice(1));
      if (siblingLevel <= level) break;
    }
    siblings.push(sibling);
  }
  return siblings;
}

function isPublicationContentLink($: ReturnType<typeof load>, link: any, urls: ExtractionContext): boolean {
  if (isTaxonomyOrNavigation($, link) || isRecruitmentContext($, link)) return false;
  const url = publicDocumentUrl($(link).attr("href"), urls.baseUrl);
  const title = compactText($(link).text(), 240);
  if (!url || !title || url === urls.pageUrl || isTaxonomyUrl(url) || isRecruitmentUrl(url)) return false;
  try {
    const target = new URL(url);
    // Cross-site publications must be explicitly linked, not manufactured by
    // an off-origin <base> reinterpreting a local relative link.
    if (target.origin !== new URL(urls.pageUrl).origin && !/^https?:\/\//i.test($(link).attr("href") || "")) return false;
    if (/^\/assets\//i.test(target.pathname) || /\.(?:pdf|png|jpe?g|gif|svg|zip)$/i.test(target.pathname)) return false;
    return target.pathname !== "/";
  } catch {
    return false;
  }
}

function semanticCardRoot($: ReturnType<typeof load>, link: any, scope: any): any | undefined {
  let current = $(link);
  while (current.length) {
    const node = current.get(0);
    if (isSemanticCardRoot(current)) return node;
    if (node === scope) break;
    current = current.parent();
  }
  return undefined;
}

function isSemanticCardRoot(root: any): boolean {
  const tag = root.get(0)?.tagName || root.get(0)?.name || "";
  if (["article", "li", "tr"].includes(tag.toLowerCase())) return true;
  const identity = `${root.attr("class") || ""} ${root.attr("data-kind") || ""}`
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .toLowerCase();
  return /(?:^|\s)(?:post|entry|article|story|card|item|row|note)(?:s)?(?:$|\s)/.test(identity);
}

function semanticCardSelector($: ReturnType<typeof load>, heading: any, scope: any, root: any): string | undefined {
  const rootSelector = semanticSelectorPart($, root);
  if (!rootSelector) return undefined;
  const headingNode = $(heading);
  const headingTag = heading.tagName || heading.name;
  const headingId = headingNode.attr("id");
  const scopeSelector = semanticSelectorPart($, scope);
  if (headingTag && headingId && scopeSelector) {
    // Direct sibling cards need `~`: a blog may render one card per sibling,
    // whereas a wrapper list can stay on the tighter adjacent-sibling path.
    if (root === scope) return `${headingTag}#${cssEscape(headingId)} ~ ${rootSelector}`;
    return `${headingTag}#${cssEscape(headingId)} + ${scopeSelector} ${rootSelector}`;
  }
  // A named publication heading with an anonymous container still needs a
  // bounded selector. Re-detection validates this structural path on refresh;
  // never persist a page-wide li selector for a section-specific candidate.
  const scopeIdentity = `${$(scope).attr("class") || ""} ${$(scope).attr("id") || ""}`.toLowerCase();
  if (!scopeSelector || !/(?:^|[-_\s])blogs?(?:$|[-_\s])|(?:^|[-_\s])posts?(?:$|[-_\s])/.test(scopeIdentity)) {
    const parts: string[] = [];
    let current = $(scope);
    while (current.length && !current.is("html")) {
      const tag = current.get(0)?.tagName;
      if (!tag) return undefined;
      parts.unshift(`${tag}:nth-of-type(${current.prevAll(tag).length + 1})`);
      current = current.parent();
    }
    const scoped = parts.join(" > ");
    return root === scope ? scoped : `${scoped} ${rootSelector}`;
  }
  return root === scope ? scopeSelector : `${scopeSelector} ${rootSelector}`;
}

function semanticSelectorPart($: ReturnType<typeof load>, element: any): string | undefined {
  const stable = stableSelector($, element);
  if (stable) return stable;
  const tag = element.tagName || element.name;
  return ["article", "li", "tr", "ul", "ol", "table"].includes(String(tag).toLowerCase()) ? String(tag).toLowerCase() : undefined;
}

function semanticCardScore($: ReturnType<typeof load>, element: any): number {
  const root = $(element);
  const titleNode = preferredTitleNode($, root);
  const title = compactText(titleNode.text(), 240);
  const text = compactText(root.text(), 800) || "";
  const hasDate = Boolean(root.find("time,[datetime]").length || /(20\d{2}|\d{1,2}[月./-]\d{1,2}|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\.?\s+20\d{2}\b)/i.test(text));
  const summary = preferredSummaryNode($, root, title || "");
  const hasSummary = (compactText(summary.text(), 500)?.length ?? 0) >= 24;
  return scoreItem($, element) + (title ? 0.35 : 0) + (hasDate ? 0.15 : 0) + (hasSummary ? 0.2 : 0);
}

function collectCandidateGroups($: ReturnType<typeof load>, urls: ExtractionContext, minimumEntries = 2): CandidateGroup[] {
  const rawGroups = new Map<string, { label: string; nodes: any[] }>();
  const add = (selector: string, label: string, element: any) => {
    const group = rawGroups.get(selector) ?? { label, nodes: [] };
    group.nodes.push(element);
    rawGroups.set(selector, group);
  };

  for (const selector of ["article", "li", "[class]"]) {
    $(selector).each((_, element) => {
      if (isTaxonomyOrNavigation($, element)) return;
      if (selector === "[class]") {
        // Metadata may have a post/entry class and link to an author or
        // upstream publication. It cannot be a standalone article card.
        if (element.type !== "tag" || isMetadataField(element)) return;
        const className = ($(element).attr("class") || "").toLowerCase();
        if (!/(post|entry|article|story|card|item|feed|list|research)/.test(className)) return;
      }
      const stable = selector === "[class]" ? stableSelector($, element) : selector;
      if (stable) add(stable, selector === "article" ? "文章卡片" : selector === "li" ? "列表项目" : "页面内容卡片", element);
    });
  }

  // Some component libraries deliberately use visual utility classes instead
  // of semantic `article`/`post-card` names. When a title link and CTA point
  // to the same target, their nearest shared, stable ancestor is strong
  // structural evidence of a card without relying on any site-specific class.
  for (const [selector, nodes] of repeatedAnchorCardGroups($, urls)) {
    for (const node of nodes) add(selector, "重复链接文章卡片", node);
  }

  const linkGroups = new Map<string, { label: string; nodes: any[] }>();
  $("a[href]").each((_, element) => {
    if (isTaxonomyOrNavigation($, element)) return;
    const href = $(element).attr("href");
    const absolute = publicDocumentUrl(href, urls.baseUrl);
    const text = compactText($(element).text(), 240);
    // Short links need repeated, independently dated article rows. Keep the
    // conservative length guard for unrelated links and navigation.
    if (!absolute || isTaxonomyUrl(absolute) || !text || (text.length < 18 &&
        (!urls.datedRows.dates.has(element) || isCallToActionAnchor($(element), text)))) return;
    try {
      const url = new URL(absolute);
      const page = new URL(urls.pageUrl);
      if (url.origin !== page.origin) return;
      const firstSegment = url.pathname.split("/").filter(Boolean)[0];
      if (!firstSegment || !/^[a-z0-9_-]+$/i.test(firstSegment)) return;
      const selector = `a[href*="/${firstSegment}/"]`;
      // The resolved prefix may come entirely from <base> rather than the
      // authored href. Never offer a rule that cannot select its own nodes.
      if (!$(element).is(selector)) return;
      const group = linkGroups.get(selector) ?? { label: `「/${firstSegment}/」文章链接`, nodes: [] };
      group.nodes.push(element);
      linkGroups.set(selector, group);
    } catch {
      // Invalid links are ignored; normal DOM candidates remain available.
    }
  });
  for (const [selector, group] of linkGroups) rawGroups.set(selector, group);

  const candidates: CandidateGroup[] = [];
  for (const [selector, group] of rawGroups) {
    // Archive-style blog homepages can legitimately contain hundreds of
    // dated posts. The former 100-item ceiling silently discarded exactly
    // those pages (for example Accela's complete archive).
    if (group.nodes.length < minimumEntries || group.nodes.length > 500) continue;
    // Do not auto-save an anchor-only rule when it selects both article
    // titles and per-card CTA controls for the same URLs. A surrounding card
    // candidate can preserve the card fields; an anchor candidate cannot.
    if (hasRepeatedCallToActionTarget($, urls, group.nodes)) continue;
    const rule: ExtractionRule = { version: 1, selection: "automatic", autoRepairRevision: AUTOMATIC_RULE_REVISION, itemRootSelector: selector };
    const entries = uniqueEntries(
      group.nodes
        .slice(0, 500)
        .map((node) => entryFromElement($, node, urls, rule))
        .filter((item): item is RawEntry => Boolean(item))
    );
    if (entries.length < minimumEntries) continue;
    const sampled = group.nodes.slice(0, 12);
    const score = sampled.reduce((sum, node) => sum + scoreItem($, node, urls.datedRows.dates.has(node)), 0) / sampled.length + Math.min(entries.length, 10) * 0.08;
    // A title-only link list is commonly a tag cloud or navigation. Require
    // article evidence (heading, summary, date, image, or sufficiently rich text)
    // before making it eligible for automatic extraction.
    // Generic one-item candidates are never auto-enabled; they must clear a
    // higher article-evidence threshold before appearing in calibration.
    const threshold = entries.length === 1 ? 2.35 : 1.9;
    if (score >= threshold) candidates.push({
      label: `${group.label}（${entries.length} ${entries.length === 1 ? "篇，单篇监测" : "篇"}）`,
      rule,
      entries,
      score
    });
  }
  return candidates.sort((a, b) => b.score - a.score);
}

function uniqueEntries(entries: RawEntry[]): RawEntry[] {
  const selected = new Map<string, RawEntry>();
  for (const entry of entries) {
    const key = entryTargetKey(entry.url);
    const existing = selected.get(key);
    if (!existing || compareEntryQuality(entry, existing) > 0) selected.set(key, entry);
  }
  return [...selected.values()];
}

/**
 * Candidate groups are allowed to expose the same target more than once: a
 * card can contain an image link, a heading link, and a CTA. Keep one target
 * before handing it to persistence, and choose the record with the most
 * article-like metadata rather than depending on DOM order.
 */
function entryTargetKey(url: string): string {
  try {
    return canonicalizeContentUrl(url);
  } catch {
    return url;
  }
}

function compareEntryQuality(left: RawEntry, right: RawEntry): number {
  return entryQuality(left) - entryQuality(right);
}

function entryQuality(entry: RawEntry): number {
  const title = compactText(entry.title, 240) || "";
  const summary = compactText(entry.summary, 500) || "";
  let score = title ? 1 + Math.min(title.length, 120) / 120 : -2;
  // A valid article title may be short. Only penalise an explicit action
  // label, never titles merely because they have few characters.
  if (isCallToActionText(title)) score -= 3;
  if (summary) score += 0.6 + Math.min(summary.length, 300) / 600;
  if (entry.publishedAt !== undefined) score += 0.55;
  if (compactText(entry.author, 120)) score += 0.2;
  if (entry.imageUrl) score += 0.15;
  return score;
}

function entriesQuality(entries: RawEntry[]): number {
  if (!entries.length) return Number.NEGATIVE_INFINITY;
  return entries.reduce((total, entry) => total + entryQuality(entry), 0) / entries.length;
}

/** A CTA-rule repair must preserve exactly the existing content target set.
 * Both sets use the same URL identity as duplicate merging. */
function coversSameTargets(current: RawEntry[], detected: RawEntry[]): boolean {
  if (!current.length || !detected.length) return false;
  const currentTargets = new Set(current.map((entry) => entryTargetKey(entry.url)));
  const detectedTargets = new Set(detected.map((entry) => entryTargetKey(entry.url)));
  return currentTargets.size === detectedTargets.size
    && [...currentTargets].every((target) => detectedTargets.has(target));
}

function isCardContainerRule($: ReturnType<typeof load>, rule: ExtractionRule): boolean {
  const selector = rule.itemRootSelector;
  if (!selector) return false;
  const nodes = $(selector).toArray();
  return nodes.length > 0 && nodes.every((node) => !$(node).is("a"));
}

type RepeatedCallToActionAnchor = { node: any; action: boolean };
type RepeatedCallToActionTarget = { key: string; anchors: RepeatedCallToActionAnchor[] };

/**
 * An anchor list is a valid card layout when every anchor represents a
 * distinct entry. It becomes unsafe only when the same URL has both an
 * explicit action control and a non-action title link. That distinction keeps
 * simple whole-card anchor sources on the fast automatic path.
 */
function hasRepeatedCallToActionTarget($: ReturnType<typeof load>, urls: ExtractionContext, nodes: any[]): boolean {
  return repeatedCallToActionTargets($, urls, nodes).length > 0;
}

function repeatedCallToActionTargets($: ReturnType<typeof load>, urls: ExtractionContext, nodes: any[]): RepeatedCallToActionTarget[] {
  if (nodes.length < 2 || !nodes.every((node) => $(node).is("a[href]"))) return [];
  const targets = new Map<string, RepeatedCallToActionAnchor[]>();
  for (const node of nodes) {
    const anchor = $(node);
    const url = publicDocumentUrl(anchor.attr("href"), urls.baseUrl);
    const text = compactText(anchor.text(), 240);
    if (!url || !text) continue;
    const key = entryTargetKey(url);
    const candidates = targets.get(key) ?? [];
    candidates.push({ node, action: isCallToActionAnchor(anchor, text) });
    targets.set(key, candidates);
  }
  return [...targets.entries()]
    .filter(([, anchors]) => anchors.length > 1 && anchors.some((anchor) => anchor.action) && anchors.some((anchor) => !anchor.action))
    .map(([key, anchors]) => ({ key, anchors }));
}

/**
 * Utility-first sites often have no semantic `article` or `post-card` class.
 * A repeated title/CTA target is still enough to identify a card: use a
 * title/CTA pair's nearest bounded common ancestor, then retain it only if
 * its CSS selector matches exactly those discovered roots. Other appearances
 * of the same target in a sidebar do not invalidate the card pair. This is
 * structural evidence, not a provider-specific selector or a recursive
 * archive traversal.
 */
function repeatedAnchorCardGroups($: ReturnType<typeof load>, urls: ExtractionContext): Array<[string, any[]]> {
  const groups = new Map<string, any[]>();
  for (const target of repeatedCallToActionTargets($, urls, $("a[href]").toArray())) {
    const actions = target.anchors.filter((anchor) => anchor.action);
    const titleLinks = target.anchors.filter((anchor) => !anchor.action);
    for (const action of actions) {
      for (const titleLink of titleLinks) {
        const root = nearestRepeatedAnchorCardRoot($, urls, target.key, titleLink.node, action.node);
        if (!root) continue;
        for (const selector of boundedCardSelectors($, root)) {
          const nodes = groups.get(selector) ?? [];
          if (!nodes.includes(root)) nodes.push(root);
          groups.set(selector, nodes);
        }
      }
    }
  }
  return [...groups]
    .filter(([selector, nodes]) => nodes.length >= 2 && selectorMatchesExactly($, selector, nodes))
    .map(([selector, nodes]): [string, any[]] => [selector, nodes]);
}

function nearestRepeatedAnchorCardRoot(
  $: ReturnType<typeof load>,
  urls: ExtractionContext,
  target: string,
  titleLink: any,
  action: any
): any | undefined {
  let current = $(titleLink).parent();
  for (let depth = 0; current.length && depth < 8; depth += 1, current = current.parent()) {
    const node = current.get(0);
    const tag = String(node?.tagName || node?.name || "").toLowerCase();
    if (!node || ["html", "body", "main", "nav", "aside", "footer"].includes(tag)) break;
    const anchors = current.find("a[href]").toArray();
    if (!anchors.includes(titleLink) || !anchors.includes(action)) continue;
    if (isTaxonomyOrNavigation($, node) || isRecruitmentContext($, node)) continue;
    if (!cardContainsOnlyTarget($, urls, node, target)) continue;
    if (scoreItem($, node) < 2.05) continue;
    if (stableSelector($, node)) return node;
  }
  return undefined;
}

function cardContainsOnlyTarget($: ReturnType<typeof load>, urls: ExtractionContext, root: any, expected: string): boolean {
  const pageOrigin = new URL(urls.pageUrl).origin;
  const targets = new Set<string>();
  $(root).find("a[href]").each((_index, anchor) => {
    const url = publicDocumentUrl($(anchor).attr("href"), urls.baseUrl);
    if (!url || isTaxonomyUrl(url) || isRecruitmentUrl(url)) return;
    try {
      if (new URL(url).origin !== pageOrigin) return;
      targets.add(entryTargetKey(url));
    } catch {
      // Invalid targets are excluded by entry extraction as well.
    }
  });
  return targets.size === 1 && targets.has(expected);
}

function boundedCardSelectors($: ReturnType<typeof load>, root: any): string[] {
  const rootSelector = stableSelector($, root);
  if (!rootSelector) return [];
  const parent = $(root).parent().get(0);
  const parentSelector = parent ? stableSelector($, parent) : undefined;
  return parentSelector ? [`${parentSelector} > ${rootSelector}`, rootSelector] : [rootSelector];
}

function selectorMatchesExactly($: ReturnType<typeof load>, selector: string, nodes: any[]): boolean {
  const selected = $(selector).toArray();
  return selected.length === nodes.length && selected.every((node) => nodes.includes(node));
}

function isCallToActionAnchor(anchor: any, text: string): boolean {
  if (isCallToActionText(text)) return true;
  const identity = `${anchor.attr("class") || ""} ${anchor.attr("role") || ""} ${anchor.attr("aria-label") || ""} ${anchor.attr("title") || ""}`
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9\u4e00-\u9fff]+/g, " ")
    .toLowerCase();
  return /(?:^|\s)(?:cta|action|read|more|detail(?:s)?|continue|view)(?:$|\s)/.test(identity)
    || /(?:全文|原文|详情|更多|阅读)/.test(identity);
}

function isCallToActionText(value: string): boolean {
  const text = value.trim().replace(/\s+/g, " ").toLowerCase();
  return /^(?:read(?: more| article| post| full article)?|learn more|view(?: more| article| post| details?)?|article details?|details?|more|continue reading|阅读全文|阅读(?:全文|更多)?|查看(?:全文|原文|详情|更多)?|文章详情|继续阅读|原文|详情|更多)$/.test(text);
}

function stableSelector($: ReturnType<typeof load>, element: any): string | undefined {
  const tag = element.tagName || element.name;
  const classes = (($(element).attr("class") || "").split(/\s+/) as string[])
    .filter((name) => name && !/[0-9]{5,}/.test(name) && !name.includes("__"))
    .slice(0, 2)
    .map((name) => `.${cssEscape(name)}`);
  return classes.length ? `${tag}${classes.join("")}` : undefined;
}

function cssEscape(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
}

function scoreItem($: ReturnType<typeof load>, element: any, datedLink = false): number {
  const root = $(element);
  const heading = root.is("h1,h2,h3,h4,h5,h6") ? root : root.find("h1,h2,h3,h4,h5,h6").filter((_, node) => Boolean(compactText($(node).text(), 240)?.length)).first();
  const headingLink = heading.find("a[href]").filter((_, node) => Boolean(compactText($(node).text(), 240)?.length)).first();
  const fallbackLink = root.is("a[href]") ? root : root.find("a[href]").filter((_, a) => Boolean(compactText($(a).text(), 240)?.length)).first();
  const link = root.is("a[href]") ? root : headingLink.length ? headingLink : fallbackLink;
  const title = compactText(heading.text() || link.text(), 240);
  const text = compactText(root.text(), 800) || "";
  const hasDate = datedLink || Boolean(root.find("time,[datetime]").length || /(20\d{2}|\d{1,2}[月./-]\d{1,2})/.test(text));
  const hasSummary = Boolean(root.find("p,[class*='summary'],[class*='excerpt'],[class*='description']").filter((_, node) => (compactText($(node).text(), 500)?.length ?? 0) >= 40).length);
  return (title ? 0.9 : 0) + (link.attr("href") ? 0.6 : 0) + (heading.length ? 0.35 : 0) + (hasDate ? 0.4 : 0) + (root.find("img").length ? 0.2 : 0) + (hasSummary ? 0.35 : 0) + (text.length > 100 ? 0.25 : 0);
}

function extractUsingRule($: ReturnType<typeof load>, urls: ExtractionContext, rule: ExtractionRule): RawEntry[] {
  return uniqueEntries(
    $(rule.itemRootSelector!)
      .toArray()
      .slice(0, 500)
      .map((element) => entryFromElement($, element, urls, rule))
      .filter((item): item is RawEntry => Boolean(item))
  );
}

function entryFromElement($: ReturnType<typeof load>, element: any, urls: ExtractionContext, rule: ExtractionRule): RawEntry | undefined {
  const root = $(element);
  if (isTaxonomyOrNavigation($, element) || isRecruitmentContext($, element)) return undefined;
  // The path selector may also match a citation in a dated row. Replay
  // must honor the same boundary as automatic discovery.
  if (root.is("a[href]") && !isManualExtractionRule(rule) && urls.datedRows.references.has(element)) return;
  const titleNode = rule.titleSelector
    ? findSelfOrDescendant(root, rule.titleSelector)
    : preferredTitleNode($, root);
  const titleLink = titleNode.find("a[href]").filter((_index: number, node: any) => Boolean(compactText($(node).text(), 240)?.length)).first();
  const fallbackLink = root.is("a[href]") ? root : root.find("a[href]").filter((_index: number, node: any) => Boolean(compactText($(node).text(), 240)?.length)).first();
  const linkNode = titleNode.is("a[href]") ? titleNode : titleLink.length ? titleLink : fallbackLink;
  const title = extractedTitleText(titleNode) || extractedTitleText(linkNode);
  const url = publicDocumentUrl(linkNode.attr("href"), urls.baseUrl);
  if (!title || !url || url === urls.pageUrl || isTaxonomyUrl(url) || isRecruitmentUrl(url)) return undefined;
  const publishedAt = rule.timeSelector
    ? parsePublishedAt(nodeDateValue($, findSelfOrDescendant(root, rule.timeSelector)))
    : (root.is("a[href]") ? urls.datedRows.dates.get(element) : undefined) ?? cardPublicationDate($, element);
  const authorNode = rule.authorSelector ? root.find(rule.authorSelector).first() : root.find("[rel='author'],.author,[class*='author']").first();
  const imageNode = rule.imageSelector ? root.find(rule.imageSelector).first() : root.find("img").first();
  const summaryNode = rule.summarySelector ? root.find(rule.summarySelector).first() : preferredSummaryNode($, root, title);
  return {
    url,
    title,
    author: compactText(authorNode.text(), 120),
    publishedAt,
    summary: compactText(summaryNode.text(), 500),
    imageUrl: publicDocumentUrl(imageNode.attr("src") || imageNode.attr("data-src"), urls.baseUrl)
  };
}

/**
 * Finds the publication date of one article document without treating dates
 * from an arbitrary body paragraph, related card, or footer as the article's
 * own date. The fallback is intentionally limited to the title's header.
 */
export function extractPagePublishedAt($: ReturnType<typeof load>): number | undefined {
  const structuredSelectors = [
    "meta[property='article:published_time']",
    "meta[property='og:published_time']",
    "meta[itemprop='datePublished']",
    "meta[name='datePublished']",
    "meta[name='publishdate']",
    "meta[name='date']",
    "meta[name='DC.date']",
    "meta[name='DC.Date']",
    "[itemprop='datePublished'][content]",
    "[data-published-at]",
    "[data-published]"
  ];
  for (const selector of structuredSelectors) {
    const date = parsePublishedAt(nodeDateValue($, $(selector).first()));
    if (date !== undefined) return date;
  }

  const structuredArticleDate = extractJsonLdArticleDate($);
  if (structuredArticleDate !== undefined) return structuredArticleDate;

  const title = $("h1").first();
  const titleHeader = title.closest("header");
  const articleHeader = title.closest("article").children("header").first();
  const dateScopes = [titleHeader, articleHeader].filter((scope, index, all) => scope.length && all.findIndex((candidate) => candidate.get(0) === scope.get(0)) === index);
  for (const scope of dateScopes) {
    for (const node of scope.find("time[datetime], time[dateTime]").toArray()) {
      const date = parsePublishedAt(nodeDateValue($, $(node)));
      if (date !== undefined) return date;
    }
    const dateLikeChildren = scope.find("[class], [id]").filter((_index, node) => {
      const identity = `${$(node).attr("class") || ""} ${$(node).attr("id") || ""}`;
      return /(date|publish|time|byline|metadata|post-meta|entry-meta|article-meta)/i.test(identity);
    });
    for (const node of dateLikeChildren.toArray()) {
      const date = parsePublishedAt(nodeDateValue($, $(node)));
      if (date !== undefined) return date;
    }
  }
  return adjacentPublicationDate($);
}

/**
 * An article's URL is a useful final metadata source when it carries a full
 * calendar date. This deliberately accepts only path segments, never loose
 * query text or a year-like version number in a title.
 */
export function extractPublicationDateFromUrl(rawUrl: string): number | undefined {
  try {
    const pathname = new URL(rawUrl).pathname;
    const match = pathname.match(/(?:^|\/)(20\d{2})[./-](\d{1,2})[./-](\d{1,2})(?=$|[\/?#-])/);
    return match ? parsePublishedAt(`${match[1]}-${match[2]}-${match[3]}`) : undefined;
  } catch {
    return undefined;
  }
}

function extractJsonLdArticleDate($: ReturnType<typeof load>): number | undefined {
  const nodes: any[] = [];
  $("script[type='application/ld+json']").each((_index, node) => {
    try {
      visitJsonLd(JSON.parse($(node).contents().text()), nodes);
    } catch {
      // Invalid JSON-LD is non-fatal and the header-specific fallbacks below
      // remain available.
    }
  });
  for (const item of nodes) {
    const date = parsePublishedAt(item.datePublished || item.dateCreated || item.uploadDate);
    if (date !== undefined) return date;
  }
  return undefined;
}

function findSelfOrDescendant(root: any, selector: string) {
  return root.is(selector) ? root : root.find(selector).first();
}

function extractedTitleText(node: any): string | undefined {
  const title = node.clone();
  title.find("time, [datetime]").remove();
  title.find("span, small").filter((_index: number, element: any) => {
    if (element.children?.some((child: any) => child.type === "tag")) return false;
    const text = element.children?.filter((child: any) => child.type === "text").map((child: any) => child.data).join("").trim() || "";
    // A standalone date label is metadata. Do not strip dates embedded in an
    // authored title such as “2026年9月9日发布了什么”.
    return standaloneDate(text);
  }).remove();
  return compactText(title.text(), 240);
}

function preferredTitleNode($: ReturnType<typeof load>, root: any) {
  if (root.is("h1,h2,h3,h4,h5,h6")) return root;
  const heading = root.find("h1,h2,h3,h4,h5,h6").filter((_index: number, node: any) => Boolean(compactText($(node).text(), 240)?.length)).first();
  if (heading.length) return heading;
  const labelledTitle = root.find("[data-title], [class*='title'], [class*='headline']").filter((_index: number, node: any) => {
    const identity = `${$(node).attr("data-title") || ""} ${$(node).attr("class") || ""}`;
    return /(?:^|[-_\s])(title|headline)(?:$|[-_\s])/i.test(identity)
      && Boolean(compactText($(node).text(), 240)?.length);
  }).first();
  if (labelledTitle.length) return labelledTitle;
  return root.is("a[href]") ? root : root.find("a[href]").filter((_index: number, node: any) => Boolean(compactText($(node).text(), 240)?.length)).first();
}

/**
 * Card layouts often put a short category or date in the first paragraph and
 * the actual excerpt later in the same linked card. Prefer explicit excerpt
 * fields, otherwise use the most substantial non-title paragraph. This keeps
 * generic whole-card links usable without a site-specific Framer rule.
 */
function preferredSummaryNode($: ReturnType<typeof load>, root: any, title: string) {
  const candidates: Array<{ node: any; text: string }> = root.find("[class*='summary'],[class*='excerpt'],[class*='description'],p").toArray()
    .map((node: any) => ({ node, text: compactText($(node).text(), 500) || "" }))
    .filter((candidate: { node: any; text: string }) => candidate.text.length >= 32 && candidate.text !== title);
  if (!candidates.length) return root.find("p").first();
  const semantic = candidates.filter(({ node }: { node: any; text: string }) => /summary|excerpt|description/i.test($(node).attr("class") || ""));
  const selected = (semantic.length ? semantic : candidates)
    .sort((left: { node: any; text: string }, right: { node: any; text: string }) => right.text.length - left.text.length)[0];
  return $(selected.node);
}

function isTaxonomyOrNavigation($: ReturnType<typeof load>, element: any): boolean {
  const root = $(element);
  if (root.is("nav, footer, aside, [role='navigation']") || root.parents("nav, footer, aside, [role='navigation']").length) return true;
  if (isCommentThreadContext($, root)) return true;
  const context = root.add(root.parents().slice(0, 3));
  return context.toArray().some((node: any) => /(?:^|[-_\s])(tag|tags|category|categories|taxonomy|menu|nav|breadcrumb|pagination|pager|footer|sidebar)(?:$|[-_\s])/i.test(`${$(node).attr("id") || ""} ${$(node).attr("class") || ""}`));
}

/**
 * Repeated-list discovery must not mistake a discussion thread for an article
 * archive. Normalise PascalCase component names first, so Scientific Spaces'
 * `ComListLi` and modern `CommentItem` containers receive the same treatment
 * as ordinary `.comment-list` markup without rejecting prose that merely
 * mentions the word “comment”.
 */
function isCommentThreadContext($: ReturnType<typeof load>, root: any): boolean {
  const context = root.add(root.parents());
  return context.toArray().some((node: any) => {
    const identity = `${$(node).attr("id") || ""} ${$(node).attr("class") || ""}`
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[^A-Za-z0-9]+/g, " ")
      .toLowerCase();
    return /(?:^|\s)(?:comment(?:s|list|thread|item|content)?|com\s+list(?:\s+li)?|discussion|repl(?:y|ies))(?:$|\s)/.test(identity);
  });
}

function openGraphFallback($: ReturnType<typeof load>, urls: ExtractionContext, title: string): RawEntry | undefined {
  const body = $("body").clone();
  body.find("script, style, noscript, template").remove();
  // A client-rendered shell has site metadata but no authored content yet.
  // It is not a single-page article and must not create a homepage card.
  if ($("script[src]").length && !body.text().trim() && !body.find("article, a[href], img").length) return undefined;
  const url = publicDocumentUrl($("meta[property='og:url']").attr("content"), urls.baseUrl) || urls.pageUrl;
  const description = compactText($("meta[property='og:description'],meta[name='description']").first().attr("content"), 500);
  const imageUrl = publicDocumentUrl($("meta[property='og:image']").attr("content"), urls.baseUrl);
  return title && !isRecruitmentUrl(url) ? { url, title, summary: description, imageUrl, publishedAt: extractPagePublishedAt($) } : undefined;
}
