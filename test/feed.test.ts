import { describe, expect, it } from "vitest";
import { discoverFeedUrls, hasFeedSignature, looksLikeFeed, parseFeed, parseFeedForReading, parseFeedForSync } from "../src/main/feed";

it("turns Atom HTML summaries into plain card text without exposing markup or script text", async () => {
  const xml='<feed xmlns="http://www.w3.org/2005/Atom"><title>Fixture</title><entry><id>one</id><title>One</title><link href="https://example.com/post"/><summary type="html">&lt;p&gt;Use &lt;strong&gt;tools&lt;/strong&gt; &amp;amp; code.&lt;/p&gt;&lt;p&gt;Literal &amp;lt;tag&amp;gt;&lt;/p&gt;&lt;script&gt;doNotDisplay()&lt;/script&gt;</summary></entry></feed>';
  expect((await parseFeed(xml,'https://example.com/feed')).entries[0].summary).toBe('Use tools & code. Literal <tag>');
});

it("recognizes an XML prolog with alternating instructions/comments without trusting a nested Feed", () => {
  const prolog = '<?xml version="1.0"?>\n<!-- publisher --><?xml-stylesheet type="text/xsl" href="/rss.xsl"?>\n<!-- feed follows -->';
  expect(hasFeedSignature(prolog + '<rss version="2.0"><channel/></rss>')).toBe(true);
  expect(hasFeedSignature(prolog + '<feed xmlns="http://www.w3.org/2005/Atom"/>')).toBe(true);
  expect(hasFeedSignature(prolog + '<html><rss/></html>')).toBe(false);
  expect(hasFeedSignature('<?xml-stylesheet href="/rss.xsl" <rss/>')).toBe(false);
});

it("does not turn a plain RSS description into a durable body, while retaining explicit plain content", async () => {
  const rss = '<rss version="2.0"><channel><title>Fixture</title><item><title>One</title><link>https://example.com/one</link><description>A plain introduction to the linked article.</description></item></channel></rss>';
  const parsed = await parseFeedForSync(rss, "https://example.com/feed");
  expect(parsed.entries[0].summary).toBe("A plain introduction to the linked article.");
  expect(parsed.bodies).toEqual([]);
  const long = "A full plain-text post with more content than its card summary. ".repeat(30);
  expect((await parseFeedForSync(rss.replace("A plain introduction to the linked article.",long),"https://example.com/feed")).bodies[0].html).toBe(long.trim());
  const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><title>Feed</title><entry><title>One</title><id>https://example.com/one</id><link href="https://example.com/one"/><content type="text">A complete plain authored post.</content></entry></feed>';
  expect((await parseFeedForReading(atom,"https://example.com/feed")).entries[0].feedContentHtml).toBe("A complete plain authored post.");
});

it("returns subscription metadata without transferring untrusted Feed HTML", async () => {
  const feed = await parseFeed(JSON.stringify({ version: "https://jsonfeed.org/version/1.1", title: "Fixture", items: [
    { id: "one", url: "https://example.com/one", title: "One", content_html: '<script>private-body-marker</script><p>Article body</p>' }
  ] }), "https://example.com/feed.json");
  expect(feed.entries[0]).not.toHaveProperty("feedContentHtml");
});

it.each([
  '<rss version="2.0"><channel><title>Fixture</title><item><title>One</title><link>https://example.com/one</link><description><![CDATA[<p>Body</p>]]></description></item></channel></rss>',
  '<feed xmlns="http://www.w3.org/2005/Atom"><title>Fixture</title><entry><title>One</title><id>one</id><link href="https://example.com/one"/><content type="html">&lt;p&gt;Body&lt;/p&gt;</content></entry></feed>'
])("preserves RSS/Atom metadata when opting out of the reader body", async (xml) => {
  const reader = await parseFeedForReading(xml, "https://example.com/feed");
  const metadata = await parseFeed(xml, "https://example.com/feed");
  expect(reader.entries[0].feedContentHtml).toContain("<p>Body</p>");
  const { feedContentHtml: _body, ...entry } = reader.entries[0];
  expect(metadata.entries).toEqual([entry]);
});

