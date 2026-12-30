import {articleDocumentHtml} from "../src/shared/article-document";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ArticleLibrary } from "../src/main/article-library";
import { ArticleReader } from "../src/main/article-reader";
import { withArticleDocument } from "../src/main/article-document";
import { ReadingDatabase } from "../src/main/database";
import { RssConnector, GenericConnector } from "../src/main/connectors";
import { ConnectorRegistry } from "../src/main/connector-registry";
import { SyncManager } from "../src/main/sync-manager";
import { HttpStatusError, NetworkRequestError, type PublicHttpClient } from "../src/main/http";
import { RobotsDisallowedError } from "../src/main/robots";
import { contentNormalizer } from "../src/main/content-normalizer";

const IMAGE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jS1sAAAAASUVORK5CYII=";
const body = `<h2>技术说明</h2><p>${"可离线阅读的正文和 English text。".repeat(25)}</p><table><tr><th>字段</th><th>值</th></tr><tr><td>版本</td><td>1</td></tr></table><pre><code>const x = 1;\n  return x;</code></pre><p>$x^2$</p><img src="https://example.com/one.png"><figure><img src="https://example.com/two.png"><figcaption>图注</figcaption></figure>`;
const rss = (include = true) => `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Feed</title>${include ? `<item><title>Original</title><link>https://example.com/post</link><pubDate>Fri, 23 Oct 2026 09:00:00 GMT</pubDate><description>Short excerpt</description><content:encoded><![CDATA[${body}]]></content:encoded></item>` : ""}</channel></rss>`;
const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function location() { const dir = mkdtempSync(join(tmpdir(), "article-library-test-")); directories.push(dir); return join(dir, "library.sqlite"); }
function fixture(file = ":memory:", generic = false) {
  const db = new ReadingDatabase(file);
  const source = db.createSource({ url: "https://example.com/feed", title: "Example", kind: generic ? "generic" : "rss", pollingEnabled: true, ...(generic ? { extractionRule: { version: 1, feedUrl: "https://example.com/feed" } } : {}) });
  const state = { online: true, included: true, status: 200 };
  const http = {
    getText: vi.fn(async (url: string) => {
      if (!state.online) throw new NetworkRequestError();
      if (url !== source.url) throw new RobotsDisallowedError();
      return { status: state.status, url, text: state.status === 304 ? "" : rss(state.included), contentType: "application/rss+xml", etag: '"latest"' };
    }),
    getImageDataUrl: vi.fn(async () => { if (!state.online) throw new NetworkRequestError(); return IMAGE; })
  };
  const transport = http as unknown as PublicHttpClient;
  const renderer = { render: vi.fn(async () => { throw new RobotsDisallowedError(); }) };
  const reader = new ArticleReader(transport, renderer);
  const library = new ArticleLibrary(db, reader, transport);
  const registry = new ConnectorRegistry(); registry.register(generic ? new GenericConnector(transport, renderer) : new RssConnector(transport));
  const sync = new SyncManager(db, registry, undefined, undefined, library);
  return { db, source, state, http, transport, reader, renderer, library, sync, async close() { await sync.close(); await library.close(); db.close(); } };
}

it.each([false, true])("saves supplied Feed documents atomically for RSS and declared generic feeds (generic=%s)", async generic => {
  const f = fixture(":memory:", generic);
  try {
    f.library.start(); await f.sync.syncSource(f.source.id);
    const entry = f.db.listEntries(f.source.id)[0];
    await vi.waitFor(() => expect(f.db.articles.image(entry.id, "https://example.com/two.png")).toBe(IMAGE));
    expect(f.db.articles.image(entry.id, "https://example.com/one.png")).toBe(IMAGE);
    await f.library["worker"];
    f.state.included = false; await f.sync.syncSource(f.source.id);
    f.state.status = 304; await f.sync.syncSource(f.source.id);
    f.state.online = false; f.http.getText.mockClear(); f.http.getImageDataUrl.mockClear();
    const article = await f.library.read(entry, f.source);
    expect(article.contentMode).toBe("feed_body");
    expect(article.savedAt).toBeTypeOf("number");
    expect(articleDocumentHtml(article.document!)).toContain("<table>"); expect(articleDocumentHtml(article.document!)).toContain("const x = 1"); expect(articleDocumentHtml(article.document!)).toContain("katex");
    expect(await f.library.loadImage(entry, "https://example.com/one.png")).toBe(IMAGE);
    expect(await f.library.loadImage(entry, "https://example.com/two.png")).toBe(IMAGE);
    expect(f.http.getText).not.toHaveBeenCalled(); expect(f.http.getImageDataUrl).not.toHaveBeenCalled();
    expect(f.db.listEntries(f.source.id)).toHaveLength(1);
  } finally { await f.close(); }
});

it("survives database/process service restart with every body image available offline", async () => {
  const path = location(); const f = fixture(path); let id: string;
  try {
    f.library.start(); await f.sync.syncSource(f.source.id); id = f.db.listEntries(f.source.id)[0].id;
    await vi.waitFor(() => expect(f.db.articles.image(id, "https://example.com/two.png")).toBe(IMAGE));
    await f.library["worker"];
  } finally { await f.close(); }
  const db = new ReadingDatabase(path);
  const http = { getText: vi.fn(async () => { throw new NetworkRequestError(); }), getImageDataUrl: vi.fn(async () => { throw new NetworkRequestError(); }) };
  const lib = new ArticleLibrary(db, new ArticleReader(http as never, { render: vi.fn() }), http as never);
  try {
    lib.start(); const entry = db.getEntry(id!)!;
    expect(articleDocumentHtml((await lib.read(entry, db.getSource(entry.sourceId))).document!)).toContain("技术说明");
    for (const url of ["https://example.com/one.png", "https://example.com/two.png"]) expect(await lib.loadImage(entry, url)).toBe(IMAGE);
    expect(http.getText).not.toHaveBeenCalled(); expect(http.getImageDataUrl).not.toHaveBeenCalled();
  } finally { await lib.close(); db.close(); }
});

it("rolls back cards, bodies and validators together when body storage fails", async () => {
  const f = fixture(); const failure = vi.spyOn(f.db.articles, "save").mockImplementation(() => { throw new Error("fixture disk failure"); });
  try {
    await expect(f.sync.syncSource(f.source.id)).rejects.toThrow("fixture disk failure");
    expect(f.db.listEntries(f.source.id)).toHaveLength(0);
    expect(f.db.getSource(f.source.id)?.etag).toBeUndefined();
    expect(f.db.getSource(f.source.id)?.metadataRevision).toBeUndefined();
    failure.mockRestore(); await f.sync.syncSource(f.source.id);
    expect(f.db.listEntries(f.source.id)).toHaveLength(1); expect(f.db.getSource(f.source.id)?.etag).toBe('"latest"');
  } finally { await f.close(); }
});

it("does not downgrade an acquired original to a Feed body or summary", async () => {
  const f = fixture();
  try {
    await f.sync.syncSource(f.source.id); const entry = f.db.listEntries(f.source.id)[0];
    const original = withArticleDocument({ entryId: entry.id, url: entry.url, title: entry.title, renderProfile: "standard", contentHtml: `<p>${"Full original ".repeat(60)}</p>` });
    f.db.articles.save(entry.id, original);
    await f.sync.syncSource(f.source.id);
    expect(f.db.articles.read(entry.id,"",true)?.contentHtml).toContain("Full original");
    expect(f.db.articles.save(entry.id, { ...original, contentMode: "feed_summary" })).toBe(false);
    expect(() => f.db.articles.save(entry.id, withArticleDocument({ ...original, document: undefined, contentHtml: "<p></p>" }))).toThrow("正文为空");
    f.state.online = false;
    await expect(f.library.read(entry, f.source, { refresh: true })).rejects.toBeInstanceOf(Error);
    expect(articleDocumentHtml((await f.library.read(entry, f.source)).document!)).toContain("Full original");
  } finally { await f.close(); }
});

it("retains shared documents and images until the last source is removed, then rejects late writes", async () => {
  const f = fixture();
  try {
    f.library.start(); await f.sync.syncSource(f.source.id); const entry = f.db.listEntries(f.source.id)[0];
    await vi.waitFor(() => expect(f.db.articles.image(entry.id, "https://example.com/two.png")).toBe(IMAGE));
    const article = f.db.articles.read(entry.id,"",true)!;
    const second = f.db.createSource({ url: "https://other.example/feed", title: "Other", kind: "rss", pollingEnabled: true });
    f.db.saveEntries([contentNormalizer.normalize({ url: entry.url, title: entry.title }, second)]);
    f.db.deleteSource(f.source.id);
    expect(f.db.articles.read(entry.id,"",true)).toBeDefined(); expect(f.db.articles.image(entry.id, "https://example.com/one.png")).toBe(IMAGE);
    f.db.deleteSource(second.id);
    expect(f.db.articles.read(entry.id,"",true)).toBeUndefined(); expect(f.db.articles.image(entry.id, "https://example.com/one.png")).toBeUndefined();
    expect(f.db.articles.save(entry.id, article)).toBe(false);
    f.db.articles.registerImage(entry.id, "https://example.com/one.png", entry.url);
    f.db.articles.saveImage(entry.id, "https://example.com/one.png", IMAGE);
    expect(f.db.articles.ownsImage(entry.id, "https://example.com/one.png")).toBe(false);
  } finally { await f.close(); }
});

