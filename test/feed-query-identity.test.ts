import { expect, it } from "vitest";
import { contentNormalizer } from "../src/main/content-normalizer";
import { ReadingDatabase } from "../src/main/database";
import { parseFeedForSync } from "../src/main/feed";

const feed = "https://journal.example/feed";
const queries = ["", "?", "?flag", "?flag=", "?q=a+b", "?q=a%20b"];

// 514c86d. An exact Feed link can be navigation. A different raw query or
// article route still identifies a sparse post, even with no metadata.
it.each(queries)("keeps neighboring posts when the Feed query is %j", async query => {
  const endpoint = feed + query;
  const navigation = endpoint + "#section?";
  const posts = [
    ...queries.filter(other => other !== query).map(other => feed + other + "#section?"),
    endpoint + "#/story?", endpoint + "#!/story?"
  ];
  const items = [navigation, ...posts].map((url, i) => ({ title: "Item " + i, url }));
  const xml = items.map(item => `<item><title>${item.title}</title><link>${item.url}</link></item>`).join("");
  const parsed = await parseFeedForSync(`<rss version="2.0"><channel><title>Journal</title>${xml}</channel></rss>`, endpoint);
  expect.soft(parsed.entries.map(item => item.url)).toEqual(posts);

  // Seed all items independently of the parser to exercise legacy cleanup.
  const db = new ReadingDatabase(":memory:");
  try {
    const source = db.createSource({ url: endpoint, title: "Journal", kind: "rss", pollingEnabled: true });
    db.saveEntries(items.map(item => contentNormalizer.normalize(item, source)));
    expect(db.deleteNonContentFeedNavigationEntries(source)).toBe(1);
    expect(db.deleteNonContentFeedNavigationEntries(source, true)).toBe(0);
    expect(db.listEntries(source.id).map(entry => entry.url).sort()).toEqual(posts.sort());
  } finally { db.close(); }
});
