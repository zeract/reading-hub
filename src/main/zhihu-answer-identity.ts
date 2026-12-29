import type { CheerioAPI } from "cheerio";

/**
 * A verified answer must be reduced to its authored prose, not its outer card.
 * This selector is shared by reader extraction and the authorised-session
 * readiness check so a page cannot be declared ready for a different subtree
 * than the one the reader will later render.
 */
export const ZHIHU_AUTHORED_PROSE_SELECTOR = ".Post-RichTextContainer, .RichContent-inner, .RichText";

// These are unambiguous discussion roots. `CommentItem` alone cannot be used
// here because Zhihu also applies it to annotations around an author's own
// text. Keep this boundary shared with the reader so hydration readiness and
// final extraction cannot disagree about the same answer tree.
export const ZHIHU_DISCUSSION_ROOT_SELECTOR = "#comment, #comments, #comment-list, #commentlist, [class*='CommentList'], [class*='CommentsV2']";
export const ZHIHU_COMMENT_ITEM_SELECTOR = "[class*='CommentItem']";

const ZHIHU_AUTHORED_COMMENT_ITEM_TAGS = new Set([
  "blockquote", "dd", "div", "dt", "figcaption", "p", "section"
]);

const ZHIHU_ANNOTATION_MARKER = /(?:^|[-_])(?:commented|commenthighlight|annotation|highlight(?:ed)?)(?:$|[-_])/i;

/**
 * Zhihu has shipped several names for a reader's line-comment highlight. The
 * token boundary intentionally keeps an unrelated class such as
 * `unhighlighted` from becoming author-content evidence.
 */
export function hasZhihuAnnotationMarker(className: string): boolean {
  return className.split(/\s+/).some((className) => ZHIHU_ANNOTATION_MARKER.test(className));
}

function isInZhihuAuthoredProse(element: any, content?: any): boolean {
  if (element.is(ZHIHU_AUTHORED_PROSE_SELECTOR) || element.parents(ZHIHU_AUTHORED_PROSE_SELECTOR).length) return true;
  if (!content?.length) return false;
  if (content.is(ZHIHU_AUTHORED_PROSE_SELECTOR)) return true;
  // Reader extraction wraps an already-selected authored fragment in this
  // generated element for its later cleanup passes. It is not remote markup,
  // so it is safe to retain the trusted provenance across those passes.
  return /^reader-(?:selected-)?content$/.test(content.attr("id") || "");
}

/**
 * A bare block `CommentItem` in a confirmed RichContent root is not by itself
 * proof of a discussion reply: Zhihu also uses it for a line-comment wrapper
 * around the author's own paragraph. Explicit comment-list ancestry, comment
 * record semantics and article/list items remain discussion records. This is
 * deliberately structural rather than a growing class-name allowlist.
 */
export function isZhihuAuthoredCommentItem(element: any, content?: any): boolean {
  if (!element.is(ZHIHU_COMMENT_ITEM_SELECTOR)) return false;
  if (element.is(ZHIHU_DISCUSSION_ROOT_SELECTOR) || element.parents(ZHIHU_DISCUSSION_ROOT_SELECTOR).length) return false;
  const tagName = element.get(0)?.tagName?.toLowerCase();
  if (!tagName) return false;
  if (tagName === "article" || tagName === "li") return false;
  const role = (element.attr("role") || "").toLowerCase();
  if (role === "article" || role === "comment" || role === "listitem") return false;
  if (element.is("[data-comment-id], [data-commentid], [itemprop='comment']")) return false;
  if (!isInZhihuAuthoredProse(element, content)) return false;
  // Known prose wrappers are allowed without an experiment marker. For an
  // unusual element type require the marker itself, so a semantic record tag
  // cannot become author prose merely because it happens to be in RichContent.
  return ZHIHU_AUTHORED_COMMENT_ITEM_TAGS.has(tagName)
    || hasZhihuAnnotationMarker(element.attr("class") || "");
}

export function isZhihuDiscussionItem(element: any, content?: any): boolean {
  if (!element.is(ZHIHU_COMMENT_ITEM_SELECTOR)) return false;
  if (element.is(ZHIHU_DISCUSSION_ROOT_SELECTOR) || element.parents(ZHIHU_DISCUSSION_ROOT_SELECTOR).length) return true;
  const tagName = element.get(0)?.tagName?.toLowerCase();
  if (!tagName) return false;
  if (["a", "abbr", "b", "button", "cite", "code", "del", "em", "i", "ins", "kbd", "mark", "s", "small", "span", "strong", "sub", "sup", "u"].includes(tagName)) return false;
  return !isZhihuAuthoredCommentItem(element, content);
}

/** A path in the answer namespace must not fall back to selecting the
 * largest answer when its suffix is not a complete answer identity. */
function answerTarget(value: string): string | undefined | null {
  const url = URL.parse(value);
  if (!url || (url.hostname !== "www.zhihu.com" && url.hostname !== "zhihu.com")) return;
  const path = url.pathname.match(/^\/question\/\d+\/answer\/(.*)$/);
  if (!path) return;
  return path[1].match(/^(\d+)\/?$/)?.[1] ?? null;
}

export function zhihuAnswerId(value: string): string | undefined {
  return answerTarget(value) ?? undefined;
}