it.each(["generic", "zhihu_follow"] as const)("persists successfully acquired %s pages through the same reader wrapper", async kind => {
  const db = new ReadingDatabase(":memory:"); const source = db.createSource({ url: "https://example.com/", title: "Source", kind, pollingEnabled: true });
  const entry = contentNormalizer.normalize({ url: "https://example.com/article", title: "Original" }, source); db.saveEntries([entry]);
  const http = { getText: vi.fn(async () => ({ url: entry.url, contentType: "text/html", status: 200, text: `<article>${body}</article>` })), getImageDataUrl: vi.fn(async () => IMAGE) };
  const render = vi.fn(async () => ({ url: entry.url, html: `<article>${body}</article>` }));
  const library = new ArticleLibrary(db, new ArticleReader(http as never, { render }, kind === "zhihu_follow" ? render : undefined), http as never);
  try {
    await library.read(entry, source);
    http.getText.mockRejectedValue(new NetworkRequestError()); render.mockRejectedValue(new Error("session expired"));
    expect((await library.read(entry, source)).savedAt).toBeTypeOf("number");
    expect(db.articles.read(entry.id)?.document?.children.length).toBeGreaterThan(1);
  } finally { await library.close(); db.close(); }
});

it("does not save failed original extraction or summaries as complete documents", async () => {
  const f = fixture();
  try {
    const entry = contentNormalizer.normalize({ url: "https://example.com/missing", title: "Missing", summary: "A collected description that is only a summary and not a complete article." }, f.source); f.db.saveEntries([entry]);
    expect((await f.library.read(entry, f.source)).contentMode).toBe("feed_summary");
    expect(f.db.articles.read(entry.id,"",true)).toBeUndefined();
  } finally { await f.close(); }
});

it("recovers a stopped media job on restart and cannot leak arbitrary images through IPC", async () => {
  const f = fixture();
  try {
    await f.sync.syncSource(f.source.id); const entry = f.db.listEntries(f.source.id)[0];
    const job = f.db.articles.pendingMedia()[0]; f.db.articles.beginMedia(job);
    f.db.articles.recover(); expect(f.db.articles.pendingMedia()[0].attempts).toBe(0);
    f.library.start(); await vi.waitFor(() => expect(f.db.articles.image(entry.id, job.url)).toBe(IMAGE));
    await expect(f.library.loadImage(entry, "https://example.com/unowned.png")).rejects.toThrow("不属于");
    await expect(f.library.loadImage(entry, "http://127.0.0.1/private")).rejects.toThrow("本机");
  } finally { await f.close(); }
});

it("acquires only newly enqueued missing bodies and shuts down without resurrecting deleted entries", async () => {
  const f = fixture();
  try {
    const entry = contentNormalizer.normalize({ url: "https://example.com/post", title: "Original" }, f.source); f.db.saveEntries([entry]);
    // Background acquisition uses the same Reader and its Feed fallback, not a site-specific fetcher.
    f.db.articles.enqueue(entry.id); f.library.start();
    await vi.waitFor(() => expect(f.db.articles.read(entry.id,"",true)).toBeDefined());
    await vi.waitFor(() => expect(f.db.articles.image(entry.id, "https://example.com/two.png")).toBe(IMAGE));
    f.db.deleteSource(f.source.id);
    expect(f.db.articles.pendingMedia()).toEqual([]); expect(f.db.articles.nextAcquisition()).toBeUndefined();
  } finally { await f.close(); }
});

it("cancels and drains a running media download, then resumes it on service restart", async () => {
  const path = location(), f = fixture(path);
  await f.sync.syncSource(f.source.id);
  const entry = f.db.listEntries(f.source.id)[0];
  const signals: AbortSignal[] = [];
  f.http.getImageDataUrl.mockImplementation((...args: unknown[]) => {
    const signal = (args[2] as { signal: AbortSignal }).signal; signals.push(signal);
    return new Promise<string>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  f.library.start(); await vi.waitFor(() => expect(signals).toHaveLength(2));
  await f.close(); expect(signals.every(signal => signal.aborted)).toBe(true);
  const db = new ReadingDatabase(path), http = { getImageDataUrl: vi.fn(async () => IMAGE) };
  const library = new ArticleLibrary(db, new ArticleReader(http as never, { render: vi.fn() }), http as never);
  try {
    library.start(); await vi.waitFor(() => expect(db.articles.image(entry.id, "https://example.com/two.png")).toBe(IMAGE));
    expect(http.getImageDataUrl).toHaveBeenCalledTimes(2);
  } finally { await library.close(); db.close(); }
});

it("retries transient media failures with a finite budget without retrying permanent denial", async () => {
  const f = fixture();
  try {
    await f.sync.syncSource(f.source.id); const entry = f.db.listEntries(f.source.id)[0];
    f.http.getImageDataUrl.mockRejectedValue(new NetworkRequestError()); f.library.start();
    await vi.waitFor(() => expect(f.http.getImageDataUrl).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(f.db.articles.pendingMedia()).toHaveLength(0));
    f.http.getImageDataUrl.mockResolvedValue(IMAGE); f.library.onNetworkRestored();
    await vi.waitFor(() => expect(f.db.articles.image(entry.id, "https://example.com/two.png")).toBe(IMAGE));
    const image = { entry_id: entry.id, url: "https://example.com/denied.png", referrer: entry.url, state: "pending", attempts: 0 };
    f.db.articles.registerImage(entry.id, image.url, entry.url); f.db.articles.beginMedia(image); f.db.articles.finishMedia(image, "robots_disallowed", false);
    f.library.onNetworkRestored(); expect(f.db.articles.pendingMedia()).toHaveLength(0);
  } finally { await f.close(); }
});

it("keeps the acquired Feed immediately and upgrades to a full original in the shared background queue", async () => {
  const f = fixture();
  const getText = f.http.getText.getMockImplementation()!;
  f.http.getText.mockImplementation(async url => url === "https://example.com/post" ? {
    url, status: 200, etag: "original", contentType: "text/html",
    text: `<html><head><title>Full original</title></head><body><article><h1>Full original</h1><p>${"Additional original details beyond the Feed. ".repeat(60)}</p></article></body></html>`
  } : getText(url));
  try {
    await f.sync.syncSource(f.source.id); const entry=f.db.listEntries(f.source.id)[0];
    expect(f.db.articles.read(entry.id,"",true)?.contentMode).toBe("feed_body");
    f.library.start(); await f.library["worker"];
    expect(f.db.articles.read(entry.id,"",true)?.contentHtml).toContain("Additional original details");
    expect(f.db.articles.read(entry.id,"",true)?.contentMode).not.toBe("feed_body");
    f.state.online=false;
    expect(articleDocumentHtml((await f.library.read(entry,f.source)).document!)).toContain("Additional original details");
  } finally { await f.close(); }
});

it("isolates invalid image bytes without blocking later batches or falsely marking the asset ready", async () => {
  const f = fixture();
  try {
    await f.sync.syncSource(f.source.id); const entry=f.db.listEntries(f.source.id)[0];
    const saved=f.db.articles.read(entry.id,"",true)!;
    f.db.articles.save(entry.id,withArticleDocument({...saved,document:undefined,contentHtml:saved.contentHtml+Array.from({length:5},(_,i)=>`<img src="https://example.com/extra-${i}.png">`).join("")}));
    f.db.articles.finishAcquisition(entry.id);
    f.http.getImageDataUrl.mockImplementationOnce(async()=>"data:image/png;base64,");
    f.library.start(); await f.library["worker"];
    expect(f.db.articles.image(entry.id,"https://example.com/one.png")).toBeUndefined();
    expect(f.db.articles.image(entry.id,"https://example.com/extra-4.png")).toBe(IMAGE);
    expect(f.db.articles.pendingMedia()).toHaveLength(0);
    const calls=f.http.getImageDataUrl.mock.calls.length;
    f.library.onNetworkRestored(); await f.library["worker"];
    expect(f.http.getImageDataUrl).toHaveBeenCalledTimes(calls);
  } finally { await f.close(); }
});

it("keeps sibling downloads in the worker lifetime when a disk write fails", async () => {
  const f=fixture();let finish:((value:string)=>void)|undefined;
  const warn=vi.spyOn(console,"warn").mockImplementation(()=>undefined);
  try {
    await f.sync.syncSource(f.source.id);
    const save=vi.spyOn(f.db.articles,"saveImage").mockImplementationOnce(()=>{throw new Error("fixture disk failure");});
    f.http.getImageDataUrl.mockResolvedValueOnce(IMAGE).mockImplementationOnce(()=>new Promise<string>(resolve=>{finish=resolve;}));
    f.library.start();let settled=false;
    void f.library["worker"]!.then(()=>{settled=true;});
    await vi.waitFor(()=>expect(save).toHaveBeenCalledTimes(1));
    expect(finish).toBeTypeOf("function");expect(settled).toBe(false);
    finish!(IMAGE);await f.library["worker"];
    expect(settled).toBe(true);expect(save).toHaveBeenCalledTimes(2);
  } finally { finish?.(IMAGE);await f.close();warn.mockRestore(); }
});

it('reclassifies legacy unknowns once while retaining the retry budget and explicit denials',async()=>{
 const f=fixture();try{
  await f.sync.syncSource(f.source.id);const entry=f.db.listEntries(f.source.id)[0];
  for(const reason of ['unknown','unclassified','robots_disallowed']){
   const row={entry_id:entry.id,url:`https://example.com/${reason}.png`,referrer:entry.url,state:'pending',attempts:0};
   f.db.articles.registerImage(entry.id,row.url,entry.url);f.db.articles.beginMedia(row);f.db.articles.finishMedia(row,reason,false);
  }
  f.db.articles.recover();
  const pending=f.db.articles.pendingMedia().filter(r=>r.url.endsWith('unknown.png'));
  expect(pending).toHaveLength(1);expect(pending[0].attempts).toBe(1);
  f.db.articles.beginMedia(pending[0]);f.db.articles.finishMedia(pending[0],'unclassified',false);f.db.articles.recover();
  expect(f.db.articles.pendingMedia().some(r=>/unknown|unclassified|robots_disallowed/.test(r.url))).toBe(false);
 }finally{await f.close()}
});

it('rechecks persisted original and images before queued background acquisition',async()=>{
 const f=fixture();try{
  await f.sync.syncSource(f.source.id);const entry=f.db.listEntries(f.source.id)[0];
  f.db.articles.save(entry.id,withArticleDocument({entryId:entry.id,title:entry.title,url:entry.url,renderProfile:'standard',contentHtml:body}));
  f.db.articles.saveImage(entry.id,'https://example.com/one.png',IMAGE);f.db.articles.saveImage(entry.id,'https://example.com/two.png',IMAGE);
  f.http.getText.mockClear();f.library.start();await f.library['worker'];
  expect(f.http.getText).not.toHaveBeenCalled();expect(f.http.getImageDataUrl).not.toHaveBeenCalled();
  const convert=vi.spyOn(f.reader,'readFeedBody');await f.sync.syncSource(f.source.id);
  expect(convert).not.toHaveBeenCalled();expect(f.http.getText).toHaveBeenCalledTimes(1);
 }finally{await f.close()}
});

it('coalesces concurrent original reads, isolates waiter cancellation, and preserves explicit refresh',async()=>{
 const f=fixture();try{
  const entry=contentNormalizer.normalize({url:'https://example.com/new-original',title:'Technical original'},f.source);f.db.saveEntries([entry]);
  let finish!:(article:ReturnType<typeof withArticleDocument>)=>void;
  const article=withArticleDocument({entryId:entry.id,title:entry.title,url:entry.url,renderProfile:'standard',contentHtml:body});
  const read=vi.spyOn(f.reader,'read').mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve})).mockResolvedValue(article);
  const controller=new AbortController();const first=f.library.read(entry,f.source,{signal:controller.signal});const rejected=expect(first).rejects.toThrow();
  const second=f.library.read(entry,f.source);await vi.waitFor(()=>expect(read).toHaveBeenCalledTimes(1));controller.abort();await rejected;finish(article);await second;
  await f.library.read(entry,f.source);expect(read).toHaveBeenCalledTimes(1);
  await f.library.read(entry,f.source,{refresh:true});expect(read).toHaveBeenCalledTimes(2);
 }finally{await f.close()}
});