describe("feed parser", () => {
  it("normalizes Atom/RSS fields into reader entries", async () => {
    const feed = await parseFeed(
      `<?xml version="1.0"?><rss version="2.0"><channel><title>测试订阅</title><item><title>第一条</title><link>/first</link><pubDate>Thu, 14 Aug 2026 08:00:00 GMT</pubDate><description>第一条摘要</description></item></channel></rss>`,
      "https://example.com/feed.xml"
    );
    expect(feed.title).toBe("测试订阅");
    expect(feed.entries).toEqual([expect.objectContaining({
      title: "第一条",
      url: "https://example.com/first",
      summary: "第一条摘要",
      publishedAt: Date.UTC(2026, 7, 14, 8)
    })]);
  });

  it("keeps distinct RSS instants and validates the source date before normalization", async () => {
    const xml = `<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel>
      <item><title>A</title><link>/a</link><pubDate>Sun, 04 Feb 2024 00:30:04 +0800</pubDate></item>
      <item><title>B</title><link>/b</link><dc:date>2024-02-03T16:30:05.123Z</dc:date></item>
      <item><title>C</title><link>/c</link><pubDate>30 Feb 2024 12:00 GMT</pubDate></item>
      <item><title>D</title><link>/d</link><pubDate>2024-02-04T01:23:00</pubDate></item>
    </channel></rss>`;
    const { entries } = await parseFeedForSync(xml, "https://example.com/feed");
    expect(entries.map(entry => entry.publishedAt)).toEqual([
      Date.UTC(2024, 1, 3, 16, 30, 4), Date.UTC(2024, 1, 3, 16, 30, 5, 123), undefined, Date.UTC(2024, 1, 4)
    ]);
  });

  it("reads Atom publication times before updates and isolates malformed entry clocks", async () => {
    const xml = `<feed xmlns="http://www.w3.org/2005/Atom">
      <entry><title>A</title><link href="/a"/><published>2024-03-01T01:23:00.7+08:00</published><updated>2025-02-02T02:20:00Z</updated></entry>
      <entry><title>B</title><link href="/b"/><published>2024-03-01T25:00:00Z</published></entry>
      <entry><title>C</title><link href="/c"/><updated>2024-02-29T17:23:01Z</updated></entry>
      <entry><title>D</title><link href="/d"/><published>2024-02-30T01:00:00Z</published></entry>
    </feed>`;
    const { entries } = await parseFeed(xml, "https://example.com/atom");
    expect(entries.map(entry => entry.publishedAt)).toEqual([
      Date.UTC(2024, 1, 29, 17, 23, 0, 700), undefined, Date.UTC(2024, 1, 29, 17, 23, 1), undefined
    ]);
  });

  it("preserves JSON Feed publication and modification precision", async () => {
    const json = JSON.stringify({ version: "https://jsonfeed.org/version/1", items: [
      { title: "A", url: "/a", date_published: "2024-01-01T00:00:01+08:00", date_modified: "2024-01-02T00:00:00Z" },
      { title: "B", url: "/b", date_modified: "2023-12-31T16:00:01.123Z" },
      { title: "C", url: "/c", date_published: "2024-01-01T23:61Z" }
    ] });
    const { entries } = await parseFeedForReading(json, "https://example.com/feed.json");
    expect(entries.map(entry => entry.publishedAt)).toEqual([
      Date.UTC(2023, 11, 31, 16, 0, 1), Date.UTC(2023, 11, 31, 16, 0, 1, 123), undefined
    ]);
  });

  it("accepts JSON Feed", async () => {
    const feed = await parseFeed(
      JSON.stringify({ version: "https://jsonfeed.org/version/1", title: "JSON Feed", icon: "/assets/site-icon.png", items: [{ id: "x", url: "/post", title: "JSON 条目", summary: "摘要" }] }),
      "https://example.com/feed.json"
    );
    expect(feed.entries[0]).toMatchObject({ title: "JSON 条目", url: "https://example.com/post" });
    expect(feed.iconUrl).toBe("https://example.com/assets/site-icon.png");
  });

  it("maps RSS and Atom category terms into publisher-scoped facets", async () => {
    const rss = await parseFeed(
      `<?xml version="1.0"?><rss version="2.0"><channel><title>Facet Feed</title><item><title>RSS item</title><link>/rss-item</link><category domain="https://example.com/categories">Machine Learning</category><category>Systems</category></item></channel></rss>`,
      "https://example.com/feed.xml"
    );
    const atom = await parseFeed(
      `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Facet Feed</title><entry><title>Atom item</title><id>https://example.com/atom-item</id><link href="https://example.com/atom-item"/><category term="ml" label="Machine Learning"/><category term="systems"/></entry></feed>`,
      "https://example.com/atom.xml"
    );

    expect(rss.entries[0]?.facets).toEqual([
      { scheme: "feed:https://example.com:category", key: "machine-learning", label: "Machine Learning" },
      { scheme: "feed:https://example.com:category", key: "systems", label: "Systems" }
    ]);
    expect(atom.entries[0]?.facets).toEqual([
      { scheme: "feed:https://example.com:category", key: "ml", label: "Machine Learning" },
      { scheme: "feed:https://example.com:category", key: "systems", label: "systems" }
    ]);
  });

  it("maps JSON Feed tags into source-scoped tag facets", async () => {
    const feed = await parseFeed(
      JSON.stringify({ version: "https://jsonfeed.org/version/1", title: "JSON Feed", items: [{ id: "x", url: "/post", title: "JSON 条目", tags: ["AI", "中文 标签", "AI"] }] }),
      "https://example.com/feed.json"
    );

    expect(feed.entries[0]?.facets).toEqual([
      { scheme: "feed:https://example.com:tag", key: "ai", label: "AI" },
      { scheme: "feed:https://example.com:tag", key: "中文-标签", label: "中文 标签" }
    ]);
  });

  it("retains a declared RSS channel image as source metadata", async () => {
    const feed = await parseFeed(
      `<?xml version="1.0"?><rss version="2.0"><channel><title>测试订阅</title><image><url>/static/logo.png</url><title>测试订阅</title><link>https://example.com/</link></image><item><title>第一条</title><link>/first</link></item></channel></rss>`,
      "https://example.com/feed.xml"
    );

    expect(feed.iconUrl).toBe("https://example.com/static/logo.png");
  });

  it("keeps a bounded feed body only on the transient parsed item", async () => {
    const feed = await parseFeedForReading(
      `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>测试订阅</title><item><title>完整条目</title><link>/post</link><description>卡片摘要</description><content:encoded><![CDATA[<p>订阅提供的 <strong>完整正文</strong></p>]]></content:encoded></item></channel></rss>`,
      "https://example.com/feed.xml"
    );

    expect(feed.entries[0]).toMatchObject({
      summary: "卡片摘要",
      feedContentHtml: "<p>订阅提供的 <strong>完整正文</strong></p>"
    });
  });

  it("keeps JSON Feed content_html on the transient item", async () => {
    const feed = await parseFeedForReading(
      JSON.stringify({ version: "https://jsonfeed.org/version/1", title: "JSON Feed", items: [{ id: "x", url: "/post", title: "JSON 条目", content_html: "<p>完整 JSON 正文</p>" }] }),
      "https://example.com/feed.json"
    );

    expect(feed.entries[0]?.feedContentHtml).toBe("<p>完整 JSON 正文</p>");
  });

  it("skips metadata-less social and homepage links accidentally encoded as RSS items", async () => {
    const feed = await parseFeed(
      `<?xml version="1.0"?><rss version="2.0"><channel><title>AINews</title>
        <item><title>AINews</title><link>https://news.example/</link></item>
        <item><title>GitHub</title><link>https://github.com/example</link></item>
        <item><title>X (@example)</title><link>https://x.com/example</link></item>
        <item><title>A real sparse post</title><link>https://news.example/posts/real</link></item>
      </channel></rss>`,
      "https://news.example/"
    );
    expect(feed.entries).toEqual([expect.objectContaining({ title: "A real sparse post", url: "https://news.example/posts/real" })]);
  });

  it("discovers an RSS endpoint linked from a page footer", () => {
    const urls = discoverFeedUrls(
      `<html><body><footer><a href="/rss.xml" aria-label="RSS feed"><svg></svg></a></footer></body></html>`,
      "https://news.example/"
    );
    expect(urls).toEqual(["https://news.example/rss.xml"]);
  });

  it("accepts a type-declared Feed even when its path does not mention feeds", () => {
    const urls = discoverFeedUrls(
      `<link rel="alternate" type="application/atom+xml" href="/subscribe">`,
      "https://news.example/"
    );
    expect(urls).toEqual(["https://news.example/subscribe"]);
  });

  it("recognizes only a real JSON Feed before granting a larger response budget", () => {
    expect(hasFeedSignature('{"version":"https://jsonfeed.org/version/1.1","items":[]}')).toBe(true);
    expect(hasFeedSignature('{"items":[{"title":"ordinary API data"}]}')).toBe(false);
  });

  it("does not classify arbitrary XML or JSON as a Feed based only on MIME type", () => {
    expect(looksLikeFeed("application/xml", "<root><item>ordinary XML</item></root>")).toBe(false);
    expect(looksLikeFeed("application/json", '{"items":["ordinary API data"]}')).toBe(false);
    expect(looksLikeFeed("application/rss+xml", "<html>mislabeled page</html>")).toBe(false);
  });
});
