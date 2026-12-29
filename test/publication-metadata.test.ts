import { load } from "cheerio";
import { expect, it } from "vitest";
import { extractCalibrationCandidates, extractGenericPage, extractPagePublishedAt } from "../src/main/extractor";

const home = "https://journal.example/";
const row = (id: string, date: string, extra = "") => `<div>
  <div><a href="/stories/${id}">2022-01-01 的发现 ${id}</a>${extra}</div>
  <div class="post-meta"><span>${date}</span><span> · <a href="https://other.example/${id}">原文</a></span></div>
</div>`;
const rule = { version: 1 as const, itemRootSelector: 'a[href*="/stories/"]', selection: "automatic" as const };

it("binds dates to individual rows during discovery, calibration and selector replay", () => {
  const html = row("one", "2025-04-08") + row("two", "2025-02-28") + row("three", "2024-06-10");
  for (const entries of [extractGenericPage(html, home).entries, extractCalibrationCandidates(html, home)[0].preview,
    extractGenericPage(html, home, rule).entries]) {
    expect(entries.map(e => [e.title, e.publishedAt])).toEqual([
      ["2022-01-01 的发现 one", Date.UTC(2025, 3, 8)], ["2022-01-01 的发现 two", Date.UTC(2025, 1, 28)],
      ["2022-01-01 的发现 three", Date.UTC(2024, 5, 10)]
    ]);
  }
});

it("does not shift adjacent dates, infer a day from the title, or share dates across ambiguous destinations", () => {
  const html = row("one", "2025-03-08") + row("undated", "") + row("invalid", "2025-02-30") +
    row("ambiguous", "2025-01-01", '<a href="/stories/other">Another story</a>') +
    row("last", "2025-03-01") + '<nav>' + row("skip", "2025-01-04") + '</nav>';
  const entries = extractGenericPage(html, home, rule).entries;
  expect(entries.map(e => e.publishedAt)).toEqual([Date.UTC(2025, 2, 8), undefined, undefined, undefined, undefined, Date.UTC(2025, 2, 1)]);
});

it("retains manual field ownership, ignores misleading prose and separates publication from modification", () => {
  const html = `<article><h2><a href="/a">2020-01-01 回顾</a></h2><p>追溯到 2023-02-01 的事件</p>
    <time itemprop="dateModified" datetime="2025-01-12"></time>
    <time itemprop="datePublished" datetime="2024-01-17"></time><small class="chosen">2024-09-02</small></article>
    <article><h2><a href="/b">2021-01-01 回顾</a></h2><p>More from 2023-03-04 in our archive</p></article>`;
  const manual = { version: 1 as const, selection: "manual" as const, itemRootSelector: "article" };
  expect(extractGenericPage(html, home, manual).entries.map(e => e.publishedAt)).toEqual([Date.UTC(2024, 0, 17), undefined]);
  expect(extractGenericPage(html, home, { ...manual, timeSelector: ".chosen" }).entries[0].publishedAt).toBe(Date.UTC(2024, 8, 2));
});

it("reads metadata immediately beside a unique title without searching the article body", () => {
  const byline = '<div class="meta"><span>2025-07-01</span><span> · <a href="/original">原文链接</a></span></div>';
  const date = (html: string) => extractPagePublishedAt(load('<h1>2024-01-01 的报告</h1>' + html));
  expect(date(byline)).toBe(Date.UTC(2025, 6, 1));
  expect(date('<meta property="article:published_time" content="2025-06-04">' + byline)).toBe(Date.UTC(2025, 5, 4));
  for (const other of ['<h1>More</h1>' + byline, '<p>Text</p>' + byline, '<aside>' + byline + '</aside>',
    '<p>2025-07-01</p>', '<div class="meta"><span>2025-01-01</span><span>2025-05-05</span></div>',
    '<div class="updated">2025-07-01</div>']) expect(date(other)).toBeUndefined();
});

it("keeps the instant when a time element also displays a day", () => {
  const html = '<article><h2><a href="/one">短标题</a></h2><time datetime="2025-10-01T00:45+08:00"><span>2025-10-01</span></time></article>';
  expect(extractGenericPage(html, home, { version: 1, itemRootSelector: "article" }).entries[0].publishedAt)
    .toBe(Date.UTC(2025, 8, 30, 16, 45));
});

it("keeps attribution links out of automatic discovery and replay even on the same path prefix", () => {
  const html = (row("a", "2024-01-01") + row("b", "2024-01-02")).replaceAll("other.example/", "other.example/stories/");
  const fresh = extractGenericPage(html, home);
  expect(fresh.entries.map(entry => entry.url)).toEqual([home + "stories/a", home + "stories/b"]);
  expect(extractGenericPage(html, home, fresh.rule).entries).toEqual(fresh.entries);
  expect(extractGenericPage(html, home, { version: 1, selection: "manual", itemRootSelector: ".post-meta a" })
    .entries.map(entry => entry.url)).toEqual(["https://other.example/stories/a", "https://other.example/stories/b"]);
});

it.each(["Updated on 2025-10-09", "更新于 2025-10-09", "Last modified: <span>2025-10-09</span>"])(
  "does not promote an edit date in a byline (%s)", line => {
    const meta = '<div class="meta">' + line + '</div>';
    expect(extractPagePublishedAt(load("<h1>Title</h1>" + meta))).toBeUndefined();
    const html = '<article><a href="/one">Title</a>' + meta + '</article>';
    expect(extractGenericPage(html, home, { version: 1, itemRootSelector: "article" }).entries[0].publishedAt).toBeUndefined();
  }
);