it('reuses exact owned image/referrer bytes across entries after restart, without borrowing other referrers or resurrecting deleted ownership',async()=>{
 const path=location(),f=fixture(path);let firstId:string,otherId:string;
 try{
  await f.sync.syncSource(f.source.id);const first=f.db.listEntries(f.source.id)[0];firstId=first.id;
  const otherSource=f.db.createSource({url:'https://example.com/other-feed',title:'Other feed',kind:'rss',pollingEnabled:true});
  const other=contentNormalizer.normalize({url:'https://example.com/other',title:'Other technical article'},otherSource);f.db.saveEntries([other]);otherId=other.id;
  f.db.articles.saveImage(firstId,'https://example.com/one.png',IMAGE);
  f.db.articles.registerImage(otherId,'https://example.com/one.png',first.url);
  f.db.articles.registerImage(otherId,'https://example.com/two.png',other.url);
  f.db.articles.saveImage(firstId,'https://example.com/two.png',IMAGE);
 }finally{await f.close()}
 const db=new ReadingDatabase(path),http={getImageDataUrl:vi.fn(async()=>IMAGE)};
 const library=new ArticleLibrary(db,{} as ArticleReader,http as unknown as PublicHttpClient);
 try{
  const other=db.getEntry(otherId!)!;
  expect(await library.loadImage(other,'https://example.com/one.png')).toBe(IMAGE);expect(http.getImageDataUrl).not.toHaveBeenCalled();
  expect(db.articles.image(other.id,'https://example.com/one.png')).toBe(IMAGE);
  await library.loadImage(other,'https://example.com/two.png');expect(http.getImageDataUrl).toHaveBeenCalledTimes(1);
  db.deleteSource(db.getEntry(firstId!)!.sourceId);
  expect(db.articles.image(other.id,'https://example.com/one.png')).toBe(IMAGE);
  expect(db.articles.reuseImage('deleted-entry','https://example.com/one.png')).toBe(false);
 }finally{await library.close();db.close()}
});

it('waits for shared reader cleanup on shutdown after all waiters are cancelled',async()=>{
 const f=fixture();try{
  const entry=contentNormalizer.normalize({url:'https://example.com/drain',title:'Drain read'},f.source);f.db.saveEntries([entry]);
  let finish!:(value:ReaderArticleForTest)=>void;type ReaderArticleForTest=Awaited<ReturnType<ArticleReader['read']>>;
  let transportSignal:AbortSignal|undefined;
  vi.spyOn(f.reader,'read').mockImplementation((_e,_s,options)=>{transportSignal=options?.signal;return new Promise(resolve=>{finish=resolve})});
  const result=f.library.read(entry,f.source);const rejected=expect(result).rejects.toThrow();
  await vi.waitFor(()=>expect(transportSignal).toBeDefined());
  let closed=false;const closing=f.library.close().then(()=>{closed=true});await rejected;
  expect(transportSignal?.aborted).toBe(true);expect(closed).toBe(false);
  finish(withArticleDocument({entryId:entry.id,title:entry.title,url:entry.url,renderProfile:'standard',contentHtml:body}));
  await closing;expect(closed).toBe(true);expect(f.db.articles.read(entry.id,"",true)).toBeUndefined();
 }finally{await f.close()}
});

it('repairs out-of-Feed legacy tasks even on 304, saves their images, and never refetches acquired originals',async()=>{
 const f=fixture();try{
  const entry=contentNormalizer.normalize({url:'https://example.com/legacy',title:'Legacy original outside Feed'},f.source);f.db.saveEntries([entry]);
  const getText=f.http.getText.getMockImplementation()!;
  f.http.getText.mockImplementation(async url=>url===entry.url?{url,status:200,contentType:'text/html',etag:'article',text:`<article><h1>Legacy original</h1>${body}</article>`}:getText(url));
  f.state.status=304;f.library.start();await f.library['worker'];expect(f.db.articles.nextAcquisition()).toBeUndefined();
  await f.sync.syncSource(f.source.id);await f.library['worker'];
  expect(f.db.articles.hasOriginal(entry.id)).toBe(true);
  expect(f.db.articles.image(entry.id,'https://example.com/one.png')).toBe(IMAGE);expect(f.db.articles.image(entry.id,'https://example.com/two.png')).toBe(IMAGE);
  const calls=f.http.getText.mock.calls.length;await f.sync.syncSource(f.source.id);await f.library['worker'];
  expect(f.http.getText).toHaveBeenCalledTimes(calls+1);expect(f.http.getImageDataUrl).toHaveBeenCalledTimes(2);
 }finally{await f.close()}
});

it('bounds local task repair per source, includes shared origins, and does not enqueue dismissed or acquired entries',async()=>{
 const f=fixture();try{
  const entries=Array.from({length:25},(_,i)=>contentNormalizer.normalize({url:`https://example.com/old-${i}`,title:'Legacy item'},f.source));f.db.saveEntries(entries);
  f.db.articles.save(entries[0].id,withArticleDocument({entryId:entries[0].id,title:'Original',url:entries[0].url,renderProfile:'standard',contentHtml:body}));
  const raw=(f.db as any).db;
  raw.prepare('INSERT INTO dismissed_contents(canonical_identity,dismissed_at) VALUES(?,?)').run(entries[1].canonicalUrl,Date.now());
  f.db.articles.reconcileSource(f.source.id);expect(raw.prepare('SELECT COUNT(*) AS n FROM article_acquisitions').get().n).toBe(20);
  expect(raw.prepare('SELECT 1 FROM article_acquisitions WHERE entry_id IN (?,?)').get(entries[0].id,entries[1].id)).toBeUndefined();
  f.db.articles.reconcileSource(f.source.id);expect(raw.prepare('SELECT COUNT(*) AS n FROM article_acquisitions').get().n).toBe(23);
  const other=f.db.createSource({url:'https://other.example/feed',kind:'rss',title:'Shared',pollingEnabled:true});
  const shared=contentNormalizer.normalize({url:'https://example.com/shared',title:'Shared legacy'},f.source);f.db.saveEntries([shared]);f.db.saveEntries([contentNormalizer.normalize({url:shared.url,title:shared.title},other)]);
  f.db.articles.reconcileSource(other.id);expect(raw.prepare('SELECT 1 FROM article_acquisitions WHERE entry_id=?').get(shared.id)).toBeDefined();
 }finally{await f.close()}
});

it('returns a legacy Feed snapshot immediately while automatically acquiring its original',async()=>{
 const f=fixture();try{
  await f.sync.syncSource(f.source.id);const entry=f.db.listEntries(f.source.id)[0];
  (f.db as any).db.prepare('DELETE FROM article_acquisitions WHERE entry_id=?').run(entry.id);
  vi.spyOn(f.reader,'read').mockResolvedValue(withArticleDocument({entryId:entry.id,title:entry.title,url:entry.url,renderProfile:'standard',contentHtml:body}));
  f.library.start();await f.library['worker'];expect((await f.library.read(entry,f.source)).contentMode).toBe('feed_body');
  await f.library['worker'];expect(f.db.articles.hasOriginal(entry.id)).toBe(true);
 }finally{await f.close()}
});