function requestedAnswerId(value: string): string | undefined {
  const id = answerTarget(value);
  if (id === null) throw new Error("未能确认目标知乎回答的身份，请在原文中查看。");
  return id;
}

export function assertAnswerNavigation(requested: string, actual: string): void {
  const expected = requestedAnswerId(requested);
  if (expected && zhihuAnswerId(actual) !== expected) throw new Error("知乎页面已跳转，无法确认目标回答；请在原文中查看。");
}

export function answerIdFromElement($: CheerioAPI, node: any): string | undefined {
  const root = $(node);
  const direct = root.attr("data-answer-id")?.trim();
  if (direct && /^\d+$/.test(direct)) return direct;
  try {
    // Zhihu's JSON metadata can expose a 19-digit answer ID as an unquoted
    // JSON number. JSON.parse would round it before String() sees it, making
    // a real target answer look like a different answer. Quote only this
    // declared numeric field before parsing, so the original digit sequence
    // remains the identity while the surrounding object is still validated.
    const raw = root.attr("data-zop") || "{}";
    const value = JSON.parse(raw.replace(/("itemId"\s*:\s*)((?:0|[1-9]\d*))(?=\s*[,}])/g, "$1\"$2\""));
    if (value.type === "answer" && /^\d+$/.test(String(value.itemId))) return String(value.itemId);
  } catch { /* Malformed remote metadata is not identity evidence. */ }
  const ids = new Set(root.find('meta[itemprop="url"], a[name]').toArray().flatMap((element) => {
    const value = $(element).attr("content") || $(element).attr("name") || "";
    const id = zhihuAnswerId(value);
    return id ? [id] : [];
  }));
  return ids.size === 1 ? [...ids][0] : undefined;
}

function verifiedAnswerRoot($: CheerioAPI, pageUrl: string): any | undefined {
  const expected = zhihuAnswerId(pageUrl);
  if (!expected) return undefined;
  const roots = $('.AnswerItem, [data-answer-id], [data-zop]').toArray()
    .filter(node => answerIdFromElement($, node) === expected);
  const root = roots.find(node => !$(node).parents().toArray().some(parent => roots.includes(parent)));
  if (root) return root;

  const canonical = $('link[rel="canonical"]').attr("href");
  const answers = $('.AnswerItem, .QuestionAnswer-content').toArray();
  const conflictingAnswer = $('.AnswerItem, [data-answer-id], [data-zop]').toArray().some(node => {
    const id = answerIdFromElement($, node);
    return id && id !== expected;
  });
  if (canonical && zhihuAnswerId(canonical) === expected && answers.length === 1 && !conflictingAnswer && !answerIdFromElement($, answers[0])) return answers[0];
  return undefined;
}

export type ZhihuAnswerContentReadiness = "ready" | "pending" | "unresolved";

/**
 * Distinguish a known answer shell still hydrating from a page whose identity
 * cannot yet be established. The latter remains for the strict extractor to
 * report rather than being mistaken for a valid short answer.
 */
export function zhihuAnswerContentReadiness($: CheerioAPI, pageUrl: string): ZhihuAnswerContentReadiness {
  if (!zhihuAnswerId(pageUrl)) return "ready";
  const root = verifiedAnswerRoot($, pageUrl);
  if (!root) return "unresolved";
  const answer = $(root);
  const authoredRoots = answer.is(ZHIHU_AUTHORED_PROSE_SELECTOR)
    ? answer
    : answer.find(ZHIHU_AUTHORED_PROSE_SELECTOR);
  const authoredProse = authoredRoots.filter((_index, node) => {
    const element = $(node);
    return !element.is(ZHIHU_DISCUSSION_ROOT_SELECTOR) && !element.parents(ZHIHU_DISCUSSION_ROOT_SELECTOR).length;
  });
  if (!authoredProse.length) return "pending";
  // A RichContent root is allowed to contain its discussion subtree. Remove
  // that subtree while checking readiness, otherwise a long comment would
  // falsely make an empty answer look hydrated.
  return authoredProse.toArray().some((node) => {
    const prose = $(node).clone();
    prose.find(ZHIHU_DISCUSSION_ROOT_SELECTOR).remove();
    prose.find(ZHIHU_COMMENT_ITEM_SELECTOR).each((_index, comment) => {
      if (isZhihuDiscussionItem($(comment), prose)) $(comment).remove();
    });
    return prose.text().replace(/\s+/g, "").length > 0;
  })
    ? "ready"
    : "pending";
}

/** Return only a proven answer subtree; whole-page Readability is unsafe here. */
export function selectZhihuAnswer($: CheerioAPI, pageUrl: string): string | undefined {
  const expected = requestedAnswerId(pageUrl);
  if (!expected) return undefined;
  const root = verifiedAnswerRoot($, pageUrl);
  if (root) {
    const selected = $(root).clone();
    selected.find('.AnswerItem, [data-answer-id], [data-zop]').filter((_index, node) => {
      const id = answerIdFromElement($, node);
      return Boolean(id && id !== expected) || ($(node).hasClass('AnswerItem') && !id);
    }).remove();
    return $.html(selected);
  }
  throw new Error("未能确认目标知乎回答的身份，已停止提取以避免显示其他回答；请在原文中查看。");
}
