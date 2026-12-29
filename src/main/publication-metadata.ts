import type { CheerioAPI } from "cheerio";
import type { Element } from "domhandler";
import { compactText, parsePublishedAt } from "../shared/text";

const machineDate = "time,[datetime],[itemprop='datePublished'],[data-published-at],[data-published]";
const metadata = "[class*='meta' i],[class*='date' i],[class*='publish' i],[class*='byline' i]";
const metadataClass = /(?:^|[-_\s])(?:meta|metadata|byline|date|pubdate|published|published-at)(?:$|[-_\s])/i;
const otherDate = /(?:^|[-_\s])(?:updated?|modified|edited|lastmod|expiry|expires)(?:$|[-_\s])/i;
const editLabel = /^(?:(?:last\s+)?(?:updated?|modified|edited)\b|(?:最后|最近)?(?:更新|修改|编辑))/i;
const dateCandidates = [machineDate, metadata, "span,small,p"].join(",");

export function isMetadataField(element: Element): boolean {
  return metadataClass.test(element.attribs.class || "");
}

export function standaloneDate(text: string): boolean {
  return /^(?:20\d{2}年\d{1,2}月\d{1,2}日|20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}|[A-Za-z]{3,9}\s+\d{1,2},?\s+20\d{2}|\d{1,2}\s+[A-Za-z]{3,9}\s+20\d{2})$/.test(text);
}

export function nodeDateValue($: CheerioAPI, node: ReturnType<CheerioAPI>): string | undefined {
  if (otherDate.test(node.attr("class") || "") || node.is("[itemprop='dateModified']") ||
      editLabel.test(node.text().trim())) return;
  const attribute = node.attr("content") || node.attr("datetime") || node.attr("data-published-at") || node.attr("data-published");
  if (attribute) return attribute;
  const parts = node.contents().toArray().map(child => compactText($(child).text(), 240));
  return compactText(parts.filter(Boolean).join(" "), 240);
}

function uniqueDate(values: (number | undefined)[]) {
  const dates = new Set(values.filter(value => value !== undefined));
  return dates.size === 1 ? [...dates][0] : undefined;
}

/** A byline may also contain authors, attribution links or a second date.
 * Do not interpret linked titles, excerpts or modification times as dates. */
function dateField($: CheerioAPI, element: Element): number | undefined {
  const node = $(element);
  const identity = element.attribs.class || "";
  if (otherDate.test(identity) || node.is("a,[itemprop='dateModified']")) return;
  if (node.is(machineDate)) return parsePublishedAt(nodeDateValue($, node));
  if (!isMetadataField(element)) {
    if (!node.is("span,small,p") || node.children().length) return;
    const text = node.text().trim();
    return standaloneDate(text) ? parsePublishedAt(text) : undefined;
  }
  if (editLabel.test(node.text().trim()) || node.find("h1,h2,h3,h4,h5,h6,article,section,aside,nav,footer").length) return;
  return uniqueDate(node.contents().toArray().flatMap(child => {
    if (child.type === "text") return [parsePublishedAt(child.data)];
    if (child.type !== "tag" || otherDate.test(child.attribs.class || "") ||
        $(child).is("a,[itemprop='dateModified']") || $(child).find("a").length) return [];
    return [parsePublishedAt(nodeDateValue($, $(child)))];
  }));
}

export function adjacentPublicationDate($: CheerioAPI): number | undefined {
  const title = $("h1");
  if (title.length !== 1) return;
  const adjacent = title.next();
  if (!adjacent.is(machineDate + "," + metadata) || adjacent.is("a,aside,footer,nav,article,section")) return;
  return dateField($, adjacent[0]);
}

type DatedLink = { link: Element; field: Element; date: number };

/** Index only repeated sibling rows with one title outside the metadata
 * branch. Bind by DOM identity so an undated row cannot shift later dates. */
export function repeatedLinkDates($: CheerioAPI) {
  const rows = new Map<Element, { field: Element; date: number } | null>();
  for (const field of $(dateCandidates).toArray()) {
    if (field.type !== "tag") continue;
    const row = field.parent;
    if (row?.type !== "tag" || !["div", "section", "li", "article", "tr"].includes(row.name)) continue;
    const date = dateField($, field);
    if (date !== undefined) rows.set(row, rows.has(row) ? null : { field, date });
  }
  const groups = new Map<Element, Map<string, DatedLink[]>>();
  for (const [row, match] of rows) {
    const parent = row.parent;
    if (!match || parent?.type !== "tag") continue;
    const links = $(row).find("a[href]").toArray().filter(link => !$.contains(match.field, link));
    if (links.length !== 1 || !$(links[0]).text().trim()) continue;
    const group = groups.get(parent) ?? new Map<string, DatedLink[]>();
    const key = row.name + "/" + match.field.name;
    const pairs = group.get(key) ?? [];
    pairs.push({ link: links[0], ...match });
    group.set(key, pairs);
    groups.set(parent, group);
  }
  const dates = new Map<Element, number>();
  const references = new Set<Element>();
  for (const group of groups.values()) {
    for (const pairs of group.values()) {
      if (new Set(pairs.map(({ link }) => link.attribs.href)).size < 2) continue;
      for (const { link, field, date } of pairs) {
        dates.set(link, date);
        for (const reference of $(field).find("a[href]").toArray()) references.add(reference);
      }
    }
  }
  return { dates, references };
}

/** Direct text also covers compact rows such as "16 Jul 2026 » <a>Title</a>". */
export function cardPublicationDate($: CheerioAPI, element: Element): number | undefined {
  const root = $(element);
  const fields = root.find(dateCandidates).toArray().filter(node =>
    !$(node).parentsUntil(element, "aside,footer,nav,blockquote,[itemprop='dateModified'],.updated,.modified").length &&
    !$(node).parentsUntil(element, machineDate).length &&
    !$(node).parentsUntil(element, metadata).toArray().some(parent => isMetadataField(parent) && editLabel.test($(parent).text().trim())));
  const publication = fields.filter(node => $(node).is("[itemprop='datePublished'],[data-published-at],[data-published]"));
  const times = fields.filter(node => $(node).is(machineDate));
  const candidates = publication.length ? publication : times.length ? times : fields;
  const dates = candidates.map(node => dateField($, node)).filter(value => value !== undefined);
  if (dates.length) return uniqueDate(dates);
  if (root.is("a,h1,h2,h3,h4,h5,h6")) return;
  return uniqueDate(root.contents().toArray().flatMap(child => child.type === "text" ? [parsePublishedAt(child.data)] : []));
}