it('automatically retries temporary original failures with persistent finite backoff and retains readable Feed content',async()=>{
 vi.useFakeTimers();const f=fixture();try{
  await f.sync.syncSource(f.source.id);const entry=f.db.listEntries(f.source.id)[0],saved=f.db.articles.read(entry.id,"",true)!;
  const read=vi.spyOn(f.reader,'read').mockImplementation(async(_e,_s,options)=>{options?.onDiagnostic?.({stage:'static',reason:'http',status:503});return saved;});
  f.library.start();await f.library['worker'];expect(read).toHaveBeenCalledTimes(1);
  expect(f.db.articles.nextAcquisitionRetry()).toBe(Date.now()+60_000);expect(f.db.articles.read(entry.id,"",true)).toBeDefined();
  await vi.advanceTimersByTimeAsync(59_999);expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);await f.library['worker'];expect(read).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(300_000);await f.library['worker'];expect(read).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(86400_000);expect(read).toHaveBeenCalledTimes(3);expect(f.db.articles.nextAcquisitionRetry()).toBeUndefined();
 }finally{await f.close();vi.useRealTimers()}
});

it('preserves a retry deadline across restart rather than resetting attempts or retrying immediately',async()=>{
 vi.useFakeTimers();const path=location(),f=fixture(path);let id='';try{
  await f.sync.syncSource(f.source.id);id=f.db.listEntries(f.source.id)[0].id;
  const row=f.db.articles.nextAcquisition()!;f.db.articles.beginAcquisition(row);f.db.articles.finishAcquisition(id,'network');
 }finally{await f.close()}
 const db=new ReadingDatabase(path),read=vi.fn(async()=>withArticleDocument({entryId:id,title:'Original',url:'https://example.com/post',renderProfile:'standard',contentHtml:body}));
 const library=new ArticleLibrary(db,{read} as unknown as ArticleReader,{getImageDataUrl:vi.fn(async()=>IMAGE)} as never);
 try{
  library.start();await library['worker'];expect(read).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);await library['worker'];expect(read).toHaveBeenCalledTimes(1);expect(db.articles.hasOriginal(id)).toBe(true);
  expect((db as any).db.prepare('SELECT state,attempts,failure FROM article_acquisitions WHERE entry_id=?').get(id)).toEqual({state:'done',attempts:2,failure:null});
 }finally{await library.close();db.close();vi.useRealTimers()}
});

it('does not retry explicit denial on sync/network events, but allows one retry after that source is reauthorized',async()=>{
 const f=fixture();try{
  await f.sync.syncSource(f.source.id);const entry=f.db.listEntries(f.source.id)[0],saved=f.db.articles.read(entry.id,"",true)!;
  const read=vi.spyOn(f.reader,'read').mockImplementation(async(_e,_s,options)=>{options?.onDiagnostic?.({stage:'static',reason:'http',status:403});return saved;});
  f.library.start();await f.library['worker'];f.library.onNetworkRestored();await f.sync.syncSource(f.source.id);await f.library['worker'];expect(read).toHaveBeenCalledTimes(1);
  await f.library.onSourceAuthenticated('unrelated-source');await f.library['worker'];expect(read).toHaveBeenCalledTimes(1);
  read.mockResolvedValue(withArticleDocument({entryId:entry.id,title:entry.title,url:entry.url,renderProfile:'standard',contentHtml:body}));
  await f.library.onSourceAuthenticated(f.source.id);await f.library['worker'];expect(read).toHaveBeenCalledTimes(2);expect(f.db.articles.hasOriginal(entry.id)).toBe(true);
 }finally{await f.close()}
});

it('settles a failed background job when foreground rereading saves a full original',async()=>{
 const f=fixture();try{
  await f.sync.syncSource(f.source.id);const entry=f.db.listEntries(f.source.id)[0],row=f.db.articles.nextAcquisition()!;
  f.db.articles.beginAcquisition(row);f.db.articles.finishAcquisition(entry.id,'network');
  const read=vi.spyOn(f.reader,'read').mockResolvedValue(withArticleDocument({entryId:entry.id,title:entry.title,url:entry.url,renderProfile:'standard',contentHtml:body}));
  await f.library.read(entry,f.source,{refresh:true});f.library.start();await f.library['worker'];expect(read).toHaveBeenCalledTimes(1);
  expect((f.db as any).db.prepare('SELECT state,failure,next_attempt_at FROM article_acquisitions WHERE entry_id=?').get(entry.id)).toEqual({state:'done',failure:null,next_attempt_at:null});
 }finally{await f.close()}
});

it('does not lose a wake arriving between the final drain and worker cleanup',async()=>{
 const f=fixture();try{
  const entry=contentNormalizer.normalize({url:'https://example.com/new',title:'New queued read'},f.source);f.db.saveEntries([entry]);
  vi.spyOn(f.reader,'read').mockResolvedValue(withArticleDocument({entryId:entry.id,title:entry.title,url:entry.url,renderProfile:'standard',contentHtml:body}));
  vi.spyOn(f.library as any,'drain').mockImplementationOnce(async()=>{queueMicrotask(()=>queueMicrotask(()=>{f.db.articles.enqueue(entry.id);f.library.wake()}));});
  f.library.start();await vi.waitFor(()=>expect(f.db.articles.hasOriginal(entry.id)).toBe(true));
 }finally{await f.close()}
});

it('rolls back repaired task coverage when the enclosing sync transaction cannot commit',async()=>{
 const f=fixture();try{
  const entry=contentNormalizer.normalize({url:'https://example.com/old',title:'Old entry'},f.source);f.db.saveEntries([entry]);f.state.status=304;
  vi.spyOn(f.db,'markSuccess').mockImplementationOnce(()=>{throw new Error('fixture commit failure')});
  await expect(f.sync.syncSource(f.source.id)).rejects.toThrow('fixture commit failure');
  expect(f.db.articles.nextAcquisition()).toBeUndefined();
 }finally{await f.close()}
});

it('does not let a late background failure reopen a job already completed by a foreground refresh',async()=>{
 const f=fixture();let fail!:(error:Error)=>void;try{
  await f.sync.syncSource(f.source.id);const entry=f.db.listEntries(f.source.id)[0];
  const original=withArticleDocument({entryId:entry.id,title:entry.title,url:entry.url,renderProfile:'standard',contentHtml:body});
  const read=vi.spyOn(f.reader,'read').mockImplementationOnce(()=>new Promise((_resolve,reject)=>{fail=reject})).mockResolvedValue(original);
  f.library.start();await vi.waitFor(()=>expect(read).toHaveBeenCalledTimes(1));await f.library.read(entry,f.source,{refresh:true});
  fail(new NetworkRequestError());await f.library['worker'];expect(f.db.articles.hasOriginal(entry.id)).toBe(true);expect(f.db.articles.nextAcquisitionRetry()).toBeUndefined();
  expect((f.db as any).db.prepare('SELECT state,failure FROM article_acquisitions WHERE entry_id=?').get(entry.id)).toEqual({state:'done',failure:null});
 }finally{fail?.(new Error('cleanup'));await f.close()}
});

it('does not introduce new background acquisition when reading a paused source snapshot',async()=>{
 const f=fixture();try{
  await f.sync.syncSource(f.source.id);const entry=f.db.listEntries(f.source.id)[0];(f.db as any).db.prepare('DELETE FROM article_acquisitions').run();
  const read=vi.spyOn(f.reader,'read');f.library.start();await f.library.read(entry,{...f.source,pollingEnabled:false,status:'paused'});await f.library['worker'];
  expect(read).not.toHaveBeenCalled();expect(f.db.articles.nextAcquisition()).toBeUndefined();
 }finally{await f.close()}
});

it('repairs a legacy done-with-Feed-only job once without resetting attempts or rearming later permanent failures',async()=>{
 const f=fixture();try{
  await f.sync.syncSource(f.source.id);const entry=f.db.listEntries(f.source.id)[0],saved=f.db.articles.read(entry.id,"",true)!,row=f.db.articles.nextAcquisition()!;
  f.db.articles.beginAcquisition(row);f.db.articles.finishAcquisition(entry.id);
  const read=vi.spyOn(f.reader,'read').mockImplementation(async(_e,_s,options)=>{options?.onDiagnostic?.({stage:'static',reason:'robots_disallowed'});return saved;});
  f.db.articles.reconcileSource(f.source.id);expect(f.db.articles.nextAcquisition()?.attempts).toBe(1);f.library.start();await f.library['worker'];
  f.db.articles.reconcileSource(f.source.id);f.library.wake();await f.library['worker'];expect(read).toHaveBeenCalledTimes(1);
  expect((f.db as any).db.prepare('SELECT state,attempts,failure FROM article_acquisitions WHERE entry_id=?').get(entry.id)).toEqual({state:'failed',attempts:2,failure:'robots_disallowed'});
  (f.db as any).db.prepare("UPDATE article_acquisitions SET state='done',attempts=3,failure=NULL WHERE entry_id=?").run(entry.id);f.db.articles.reconcileSource(f.source.id);expect(f.db.articles.nextAcquisition()).toBeUndefined();
 }finally{await f.close()}
});

