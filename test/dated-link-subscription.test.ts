import { expect, it } from "vitest";
import { ConnectorRegistry } from "../src/main/connector-registry";
import { GenericConnector } from "../src/main/connectors";
import { ReadingDatabase } from "../src/main/database";
import { AUTOMATIC_RULE_REVISION, PUBLICATION_DATE_REVISION } from "../src/main/extractor";
import { FEED_DISCOVERY_REVISION } from "../src/main/feed";
import type { PublicHttpClient, TextResponse, TextValidators } from "../src/main/http";
import { SourceProbe } from "../src/main/source-probe";
import { SourceService } from "../src/main/source-service";
import { SyncManager } from "../src/main/sync-manager";
import type { ZhihuFollowConnector } from "../src/main/zhihu-follow";

const home = "https://journal.example/";
// The preview follows document order. The saved list must follow publication order.
const days = [4, 9, 1, 6, 3, 10, 7, 8, 5, 12, 2, 11];
const entries = days.map((day, i) => ({
  url: `${home}notes/${i + 1}/`, title: `短笔记 ${i + 1}`, publishedAt: Date.UTC(2025, 7, day)
}));
const newestFirst = [...entries].sort((a, b) => b.publishedAt - a.publishedAt);
const page = `<title>随笔</title><main>${entries.map(({ title }, i) => `
  <div><div><a href="/notes/${i + 1}/">${title}</a></div>
    <div class="meta"><span>2025-08-${String(days[i]).padStart(2, "0")}</span>
      <span> · <a href="https://elsewhere.example/items/${i + 1}">原文</a></span></div>
  </div>`).join("")}</main>`;

function fixture() {
  const requests: { url: string; etag?: string }[] = [];
  const http = {
    async getText(url: string, cached?: TextValidators): Promise<TextResponse> {
      requests.push({ url, etag: cached?.etag });
      if (url !== home) throw new Error("Unexpected detail request");
      return { url, contentType: "text/html", status: cached ? 304 : 200, text: cached ? "" : page, etag: '"current"' };
    }
  } as PublicHttpClient;
  const db = new ReadingDatabase(":memory:");
  const registry = new ConnectorRegistry();
  registry.register(new GenericConnector(http));
  const sync = new SyncManager(db, registry);
  const service = new SourceService(db, new SourceProbe(http), sync, {} as ZhihuFollowConnector, registry);
  return { db, service, sync, requests, close: async () => { await sync.close(); db.close(); } };
}

it("previews ten dated title links and collects every row without following detail or attribution links", async () => {
  const { db, service, requests, close } = fixture();
  try {
    const { token, probe } = await service.preview(home);
    expect(probe.kind).toBe("generic");
    expect(probe.preview).toMatchObject(entries.slice(0, 10));
    const source = await service.confirm(token);
    expect(db.listEntries(source.id)).toMatchObject(newestFirst);
    expect(requests.map(request => request.url)).toEqual([home, home]);
  } finally { await close(); }
});

it("replays a legacy anchor rule once, repairs card dates in place and resumes conditional sync", async () => {
  const { db, sync, requests, close } = fixture();
  try {
    const source = db.createSource({
      url: home, title: "随笔", kind: "generic", pollingEnabled: true,
      extractionRule: {
        version: 1, selection: "automatic", itemRootSelector: 'a[href*="/notes/"]',
        autoRepairRevision: AUTOMATIC_RULE_REVISION, feedDiscoveryRevision: FEED_DISCOVERY_REVISION,
        publicationDateRevision: 2
      }
    });
    const collected = Date.UTC(2025, 8, 1);
    const old = sync.prepareEntries(source, entries.map(({ url, title }, i) => ({
      url, title, publishedAt: i === 0 ? collected : undefined, observedAt: collected
    }))).map(entry => ({ ...entry, createdAt: collected }));
    db.saveEntries(old, { collectionKind: "initial" });
    db.markRead(old[0].id, true);
    db.markFavorite(old[1].id, true);
    db.markSuccess(source, { etag: '"legacy"', validatorUrl: home, collectionComplete: true });
    expect(db.getSource(source.id)).toMatchObject({ etag: '"legacy"', validatorUrl: home });
    const collectionDay = { sourceId: source.id, collectedToday: true, startAt: collected, endAt: collected + 86_400_000 };
    expect(db.listEntries(collectionDay).map(entry => entry.id)).toEqual([old[0].id]);

    const refreshed = await sync.syncSource(source.id);
    expect(refreshed.inserted).toBe(0);
    expect(db.getSource(source.id)?.extractionRule?.publicationDateRevision).toBe(PUBLICATION_DATE_REVISION);
    expect(db.listEntries(source.id)).toMatchObject(newestFirst);
    expect(db.listEntries(collectionDay)).toEqual([]);
    for (const [i, entry] of old.entries()) {
      expect(db.getEntry(entry.id)).toMatchObject({
        ...entries[i], sourceId: source.id, createdAt: collected, observedAt: collected,
        read: i === 0, favorite: i === 1, origins: [{ sourceId: source.id, originalUrl: entry.url }]
      });
    }

    expect((await sync.syncSource(source.id)).inserted).toBe(0);
    expect(requests).toEqual([{ url: home, etag: undefined }, { url: home, etag: '"current"' }]);
    expect(db.listEntries(source.id)).toMatchObject(newestFirst);
  } finally { await close(); }
});