it('restores expired language authority from the local original while offline and still rejects undeclared URLs',async()=>{
 const f=fixture();
 try{
  await f.sync.syncSource(f.source.id);const entry=f.db.listEntries(f.source.id)[0];
  const variants=[{language:'en' as const,label:'English',url:entry.url,inlineLanguage:'en'},{language:'zh' as const,label:'中文',url:entry.url,inlineLanguage:'zh'}];
  const original=withArticleDocument({entryId:entry.id,title:entry.title,url:entry.url,renderProfile:'standard',languageVariants:variants,activeLanguage:'en',contentHtml:'<p>Saved English</p>'});
  const translated=withArticleDocument({...original,document:undefined,activeLanguage:'zh',contentHtml:'<p>已保存的中文</p>'});
  f.db.articles.save(entry.id,original);f.db.articles.save(entry.id,translated,JSON.stringify([entry.url,'zh']));
  vi.useFakeTimers();f.reader.restoreSavedArticle(entry,original);vi.setSystemTime(Date.now()+16*60_000);
  f.state.online=false;f.http.getText.mockClear();f.http.getImageDataUrl.mockClear();
  const result=await f.library.readLanguageVariant(entry,f.source,entry.url,{inlineLanguage:'zh'});
  expect(articleDocumentHtml(result.document!)).toContain('已保存的中文');
  await expect(f.library.readLanguageVariant(entry,f.source,'https://example.com/not-declared')).rejects.toThrow('语言版本已过期或不可用');
  expect(f.http.getText).not.toHaveBeenCalled();expect(f.http.getImageDataUrl).not.toHaveBeenCalled();
 }finally{vi.useRealTimers();await f.close();}
});

// Historical language keys removed the fragment and one trailing slash.
// A new key may now name a different snapshot within the same entry.
it.each([
  ["/page//?id=A%20B&utm_source=feed#/1", "/page/?id=A+B", "/page//?id=A+B#/1"],
  ["/page?flag&utm_medium=feed", "/page?flag=", "/page?flag="],
  ["/a//", "/a/", "/a///"],
  ["/a///", "/a//", "/a//"],
  ["/app/#/1", "/app", "/app/#/2"],
  ["/app/#/2", "/app", "/app/#/1"]
] as const)("restores only the declared language body of %s from the old key %s after restart", async (path, oldPath, sibling) => {
  const file = location(), f = fixture(file);
  const host = "https://example.com", url = host + path;
  const cases = [undefined, "zh"].map(inlineLanguage => ({
    inlineLanguage,
    entry: contentNormalizer.normalize({ title: "Original", url: inlineLanguage ? url : host + "/original" }, f.source)
  }));
  try {
    for (const { entry, inlineLanguage } of cases) {
      f.db.saveEntries([entry]);
      const languageVariants = [
        { language: "en", label: "English", url: entry.url, inlineLanguage: inlineLanguage && "en" },
        { language: "zh", label: "中文", url, inlineLanguage }
      ];
      const snapshot = (url: string, language: string) => withArticleDocument({
        entryId: entry.id, title: entry.title, url, renderProfile: "standard",
        languageVariants, activeLanguage: language, contentHtml: `<p>${language} ${url}</p>`
      });
      const key = (legacy: string) => JSON.stringify([host + legacy, inlineLanguage ?? ""]);
      f.db.articles.save(entry.id, snapshot(entry.url, "en"));
      f.db.articles.save(entry.id, snapshot(url, "zh"), key(oldPath));
      if (path === "/a//") f.db.articles.save(entry.id, snapshot(host + sibling, "zh"), key("/a//"));
    }
  } finally { await f.close(); }
  const fresh = fixture(file);
  try {
    fresh.state.online = false;
    for (const { entry, inlineLanguage } of cases) {
      const current = fresh.db.getEntry(entry.id)!;
      const source = fresh.db.getSource(current.sourceId)!;
      const read = (target: string, language?: string) =>
        fresh.library.readLanguageVariant(current, source, target, { inlineLanguage: language });
      await expect(read(host + sibling, inlineLanguage)).rejects.toThrow("语言版本已过期或不可用");
      await expect(read(url, inlineLanguage ? undefined : "zh")).rejects.toThrow("语言版本已过期或不可用");
      const result = await read(url, inlineLanguage);
      expect(result).toMatchObject({ url, activeLanguage: "zh" });
      expect(articleDocumentHtml(result.document!)).toBe(`<p>zh ${url.replaceAll("&", "&amp;")}</p>`);
    }
    expect(fresh.http.getText).not.toHaveBeenCalled();
    expect(fresh.renderer.render).not.toHaveBeenCalled();
  } finally { await fresh.close(); }
});

it.each([
  ["/a//", "/a///", "/a//"],
  ["/app/#/1", "/app/#/2", "/app"],
  ["/app/#/2", "/app/#/1", "/app"]
] as const)("does not satisfy an offline request for %s with a saved body from %s", async (declared, sibling, oldPath) => {
  const f = fixture(), host = "https://example.com";
  try {
    const entry = contentNormalizer.normalize({ title: "Original", url: host + "/original" }, f.source);
    f.db.saveEntries([entry]);
    const page = { entryId: entry.id, title: entry.title, renderProfile: "standard" as const };
    f.db.articles.save(entry.id, withArticleDocument({
      ...page, url: entry.url, contentHtml: "<p>English</p>", activeLanguage: "en",
      languageVariants: [{ url: host + declared, language: "zh", label: "中文" }]
    }));
    f.db.articles.save(entry.id, withArticleDocument({
      ...page, url: host + sibling, contentHtml: "<p>另一篇文章</p>", activeLanguage: "zh"
    }), JSON.stringify([host + oldPath, ""]));
    f.state.online = false;
    await expect(f.library.readLanguageVariant(entry, f.source, host + declared)).rejects.toBeInstanceOf(NetworkRequestError);
    expect(f.http.getText.mock.calls.map(([url]) => url)).toEqual([host + declared]);
    // A later successful load must use its own version key. Keep the
    // neighboring snapshot intact, and make a repeat offline read local.
    f.http.getText.mockResolvedValueOnce({ url: host + declared, status: 200, etag: "translated",
      contentType: "text/html", text: `<html lang="zh"><article><p>${"已核对的中文正文。".repeat(50)}</p></article></html>` });
    const acquired = await f.library.readLanguageVariant(entry, f.source, host + declared);
    expect(articleDocumentHtml(acquired.document!)).toContain("已核对的中文正文");
    const cached = await f.library.readLanguageVariant(entry, f.source, host + declared);
    expect(cached.document).toEqual(acquired.document);
    expect(f.http.getText).toHaveBeenCalledTimes(2);
    expect(f.db.articles.read(entry.id, JSON.stringify([host + oldPath, ""]))?.url).toBe(host + sibling);
  } finally { await f.close(); }
});

it.each([
  ["?id=A%20B", "?id=A+B"], ["?flag", "?flag="], ["?a&&b", "?a=&b="], ["?", ""]
])("keeps the old V2 language owner of %s separate from the colliding key %s", async (raw, old) => {
  const file = location(), initial = fixture(file);
  const page = "https://example.com/page";
  const tracked = page + raw + "&utm_source=prior";
  const sibling = page + old;
  const oldKey = JSON.stringify([sibling, "", 2]);
  const ids: string[] = [];
  try {
    for (const requested of [page + raw, sibling]) {
      const entry = contentNormalizer.normalize({ title: "English", url: page + "/original/" + ids.length }, initial.source);
      initial.db.saveEntries([entry]);
      ids.push(entry.id);
      const meta = { entryId: entry.id, title: entry.title, renderProfile: "standard" as const };
      initial.db.articles.save(entry.id, withArticleDocument({
        ...meta, url: entry.url, contentHtml: "<p>English</p>", activeLanguage: "en",
        languageVariants: [{ url: requested, language: "zh", label: "中文" }]
      }));
      initial.db.articles.save(entry.id, withArticleDocument({
        ...meta, url: tracked, contentHtml: "<p>历史正文</p>", activeLanguage: "zh"
      }), oldKey);
    }
  } finally { await initial.close(); }
  for (const first of [true, false]) {
    const f = fixture(file);
    try {
      f.state.online = false;
      const read = (i: number, url: string) => {
        const entry = f.db.getEntry(ids[i])!;
        return f.library.readLanguageVariant(entry, f.db.getSource(entry.sourceId), url);
      };
      expect((await read(0, page + raw)).url).toBe(tracked);
      await expect(read(0, sibling)).rejects.toThrow("语言版本");
      expect(f.http.getText).not.toHaveBeenCalled();
      if (first) {
        await expect(read(1, sibling)).rejects.toBeInstanceOf(NetworkRequestError);
        f.http.getText.mockResolvedValueOnce({ url: sibling, status: 200, etag: "new",
          text: `<html lang="zh"><article><p>${"另一篇正文。".repeat(60)}</p></article></html>`, contentType: "text/html" });
      }
      const result = await read(1, sibling);
      expect(articleDocumentHtml(result.document!)).toContain("另一篇正文");
      expect(f.http.getText).toHaveBeenCalledTimes(first ? 2 : 0);
      for (const id of ids) expect(f.db.articles.read(id, oldKey)?.url).toBe(tracked);
    } finally { await f.close(); }
  }
});

async function rejectedExcerpt(f: ReturnType<typeof fixture>, slug = "post", failure = "http_403") {
  const entry = contentNormalizer.normalize({url:"https://example.com/" + slug, title:"Interrupted article"}, f.source);
  f.db.saveEntries([entry]);
  const saved = f.db.getEntry(entry.id)!;
  const excerpt = await f.reader.readFeedBody(saved,
    `<p>Opening paragraph of this article.</p><p><a href="${entry.url}">[...]</a></p>`, f.source.url);
  expect(excerpt?.contentMode).toBe("feed_excerpt");
  f.db.articles.save(entry.id, excerpt!);
  f.db.articles.enqueue(entry.id);
  f.db.articles.beginAcquisition(f.db.articles.nextAcquisition()!);
  f.db.articles.finishAcquisition(entry.id, failure);
  return saved;
}

it("offers a refresh only for retryable failures and an isolated page only for eligible fragments", async () => {
  const f = fixture();
  try {
    const excerpt = await rejectedExcerpt(f);
    expect(await f.library.originalAction(excerpt, true)).toBe("inline");
    expect(await f.library.originalAction(excerpt, false)).toBe("external");
    for (const failure of ["network", "robots_unavailable", "http_404", "robots_disallowed", "access_challenge"]) {
      f.db.articles.finishAcquisition(excerpt.id, failure);
      const expected = ["network", "robots_unavailable"].includes(failure) ? "refresh" : "external";
      expect(await f.library.originalAction(excerpt, true)).toBe(expected);
    }
    expect(f.db.articles.read(excerpt.id)?.contentMode).toBe("feed_excerpt");
    expect(f.http.getText).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it("serves a durable excerpt first and recovers once from a public HTML response without another Feed or render", async () => {
  const path = location(), f = fixture(path);
  let id = "";
  try {
    const entry = await rejectedExcerpt(f);
    id = entry.id;
    const raw = (f.db as any).db;
    expect(JSON.parse(raw.prepare("SELECT snapshot_json FROM article_documents").get().snapshot_json).contentMode).toBe("feed_body");
    expect((await f.library.read(entry, f.source)).contentMode).toBe("feed_excerpt");
    expect(f.http.getText).not.toHaveBeenCalled();
    f.http.getText.mockResolvedValue({url:entry.url,status:200,contentType:"text/html",text:"<article>"+body+"</article>"} as never);
    const signal = new AbortController().signal;
    const results = await Promise.all([f.library.recoverExcerpt(entry,signal),f.library.recoverExcerpt(entry,signal)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(f.http.getText).toHaveBeenCalledTimes(1);
    expect(f.http.getText).toHaveBeenCalledWith(entry.url,undefined,expect.objectContaining({preferHtml:true}));
    expect(raw.prepare("SELECT state,attempts,failure,next_attempt_at FROM article_acquisitions").get())
      .toEqual({state:"done",attempts:1,failure:null,next_attempt_at:null});
  } finally { await f.close(); }
  const offline = new ReadingDatabase(path);
  try {
    expect(offline.articles.hasOriginal(id)).toBe(true);
    expect(offline.articles.read(id,"",true)?.contentHtml).toContain("技术说明");
  } finally { offline.close(); }
});

it("routes a known 403 card directly to one user-selected navigation, respecting cooldowns and current eligibility", async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    const a = await rejectedExcerpt(f), b = await rejectedExcerpt(f, "other");
    const blocked = await rejectedExcerpt(f, "challenge", "access_challenge");
    const open = (entry: typeof a) => f.library.recoverExcerpt(entry, new AbortController().signal, "open-excerpt");
    expect(await open(blocked)).toBeUndefined();
    expect(await Promise.all([open(a),open(a)])).toEqual(["open","manual"]);
    expect(await open(b)).toBe("manual");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await open(a)).toBe("manual");
    expect(await open(b)).toBe("open");
    expect(f.db.articles.acquisitionState(a)).toBe("failed");
    expect(f.db.articles.read(a.id)?.contentMode).toBe("feed_excerpt");
    f.db.articles.save(a.id,withArticleDocument({entryId:a.id, url:a.url, title:a.title, renderProfile:"standard", contentHtml:body}));
    expect(await open(a)).toMatchObject({entryId:a.id,document:expect.anything()});
    expect(f.http.getText).not.toHaveBeenCalled();
    expect(f.renderer.render).not.toHaveBeenCalled();
  } finally { await f.close(); vi.useRealTimers(); }
});

it("throttles excerpt recovery per entry and origin, without rescheduling denied work or overwriting local content",async()=>{
  vi.useFakeTimers();
  const f = fixture();
  try {
    const a = await rejectedExcerpt(f), b = await rejectedExcerpt(f,"other");
    const blocked = await rejectedExcerpt(f,"blocked","access_challenge");
    const signal = new AbortController().signal;
    const original = f.db.articles.read(a.id);
    f.http.getText.mockRejectedValue(new HttpStatusError(403));
    await f.library.recoverExcerpt(blocked,signal);
    expect(f.http.getText).not.toHaveBeenCalled();
    await f.library.recoverExcerpt(a,signal);
    await f.library.recoverExcerpt(b,signal);
    expect(f.http.getText).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await f.library.recoverExcerpt(a,signal);
    await f.library.recoverExcerpt(b,signal);
    expect(f.http.getText).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30*60_000);
    f.http.getText.mockResolvedValue({url:a.url,status:200,contentType:"text/html",text:"<html><body></body></html>"} as never);
    await f.library.recoverExcerpt(a,signal);
    expect(f.http.getText).toHaveBeenCalledTimes(3);
    expect(f.db.articles.read(a.id)).toEqual(original);
    await vi.advanceTimersByTimeAsync(30*60_000);
    f.http.getText.mockRejectedValue(new RobotsDisallowedError());
    await f.library.recoverExcerpt(a,signal);
    expect(f.db.articles.excerptRecoveryVersion(a)).toBeUndefined();
    expect(f.db.articles.read(a.id)).toEqual(original);
    expect(f.db.articles.nextAcquisitionRetry()).toBeUndefined();
    expect(f.db.articles.nextAcquisition()).toBeUndefined();
  } finally { await f.close(); vi.useRealTimers(); }
});

it("cancels a late foreground recovery without consuming the background budget",async()=>{
  const f=fixture();
  try {
    const entry=await rejectedExcerpt(f), controller=new AbortController();
    const article=withArticleDocument({entryId:entry.id,url:entry.url,title:entry.title,renderProfile:"standard",contentHtml:body});
    let finish!:()=>void;
    vi.spyOn(f.reader,"readOriginalOnce").mockImplementation(()=>new Promise(resolve=>{finish=()=>resolve(article);}));
    const pending=f.library.recoverExcerpt(entry,controller.signal);
    await vi.waitFor(()=>expect(finish).toBeDefined());
    controller.abort();finish();
    await expect(pending).rejects.toThrow();
    expect(f.db.articles.read(entry.id)?.contentMode).toBe("feed_excerpt");
    expect((f.db as any).db.prepare("SELECT attempts,failure FROM article_acquisitions").get()).toEqual({attempts:1,failure:"http_403"});
  } finally {await f.close();}
});

it("imports only a complete matching public page and preserves the committed document on restart", async () => {
  const file = location(), f = fixture(file, true);
  let id = "";
  try {
    const entry = await rejectedExcerpt(f);
    id = entry.id;
    const version = (await f.library.inlineOriginalVersion(entry))!;
    const signal = new AbortController().signal;
    const html = "<article>" + body + "<script>badScript()</script></article>";
    for (const page of [
      { url: entry.url + "/other", html },
      { url: entry.url, html: "<p>Denied</p>" },
      { url: entry.url, html: "<article>" + body + '<p><a href="' + entry.url + '">[...]</a></p></article>' }
    ]) {
      await expect(f.library.saveInlineOriginal(entry, version, page, signal)).rejects.toThrow();
      expect(f.db.articles.read(id)?.contentMode).toBe("feed_excerpt");
    }
    const saved = await f.library.saveInlineOriginal(entry, version, { url: entry.url, html }, signal);
    expect(saved.document).toBeDefined();
    expect(await f.library.inlineOriginalVersion(entry)).toBeUndefined();
    expect(f.http.getText).not.toHaveBeenCalled();
    expect((f.db as any).db.prepare("SELECT state,failure FROM article_acquisitions").get()).toEqual({state:"done",failure:null});
    expect(f.db.articles.ownsImage(id, "https://example.com/two.png")).toBe(true);
  } finally { await f.close(); }
  const db = new ReadingDatabase(file);
  try {
    const content = db.articles.read(id, "", true)!.contentHtml;
    expect(content).toContain("技术说明");
    expect(content).toContain("<table");
    expect(content).not.toContain("badScript");
  } finally { db.close(); }
});

it("supports a 403 card without a document only for explicit saving and rejects stale versions", async () => {
  const f = fixture();
  try {
    const entry = await rejectedExcerpt(f);
    const raw = (f.db as any).db;
    raw.prepare("DELETE FROM article_documents WHERE entry_id=?").run(entry.id);
    expect(f.db.articles.excerptRecoveryVersion(entry)).toBeUndefined();
    const version = await f.library.inlineOriginalVersion(entry);
    expect(version).toBeTruthy();
    const card = { ...entry, summary: "Opening paragraph provided in the local RSS card." };
    expect((await f.library.read(card, f.source)).contentMode).toBe("feed_summary");
    expect(f.http.getText).not.toHaveBeenCalled();
    const page = { url: entry.url, html: "<article>" + body + "</article>" };
    const signal = new AbortController().signal;
    const save = () => f.library.saveInlineOriginal(entry, version!, page, signal);
    const other = await rejectedExcerpt(f, "challenge", "access_challenge");
    expect(await f.library.inlineOriginalVersion(other)).toBeUndefined();
    const blocked = await rejectedExcerpt(f, "login", "http_401");
    expect(await f.library.inlineOriginalVersion(blocked)).toBeUndefined();
    raw.prepare("UPDATE sources SET updated_at=updated_at+1 WHERE id=?").run(entry.sourceId);
    await expect(save()).rejects.toThrow("本地文章已变化");
    expect(f.db.articles.read(entry.id)).toBeUndefined();
    f.db.deleteSource(entry.sourceId);
    await expect(save()).rejects.toThrow("本地文章已变化");
    expect(f.db.articles.read(entry.id)).toBeUndefined();
    expect(f.db.getEntry(entry.id)).toBeUndefined();
  } finally { await f.close(); }
});

it.each(["shell", "continued", "summary"])("automatically hydrates a public %s after a past denial and commits before returning", async kind => {
  const f = fixture();
  try {
    const entry = await rejectedExcerpt(f);
    if (kind === "summary") {
      (f.db as any).db.prepare("DELETE FROM article_documents WHERE entry_id=?").run(entry.id);
      entry.summary = "An opening paragraph from the public RSS item.";
    }
    const opening = kind === "continued"
      ? '<article><p>' + "Long incomplete introduction. ".repeat(30) + '</p><a href="' + entry.url + '">[...]</a></article>'
      : '<html><body><div id="root"></div></body></html>';
    f.http.getText.mockResolvedValue({url:entry.url,status:200,contentType:"text/html",text:opening} as never);
    f.renderer.render.mockResolvedValue({url:entry.url,html:"<article>" + body + "</article>"} as never);
    const local = await f.library.read(entry, f.source);
    expect(local.contentMode).toBe(kind === "summary" ? "feed_summary" : "feed_excerpt");
    expect(f.http.getText).not.toHaveBeenCalled();
    const result = await f.library.recoverExcerpt(entry, new AbortController().signal);
    expect(result).toMatchObject({entryId:entry.id,document:expect.anything()});
    expect(f.http.getText).toHaveBeenCalledTimes(1);
    expect(f.renderer.render).toHaveBeenCalledOnce();
    expect(f.renderer.render).toHaveBeenCalledWith(entry.url,expect.objectContaining({requireArticlePage:true}));
    expect(f.db.articles.acquisitionState(entry)).toBe("done");
    expect(f.db.articles.read(entry.id,"",true)?.contentHtml).toContain("技术说明");
    expect(f.db.articles.pendingMedia()).toHaveLength(2);
    expect((await f.library.read(entry,f.source)).document).toBeDefined();
    expect(f.http.getText).toHaveBeenCalledTimes(1);
  } finally { await f.close(); }
});

it.each(["denied", "login", "redirect", "partial", "network"])("does not navigate after a %s response in foreground recovery", async kind => {
  const f = fixture();
  try {
    const entry = await rejectedExcerpt(f);
    if (kind === "denied") f.http.getText.mockRejectedValue(new HttpStatusError(403));
    else if (kind === "network") f.http.getText.mockRejectedValue(new NetworkRequestError());
    else f.http.getText.mockResolvedValue({
      url:kind === "redirect" ? entry.url + "/other" : entry.url, status:kind === "partial" ? 206 : 200,
      contentType:"text/html", text:'<input type="password"><article>' + body + '</article>'
    } as never);
    for (let visit=0;visit<2;visit++) {
      const result = await f.library.recoverExcerpt(entry,new AbortController().signal);
      expect(result).toBe(kind === "denied" ? "manual" : undefined);
    }
    expect(f.renderer.render).not.toHaveBeenCalled();
    expect(f.http.getText).toHaveBeenCalledTimes(1);
    expect(f.db.articles.read(entry.id)?.contentMode).toBe("feed_excerpt");
  } finally { await f.close(); }
});

it("observes a running background acquisition without a second fetch, even if one observer cancels", async () => {
  const f = fixture();
  try {
    const entry = await rejectedExcerpt(f);
    (f.db as any).db.prepare("UPDATE article_acquisitions SET state='pending',failure=NULL WHERE entry_id=?").run(entry.id);
    let finish!: () => void;
    f.http.getText.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({url:entry.url,status:200,contentType:"text/html",text:"<article>"+body+"</article>"} as never);
    }));
    await f.library.start();
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect((await f.library.read(entry, f.source)).contentMode).toBe("feed_excerpt");
    const controller = new AbortController();
    const first = f.library.recoverExcerpt(entry,controller.signal);
    const next = f.library.recoverExcerpt(entry,new AbortController().signal);
    await vi.waitFor(() => expect(f.library["acquisitionWaiters"].size).toBe(2));
    controller.abort();
    await expect(first).rejects.toThrow();
    finish();
    expect(await next).toMatchObject({entryId:entry.id,document:expect.anything()});
    expect(f.library["acquisitionWaiters"].size).toBe(0);
    expect(f.db.articles.hasOriginal(entry.id)).toBe(true);
    expect(f.http.getText).toHaveBeenCalledOnce();
    expect(f.renderer.render).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

// 4dba6e8. The version that committed owns both the document and the image.
// Neither a late result nor its failure classification may reopen acquisition.
it.each(["original", "feed", 403, 503] as const)("keeps the foreground original, media and completed job after a late %s", async late => {
  const f = fixture();
  const pending = Promise.withResolvers<void>();
  try {
    await f.sync.syncSource(f.source.id);
    const entry = f.db.listEntries(f.source.id)[0];
    const page = (value: string) => withArticleDocument({
      entryId: entry.id, url: entry.url, title: value, renderProfile: "standard",
      contentHtml: `<p>${value}</p><img src="https://example.com/${value}.png">`
    });
    const read = vi.spyOn(f.reader, "read").mockImplementationOnce(async () => {
      await pending.promise;
      if (typeof late === "number") throw new HttpStatusError(late);
      return late === "feed" ? { ...page("old"), contentMode: "feed_body" as const } : page("old");
    }).mockResolvedValueOnce(page("new"));
    const save = vi.spyOn(f.db.articles, "save");
    await f.library.start();
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    await f.library.read(entry, f.source, { refresh: true });
    const version = f.db.articles.read(entry.id)?.savedAt;
    pending.resolve();
    await f.library["worker"];
    expect(save).toHaveBeenCalledOnce();
    expect(f.db.articles.read(entry.id)).toMatchObject({ title: "new", savedAt: version });
    expect(f.db.articles.read(entry.id, "", true)?.contentHtml).toContain("<p>new</p>");
    expect(f.db.articles.ownsImage(entry.id, "https://example.com/old.png")).toBe(false);
    expect(f.db.articles.image(entry.id, "https://example.com/new.png")).toBe(IMAGE);
    expect(f.db.articles.acquisitionState(entry)).toBe("done");
  } finally { pending.resolve(); await f.close(); }
});

it.each([true, false])("shares a single commit between foreground and background reads (foreground first %s)", async first => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  try {
    const entry = contentNormalizer.normalize({ url: "https://example.com/share", title: "Shared" }, f.source);
    f.db.saveEntries([entry]);
    f.db.articles.enqueue(entry.id);
    const save = vi.spyOn(f.db.articles, "save");
    const reader = vi.spyOn(f.reader, "read").mockImplementation(async () => {
      await gate.promise;
      return withArticleDocument({ entryId: entry.id, title: entry.title, url: entry.url,
        renderProfile: "standard", contentHtml: "<p>shared original</p>" });
    });
    const foreground = first ? f.library.read(entry, f.source) : undefined;
    if (first) await vi.waitFor(() => expect(reader).toHaveBeenCalledOnce());
    await f.library.start();
    await vi.waitFor(() => expect(f.db.articles.acquisitionState(entry)).toBe("running"));
    const result = foreground ?? f.library.read(entry, f.source);
    await new Promise(resolve => setImmediate(resolve));
    gate.resolve();
    await result;
    await f.library["worker"];
    expect(reader).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
    expect(f.db.articles.acquisitionState(entry)).toBe("done");
  } finally { gate.resolve(); await f.close(); }
});

it.each([true, false])("uses local Feed documents or one bounded batch response on denial (local %s)", async local => {
  const f = fixture();
  const items = Array.from({ length: 4 }, (_, i) => ({ title: "Item " + i, url: "https://example.com/post" + i }));
  const feed = '<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Feed</title>'
    + items.map(({title,url}) => `<item><title>${title}</title><link>${url}</link><content:encoded><![CDATA[<p>${title} opening paragraph.</p><p><a href="${url}">[...]</a></p>]]></content:encoded></item>`).join("")
    + "</channel></rss>";
  try {
    f.http.getText.mockImplementation(async url => {
      if (url !== f.source.url) throw new HttpStatusError(403);
      return { status: 200, url, text: feed, contentType: "application/rss+xml", etag: '"fresh"' };
    });
    const convert = vi.spyOn(f.reader, "readFeedBody");
    if (local) await f.sync.syncSource(f.source.id);
    else {
      const entries = items.map(item => contentNormalizer.normalize(item, f.source));
      f.db.saveEntries(entries);
      for (const e of entries) f.db.articles.enqueue(e.id);
    }
    const save = vi.spyOn(f.db.articles, "save");
    await f.library.start();
    await f.library["worker"];
    expect(f.http.getText.mock.calls.filter(([url]) => url === f.source.url)).toHaveLength(1);
    expect(f.http.getText).toHaveBeenCalledTimes(5);
    expect(convert).toHaveBeenCalledTimes(4);
    expect(save).toHaveBeenCalledTimes(local ? 0 : 4);
    const entries = f.db.listEntries(f.source.id);
    expect(entries).toHaveLength(4);
    for (const e of entries) {
      const saved = f.db.articles.read(e.id, "", true);
      expect(saved?.contentMode).toBe("feed_excerpt");
      expect(saved?.contentHtml).toContain(e.title + " opening");
      expect(f.db.articles.excerptRecoveryVersion(e)).toBeDefined();
    }
    expect(f.db.articles.nextAcquisitionRetry()).toBeUndefined();
    expect(f.renderer.render).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it("starts a selected pending document ahead of unrelated work and never waits for a blocked image", async () => {
  const f = fixture();
  const image = Promise.withResolvers<string>();
  const first = Promise.withResolvers<void>();
  try {
    const entries = ["first", "other", "selected"].map(title => contentNormalizer.normalize({
      title, url: "https://example.com/" + title
    }, f.source));
    f.db.saveEntries(entries);
    for (const e of entries) f.db.articles.enqueue(e.id);
    const [initial, other, selected] = entries;
    f.db.articles.registerImage(initial.id, "https://example.com/blocked.png", initial.url);
    f.http.getImageDataUrl.mockImplementation(() => image.promise);
    const calls: string[] = [];
    vi.spyOn(f.reader, "read").mockImplementation(async (entry, _source, options) => {
      calls.push(entry.title + "/" + options?.priority);
      if (entry.id === initial.id) await first.promise;
      return withArticleDocument({ entryId: entry.id, title: entry.title, url: entry.url,
        renderProfile: "standard", contentHtml: "<p>Full article</p>" });
    });
    await f.library.start();
    await vi.waitFor(() => {
      expect(f.http.getImageDataUrl).toHaveBeenCalledOnce();
      expect(calls).toHaveLength(1);
    });
    const observed = f.library.recoverExcerpt(selected, new AbortController().signal);
    await vi.waitFor(() => expect(f.library["acquisitionWaiters"].size).toBe(1));
    first.resolve();
    await expect(observed).resolves.toMatchObject({ entryId: selected.id });
    await vi.waitFor(() => expect(f.db.articles.hasOriginal(other.id)).toBe(true));
    expect(calls).toEqual(["first/background", "selected/foreground", "other/background"]);
    image.resolve(IMAGE);
    await f.library["worker"];
    expect(f.db.articles.image(initial.id, "https://example.com/blocked.png")).toBeUndefined();
  } finally { first.resolve(); image.resolve(IMAGE); await f.close(); }
});

it("distinguishes two original commits in the same millisecond without overwriting a newer refresh", async () => {
  const f = fixture();
  try {
    const entry = contentNormalizer.normalize({ title: "Initial", url: "https://example.com/version" }, f.source);
    f.db.saveEntries([entry]);
    const page = (title: string) => withArticleDocument({ title, url: entry.url, entryId: entry.id,
      renderProfile: "standard", contentHtml: `<p>${title}</p>` });
    vi.useFakeTimers();
    f.db.articles.save(entry.id, page("base"));
    const base = f.db.articles.documentVersion(entry)!;
    expect(f.db.articles.commitRead(entry, "", base, page("new"), true)).toBe("saved");
    expect(f.db.articles.commitRead(entry, "", base, page("old"), true)).toBe("current");
    expect(f.db.articles.read(entry.id)?.title).toBe("new");
  } finally { vi.useRealTimers(); await f.close(); }
});

it("releases a superseded source claim without charging the replacement's retry budget", async () => {
  const f = fixture();
  try {
    const entry = contentNormalizer.normalize({ title: "Source change", url: "https://example.com/source-change" }, f.source);
    f.db.saveEntries([entry]);
    f.db.articles.enqueue(entry.id);
    const base = f.db.articles.documentVersion(entry)!;
    const initial = f.db.articles.nextAcquisition()!;
    expect(f.db.articles.beginAcquisition(initial)).toBe(true);
    f.db.updateSourceSettings(f.source.id, { title: "Changed", kind: "generic", pollingEnabled: true });
    const stale = withArticleDocument({ title: "Stale", url: entry.url, entryId: entry.id,
      renderProfile: "standard", contentHtml: "<p>Stale page</p>" });
    expect(f.db.articles.commitRead(entry, "", base, stale, false, 1)).toBe("stale");
    f.db.articles.finishAttempt(entry, 1, base, "http_403");
    expect(f.db.articles.nextAcquisition()).toMatchObject({ entry_id: entry.id, state: "pending", attempts: 0 });
    expect(f.db.articles.read(entry.id)).toBeUndefined();
  } finally { await f.close(); }
});

it.each(["pause", "dismiss"])("does not run or charge an ineligible queued request after %s and resumes on restoration", async action => {
  const f = fixture();
  const release = Promise.withResolvers<void>();
  try {
    const entry = contentNormalizer.normalize({ title: "Archived post", url: "https://example.com/resume" }, f.source);
    f.db.saveEntries([entry]);
    const store = f.db.articles;
    store.enqueue(entry.id);
    const initial = store.nextAcquisition()!;
    const read = vi.spyOn(f.reader, "read").mockImplementation(async () => {
      await release.promise;
      return withArticleDocument({ title: "Result", url: entry.url, entryId: entry.id,
        renderProfile: "standard", contentHtml: "<p>Article</p>" });
    });
    await f.library.start();
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    if (action === "pause") f.db.pauseSource(f.source.id, "paused");
    else f.db.dismissEntry(entry.id);
    release.resolve();
    await f.library["worker"];
    expect(read).toHaveBeenCalledOnce();
    expect(store.nextAcquisition(entry.id)).toBeUndefined();
    expect(store.beginAcquisition(initial)).toBe(false);
    expect(store.read(entry.id)).toBeUndefined();
    const sql = (f.db as any).db;
    expect(sql.prepare("SELECT state,attempts FROM article_acquisitions").get()).toEqual({ state: "pending", attempts: 0 });
    sql.prepare("UPDATE article_acquisitions SET state='failed',next_attempt_at=1").run();
    expect(store.nextAcquisitionRetry()).toBeUndefined();
    if (action === "pause") f.db.updateSourceSettings(f.source.id, { title: "Active", kind: "rss", pollingEnabled: true });
    else f.db.restoreEntry(entry.id);
    expect(store.nextAcquisitionRetry()).toBe(1);
    f.library.wake();
    await f.library["worker"];
    expect(read).toHaveBeenCalledTimes(2);
    expect(store.hasOriginal(entry.id)).toBe(true);
    expect(store.acquisitionState(entry)).toBe("done");
  } finally { release.resolve(); await f.close(); }
});

it("shows a concurrently committed full original instead of a late foreground summary", async () => {
  const f = fixture();
  const release = Promise.withResolvers<void>();
  try {
    const entry = contentNormalizer.normalize({ title: "Race", url: "https://example.com/summary" }, f.source);
    f.db.saveEntries([entry]);
    const page = { entryId: entry.id, title: "Article", url: entry.url, renderProfile: "standard" as const };
    const reader = vi.spyOn(f.reader, "read").mockImplementationOnce(async () => {
      await release.promise;
      return { ...page, title: "Late", contentMode: "feed_summary", contentHtml: "<p>Summary only</p>" };
    }).mockResolvedValueOnce(withArticleDocument({ ...page, contentHtml: "<p>New original</p>" }));
    const first = f.library.read(entry, f.source);
    await vi.waitFor(() => expect(reader).toHaveBeenCalledOnce());
    await f.library.read(entry, f.source, { refresh: true });
    release.resolve();
    await expect(first).resolves.toMatchObject({ title: "Article" });
    expect(f.db.articles.hasOriginal(entry.id)).toBe(true);
  } finally { release.resolve(); await f.close(); }
});

it("keeps the original refusal when the storage worker cannot return the local fallback", async () => {
  const f = fixture();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await f.sync.syncSource(f.source.id);
    const entry = f.db.listEntries(f.source.id)[0];
    f.http.getText.mockRejectedValue(new HttpStatusError(403));
    vi.spyOn(f.db.articles, "read").mockImplementationOnce(() => { throw new Error("local read failure"); });
    await f.library.start();
    await f.library["worker"];
    expect(warn).toHaveBeenCalledWith("本地正文或图片保存未完成，已保留待处理记录。");
    expect((f.db as any).db.prepare("SELECT state,attempts,failure FROM article_acquisitions").get())
      .toEqual({ state: "failed", attempts: 1, failure: "http_403" });
    expect(f.db.articles.read(entry.id)?.contentMode).toBe("feed_body");
  } finally { warn.mockRestore(); await f.close(); }
});

it.each([false, true])("persists a foreground refusal with the first fallback and performs no automatic retry on restart (pending %s)", async pending => {
  const file = location(), f = fixture(file);
  const entry = contentNormalizer.normalize({ title: "First read", url: "https://example.com/post" }, f.source);
  try {
    f.db.saveEntries([entry]);
    if (pending) f.db.articles.enqueue(entry.id);
    const get = f.http.getText.getMockImplementation()!;
    f.http.getText.mockImplementation(async url => {
      if (url === entry.url) throw new HttpStatusError(403);
      return get(url);
    });
    expect((await f.library.read(entry, f.source)).contentMode).toBe("feed_body");
    expect((f.db as any).db.prepare("SELECT state,failure,attempts FROM article_acquisitions").get())
      .toEqual({ state: "failed", failure: "http_403", attempts: 0 });
    await f.library.start();
    await f.library["worker"];
    expect(f.http.getText.mock.calls.map(([url]) => url)).toEqual([entry.url, f.source.url]);
  } finally { await f.close(); }
  const fresh = fixture(file);
  try {
    await fresh.library.start();
    expect((await fresh.library.read(entry, fresh.source)).contentMode).toBe("feed_body");
    await fresh.library.onNetworkRestored();
    await fresh.library["worker"];
    expect(fresh.http.getText).not.toHaveBeenCalled();
    expect(fresh.db.articles.nextAcquisitionRetry()).toBeUndefined();
  } finally { await fresh.close(); }
});
