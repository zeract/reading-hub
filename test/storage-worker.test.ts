import { afterAll, beforeAll, expect, it } from "vitest";
import { buildSync, type BuildOptions } from "esbuild";
import { chmodSync, copyFileSync, existsSync, renameSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import Sqlite from "better-sqlite3";
import { ReadingDatabase } from "../src/main/database";
import { StorageWorkerClient, prepareStartupLibrary } from "../src/main/storage-worker-client";
import { recordCleanShutdown, snapshotLibrary } from "../src/main/library-checkpoint";
import { withArticleDocument } from "../src/main/article-document";

const directory=mkdtempSync(path.join(tmpdir(),"storage-worker-test-")), workerFile=path.join(directory,"worker.cjs");
const startupWorkerFile = path.join(directory, "startup.cjs");
beforeAll(()=>{
 symlinkSync(path.resolve("node_modules"),path.join(directory,"node_modules"),"dir");
 const common = {entryPoints:[path.resolve("src/main/storage-worker.ts")],bundle:true,platform:"node",format:"cjs",external:["better-sqlite3"],logLevel:"silent"} satisfies BuildOptions;
 buildSync({...common, outfile:workerFile});
 // A validation-only worker must not need any document parser initialization.
 const parser = path.join(directory, "unexpected-parser.cjs");
 writeFileSync(parser, 'throw Error("Document parser loaded during startup")');
 buildSync({...common, outfile:startupWorkerFile, alias:{cheerio:parser}});
});
afterAll(()=>rmSync(directory,{recursive:true,force:true}));

it("restores missing task indexes even when migrations are already recorded, without changing task state",()=>{
 const file=path.join(directory,"indexes.sqlite");let db=new ReadingDatabase(file);
 const raw=(db as unknown as {db:Sqlite.Database}).db;
 raw.exec("DROP INDEX article_media_pending; DROP INDEX article_acquisitions_pending; DROP INDEX article_documents_quality");
 db.close();db=new ReadingDatabase(file);
 try{
  const native=(db as unknown as {db:Sqlite.Database}).db;
  for(const [query,index] of [
   ["SELECT entry_id,url,referrer,state,attempts FROM article_media WHERE state='pending' AND attempts<3 LIMIT 4","article_media_pending"],
   ["SELECT 1 FROM article_documents INDEXED BY article_documents_quality WHERE entry_id='x' AND variant='' AND quality>=2","article_documents_quality"]]){
   const plan=native.prepare("EXPLAIN QUERY PLAN "+query).all() as {detail:string}[];
   expect(plan.map(p=>p.detail).join(" ")).toContain(index);
  }
  expect(native.prepare("PRAGMA integrity_check").get()).toEqual({integrity_check:"ok"});
 }finally{db.close()}
});

it("drains ordered writes on close, preserves owned assets, and cannot resurrect deleted entries",async()=>{
 const file=path.join(directory,"library.sqlite"),db=new ReadingDatabase(file);
 const source=db.createSource({url:"https://example.com/feed",kind:"rss",title:"Feed",pollingEnabled:true});
 const entry={id:"entry",sourceId:source.id,url:"https://example.com/post",canonicalUrl:"https://example.com/post",title:"Body",contentHash:"hash",read:false,favorite:false,createdAt:1};db.saveEntries([entry]);
 const worker=new StorageWorkerClient(file,workerFile);
 const article=withArticleDocument({entryId:entry.id,url:entry.url,title:entry.title,renderProfile:"standard",contentHtml:'<p>Saved body</p><img src="https://example.com/a.png">'});
 try{
  await worker.call("enqueue",entry.id);await worker.call("save",entry.id,article);
  const image="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  const saved=worker.call("saveImage",entry.id,"https://example.com/a.png",image);
  const closed=worker.close();await saved;await closed;
  expect(db.articles.image(entry.id,"https://example.com/a.png")).toBe(image);
  expect(db.articles.nextAcquisition()).toBeUndefined();
  const restarted=new StorageWorkerClient(file,workerFile);
  try{
   expect((await restarted.call("read",entry.id))?.document).toEqual(article.document);
   await expect(restarted.call("saveImage",entry.id,entry.url,"invalid")).rejects.toMatchObject({name:"Error",message:"图片不是可保存的安全格式。"});
   db.deleteSource(source.id);
   expect(await restarted.call("save",entry.id,article)).toBe(false);
   expect(await restarted.call("read",entry.id)).toBeUndefined();
  }finally{await restarted.close()}
 }finally{await worker.close();db.close()}
 await expect(worker.call("pendingMedia")).rejects.toThrow("存储工作线程");
});

it("checks and upgrades libraries without loading document parsers or modifying corrupt files",async()=>{
 const canonical=path.join(directory,"canonical"),file=path.join(canonical,"reading-hub.sqlite");
 const worker=new StorageWorkerClient(undefined,startupWorkerFile);
 try{
  expect((await worker.prepare({canonicalDirectory:canonical,legacyDirectories:[]})).kind).toBe("fresh");
  expect((await worker.prepare({canonicalDirectory:canonical,legacyDirectories:[]})).kind).toBe("canonical");
  const db=new Sqlite(file);expect(db.prepare("PRAGMA integrity_check").get()).toEqual({integrity_check:"ok"});db.close();
  const corrupt=path.join(directory,"corrupt");require("node:fs").mkdirSync(corrupt);const bad=path.join(corrupt,"reading-hub.sqlite");writeFileSync(bad,"not a SQLite database");
  expect((await worker.prepare({canonicalDirectory:corrupt,legacyDirectories:[]})).kind).toBe("blocked");
  expect(readFileSync(bad,"utf8")).toBe("not a SQLite database");
 }finally{await worker.close()}
});

it("isolates an unexpected worker exit and releases every pending waiter",async()=>{
 const failFile=path.join(directory,"exit.cjs");writeFileSync(failFile,"process.exit(2)");
 const worker=new StorageWorkerClient(path.join(directory,"library.sqlite"),failFile);
 const results=await Promise.allSettled([worker.call("pendingMedia"),worker.call("nextAcquisition")]);
 expect(results.every(r=>r.status==='rejected')).toBe(true);
 await expect(worker.close()).rejects.toThrow("本地存储工作线程");
});

it("keeps the host event loop responsive while SQLite waits for a writer, and drains a full admission queue",async()=>{
 const file=path.join(directory,"contention.sqlite"),db=new ReadingDatabase(file);
 const source=db.createSource({url:"https://example.com/contention",kind:"rss",title:"Feed",pollingEnabled:true});
 const entry={id:"contended",sourceId:source.id,url:"https://example.com/contended",canonicalUrl:"https://example.com/contended",title:"Body",contentHash:"h",read:false,favorite:false,createdAt:1};db.saveEntries([entry]);
 const raw=(db as unknown as {db:Sqlite.Database}).db,worker=new StorageWorkerClient(file,workerFile);
 await worker.call("pendingMedia");raw.exec("BEGIN IMMEDIATE");let released=false;
 const release=setTimeout(()=>{raw.exec("COMMIT");released=true},50);
 try{
  await worker.call("save",entry.id,withArticleDocument({entryId:entry.id,url:entry.url,title:entry.title,renderProfile:"standard",contentHtml:"<p>Owned body</p>"}));
  expect(released).toBe(true);
  const admitted=Array.from({length:64},()=>worker.call("pendingMedia"));
  await expect(worker.call("pendingMedia")).rejects.toThrow("繁忙");
  await Promise.all([...admitted,worker.close()]);
  expect(db.articles.hasOriginal(entry.id)).toBe(true);
 }finally{clearTimeout(release);if(raw.inTransaction)raw.exec("ROLLBACK");await worker.close();db.close()}
});

it("blocks foreign-key violations before preparing a library for writes",async()=>{
 const canonical=path.join(directory,"foreign-key"),file=path.join(canonical,"reading-hub.sqlite");require("node:fs").mkdirSync(canonical);
 const db=new ReadingDatabase(file),source=db.createSource({url:"https://example.com/fk",kind:"rss",title:"Feed",pollingEnabled:true});
 db.saveEntries([{id:"fk-entry",sourceId:source.id,url:"https://example.com/fk/post",canonicalUrl:"https://example.com/fk/post",title:"Keep",contentHash:"h",read:false,favorite:false,createdAt:1}]);
 const raw=(db as unknown as {db:Sqlite.Database}).db;raw.pragma("foreign_keys=OFF");raw.exec("UPDATE entries SET source_id='missing' WHERE id='fk-entry'");db.close();
 const worker=new StorageWorkerClient(undefined,startupWorkerFile);
 try{const result=await worker.prepare({canonicalDirectory:canonical,legacyDirectories:[]});expect(result.kind).toBe("blocked");const check=new Sqlite(file,{readonly:true});try{expect(check.prepare("SELECT source_id FROM entries WHERE id='fk-entry'").get()).toEqual({source_id:"missing"})}finally{check.close()}}
 finally{await worker.close()}
});

it("serializes foreground mutations and atomic sync commits without blocking the host under a write lock",async()=>{
 const file=path.join(directory,"semantic-writes.sqlite"),db=new ReadingDatabase(file),worker=new StorageWorkerClient(file,workerFile);
 const source=db.createSource({url:"https://example.com/semantic",title:"Feed",kind:"rss",pollingEnabled:true});
 const entry={id:"semantic",sourceId:source.id,url:"https://example.com/semantic/post",canonicalUrl:"https://example.com/semantic/post",title:"Fixture",contentHash:"h",read:false,favorite:false,createdAt:1};db.saveEntries([entry]);
 db.setWriter(worker);await worker.call("pendingMedia");
 const raw=(db as unknown as {db:Sqlite.Database}).db;raw.exec("BEGIN IMMEDIATE");let released=false;
 const timer=setTimeout(()=>{raw.exec("COMMIT");released=true;},60);
 try{
  const previous=db.getLibraryRevision();
  const revisions=await Promise.all([db.write("markRead",entry.id,true),db.write("markFavorite",entry.id,true)]);
  expect(released).toBe(true);
  expect(revisions).toEqual([previous+1,previous+2]);
  expect(db.getEntry(entry.id)).toMatchObject({read:true,favorite:true});
  expect(db.getLibraryCounts()).toMatchObject({unread:0,favorite:1});
  expect(db.getLibraryRevision()).toBe(previous+2);
  raw.exec("CREATE TRIGGER fail_flag AFTER UPDATE OF is_favorite ON entries BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  await expect(db.write("markFavorite",entry.id,false)).rejects.toThrow("存储工作线程");
  expect(db.getEntry(entry.id)?.favorite).toBe(true);
  expect(db.getLibraryRevision()).toBe(previous+2);
  raw.exec("DROP TRIGGER fail_flag");
  const subscription=db.getSubscriptionForSource(source.id)!;
  await db.write("commitSync",{source,subscription,outcome:{entries:[],notModified:true,etag:"fixture"},accepted:[],identityNamespaces:[],maintain:false});
  expect(db.getSource(source.id)?.etag).toBe("fixture");
  await db.write("deleteSource",source.id);
  const deleted=db.getLibraryRevision();
  expect(await db.write("markRead",entry.id,false)).toBeUndefined();
  expect(db.getLibraryRevision()).toBe(deleted);
  await expect(db.write("commitSync",{source,subscription,outcome:{entries:[]},accepted:[entry],identityNamespaces:[],maintain:false})).rejects.toThrow("取消");
  expect(db.getEntry(entry.id)).toBeUndefined();
 }finally{clearTimeout(timer);if(raw.inTransaction)raw.exec("ROLLBACK");await worker.close();db.close();}
});

it("preserves fixed queue-full business errors while keeping storage errors private",async()=>{
 const file=path.join(directory,"domain-errors.sqlite"),db=new ReadingDatabase(file),worker=new StorageWorkerClient(file,workerFile);
 try{
  const source=db.createSource({url:"https://example.com/queue",title:"Queue",kind:"rss",pollingEnabled:true});
  db.saveEntries(Array.from({length:21},(_,i)=>({id:`q${i}`,sourceId:source.id,url:`https://example.com/queue/${i}`,canonicalUrl:`https://example.com/queue/${i}`,title:"Fixture",contentHash:"hash",createdAt:i,read:false,favorite:false})));
  for(let i=0;i<20;i++)await worker.rewrite("enqueue",`q${i}`,{provider:"deepseek",model:"fixture",effort:"default"});
  await expect(worker.rewrite("enqueue","q20",{provider:"deepseek",model:"fixture",effort:"default"})).rejects.toThrow("改写队列已满，请等待部分文章完成后再试。");
 }finally{await worker.close();db.close();}
});
it("coalesces a repeated confirmation while the semantic storage operation is pending",async()=>{
 const {SourceService}=await import("../src/main/source-service"),{SyncManager}=await import("../src/main/sync-manager"),{ConnectorRegistry}=await import("../src/main/connector-registry"),{contentNormalizer}=await import("../src/main/content-normalizer");
 const file=path.join(directory,"confirm.sqlite"),db=new ReadingDatabase(file),worker=new StorageWorkerClient(file,workerFile);db.setWriter(worker);
 const registry=new ConnectorRegistry();registry.register({manifest:{id:"manual",version:1,builtIn:true,displayName:"Manual"},sync:async()=>({entries:[]}),normalize:(entry,source)=>contentNormalizer.normalize(entry,source)});
 const sync=new SyncManager(db,registry),service=new SourceService(db,{probe:async()=>({url:"https://example.com/confirm",title:"Fixture",kind:"manual",confidence:1,requiresReview:false,preview:[{url:"https://example.com/article",title:"Article"}]})} as any,sync,{} as any);
 try{
  const {token}=await service.preview("https://example.com/confirm"),first=service.confirm(token),second=service.confirm(token);
  expect(first).toBe(second);expect((await first).id).toBe((await second).id);expect(db.listSources()).toHaveLength(1);expect(db.listEntries()).toHaveLength(1);
 }finally{await sync.close();await worker.close();db.close();}
});

it("keeps cards, supplied body, collection state and checkpoint in one worker transaction on failure",async()=>{
 const file=path.join(directory,"atomic-sync.sqlite"),db=new ReadingDatabase(file),worker=new StorageWorkerClient(file,workerFile);
 const source=db.createSource({url:"https://example.com/atomic",title:"Feed",kind:"rss",pollingEnabled:true}),subscription=db.getSubscriptionForSource(source.id)!;
 const entry={id:"atomic",sourceId:source.id,url:"https://example.com/atomic/post",canonicalUrl:"https://example.com/atomic/post",title:"Fixture",contentHash:"h",read:false,favorite:false,createdAt:1};
 const invalid={entryId:entry.id,url:entry.url,title:entry.title,renderProfile:"standard" as const,contentMode:"feed_body" as const,contentHtml:"",document:{version:999}} as any;
 try{
  await expect(worker.database("commitSync",{source,subscription,outcome:{entries:[{url:entry.url,title:entry.title}],etag:"must-not-commit",checkpoint:{cursor:"must-not-commit"}},accepted:[entry],identityNamespaces:[],bodies:[[entry.url,invalid]],maintain:false})).rejects.toThrow("正文结构无效");
  expect(db.getEntry(entry.id)).toBeUndefined();expect(db.getSource(source.id)?.etag).toBeUndefined();expect(db.getCheckpoint(subscription.id)).toBeUndefined();expect(db.getCollectionKind(source.id)).toBe("initial");
 }finally{await worker.close();db.close();}
});
// 514c86d, 10102cb. Legacy identity collisions must not split the Feed
// documents, cards, validators or checkpoint across transaction outcomes.
it.each([2, 3, 5])("keeps distinct Feed bodies through rollback and replay with %i trailing slashes", async count => {
  const { contentNormalizer } = await import("../src/main/content-normalizer");
  const file = path.join(directory, "url-collision-" + count + ".sqlite");
  const db = new ReadingDatabase(file);
  const source = db.createSource({ url: "https://example.org/feed", title: "Feed", kind: "rss", pollingEnabled: true });
  const subscription = db.getSubscriptionForSource(source.id)!;
  const candidate = (path: string) => contentNormalizer.normalize({ url: "https://example.org" + path, title: path }, source);
  const pathWithEmptySegments = "/a" + "/".repeat(count);
  const old = candidate(pathWithEmptySegments + "/"), fresh = candidate(pathWithEmptySegments), last = candidate("/other");
  const snapshot = (entry: typeof old) => withArticleDocument({
    entryId: entry.id, url: entry.url, title: entry.title, renderProfile: "standard",
    contentMode: "feed_body", contentHtml: "<p>Body for " + entry.title + "</p>"
  });
  // Install the earlier release's key before the worker sees either candidate.
  db.saveEntries([{ ...old, canonicalUrl: fresh.url, canonicalIdentity: fresh.url }]);
  db.articles.save(old.id, snapshot(old));
  const worker = new StorageWorkerClient(file, workerFile);
  const commit = (invalid: boolean) => worker.database("commitSync", {
    source, subscription, identityNamespaces: [], maintain: false, accepted: [fresh, last],
    outcome: { entries: [fresh, last], etag: "new", checkpoint: { cursor: "updated" } },
    bodies: [[fresh.url, snapshot(fresh)], [last.url, invalid ? { ...snapshot(last), document: undefined } : snapshot(last)]]
  });
  try {
    await expect(commit(true)).rejects.toThrow("正文结构无效");
    expect(db.getEntry(fresh.id)).toBeUndefined();
    expect(db.articles.read(fresh.id)).toBeUndefined();
    expect(db.getSource(source.id)?.etag).toBeUndefined();
    expect(db.getCheckpoint(subscription.id)).toBeUndefined();
    expect(db.articles.read(old.id)?.document).toEqual(snapshot(old).document);
    expect(await commit(false)).toMatchObject({ inserted: 2 });
    expect(db.getSource(source.id)?.etag).toBe("new");
    expect(db.getCheckpoint(subscription.id)?.cursor).toBe("updated");
    for (const entry of [old, fresh, last]) {
      expect(db.getEntry(entry.id)).toMatchObject({ url: entry.url, canonicalUrl: entry.url, title: entry.title });
      expect(db.articles.read(entry.id)).toMatchObject({ url: entry.url, document: snapshot(entry).document });
    }
  } finally { await worker.close(); db.close(); }
});

it("drains accepted rewrite progress/checkpoints on close and restores them without recreating cancelled jobs",async()=>{
 const file=path.join(directory,"checkpoints.sqlite"),db=new ReadingDatabase(file),worker=new StorageWorkerClient(file,workerFile),settings={provider:"deepseek" as const,model:"fixture",effort:"default"};
 const source=db.createSource({url:"https://example.com/checkpoint",title:"Feed",kind:"rss",pollingEnabled:true});
 const entry={id:"checkpoint",sourceId:source.id,url:"https://example.com/checkpoint/post",canonicalUrl:"https://example.com/checkpoint/post",title:"Fixture",contentHash:"h",read:false,favorite:false,createdAt:1};db.saveEntries([entry]);
 try{
  const job=await worker.rewrite("enqueue",entry.id,settings);
  const progress=worker.rewrite("progress",job,1,2,"write"),save=worker.rewrite("saveStructuredCheckpoint",job,"key",{version:1,patches:[{paragraph:"已完成中文"}]}),closed=worker.close();
  await Promise.all([progress,save,closed]);
  const restarted=new StorageWorkerClient(file,workerFile);
  try{expect(await restarted.rewrite("structuredCheckpoint",job,"key")).toEqual({version:1,patches:[{paragraph:"已完成中文"}]});await restarted.rewrite("cancel",entry.id);await restarted.rewrite("saveStructuredCheckpoint",job,"key",{version:1,patches:[{paragraph:"迟到结果"}]});expect(await restarted.rewrite("structuredCheckpoint",job,"key")).toEqual({version:1,patches:[{paragraph:"已完成中文"}]});}
  finally{await restarted.close();}
 }finally{await worker.close();db.close();}
});

it.each(["delete","pause","foreground","recover","visible-card"])("rechecks excerpt ownership at the worker commit point (%s)", async action => {
  const file=path.join(directory,`excerpt-${action}.sqlite`), db=new ReadingDatabase(file);
  const source=db.createSource({url:"https://example.com/feed",kind:"rss",title:"Feed",pollingEnabled:true});
  const url="https://example.com/post";
  db.saveEntries([{id:"excerpt",sourceId:source.id,url,canonicalUrl:url,title:"Body",contentHash:"hash",read:false,favorite:false,createdAt:1}]);
  const entry=db.getEntry("excerpt")!;
  const worker=new StorageWorkerClient(file,workerFile);
  const document=(contentHtml:string)=>withArticleDocument({entryId:entry.id,url,title:entry.title,renderProfile:"standard",contentHtml});
  try {
    const manual = action === "visible-card";
    const accepted = manual || action === "recover";
    if (!manual) await worker.call("save",entry.id,{...document(`<p>Opening</p><a href="${url}">Continue reading</a>`),contentMode:"feed_body"});
    await worker.call("enqueue",entry.id);
    expect(await worker.call("excerptRecoveryVersion",entry)).toBeUndefined();
    await worker.call("beginAcquisition",(await worker.call("nextAcquisition"))!);
    await worker.call("finishAcquisition",entry.id,"http_403");
    if (manual) expect(await worker.call("excerptRecoveryVersion",entry)).toBeUndefined();
    expect(await worker.call("acquisitionState",entry)).toBe("failed");
    expect(await worker.call("acquisitionState",{...entry,createdAt:entry.createdAt+1})).toBeUndefined();
    const version=await worker.call("excerptRecoveryVersion",entry,manual);
    expect(version).toBeTypeOf("string");
    if(action==="delete")db.deleteSource(source.id);
    if(action==="pause")db.setSubscribed(source.id,false);
    if(action==="foreground")await worker.call("save",entry.id,document("<p>Newer manual read</p>"));
    expect(await worker.call("saveRecoveredOriginal",entry,version!,document('<p>Recovered page</p><img src="https://example.com/cover.png">'),manual)).toBe(accepted);
    const saved=db.articles.read(entry.id,"",true);
    if(action==="delete")expect(saved).toBeUndefined();
    if(action==="pause")expect(saved?.contentMode).toBe("feed_excerpt");
    if(action==="foreground")expect(saved?.contentHtml).toContain("Newer manual read");
    if(accepted)expect(saved?.contentHtml).toContain("Recovered page");
    expect(db.articles.pendingMedia()).toHaveLength(accepted?1:0);
    const task=(db as any).db.prepare("SELECT state FROM article_acquisitions WHERE entry_id=?").get(entry.id);
    expect(task?.state).toBe(action==="delete"?undefined:action==="pause"?"failed":"done");
  } finally {await worker.close();db.close();}
});

it("guards versions, claim generations and media ownership inside the storage worker", async () => {
  const file = path.join(directory, "guarded-read.sqlite");
  const db = new ReadingDatabase(file);
  const source = db.createSource({ url: "https://example.org/feed", kind: "rss", title: "Source", pollingEnabled: true });
  const url = "https://example.org/post";
  const entry = { id: "guarded", sourceId: source.id, url, canonicalUrl: url, title: "Article", contentHash: "a",
    read: false, favorite: false, createdAt: 1 };
  db.saveEntries([entry]);
  const worker = new StorageWorkerClient(file, workerFile);
  const article = (title: string) => withArticleDocument({ entryId: entry.id, title, url, renderProfile: "standard",
    contentHtml: `<p>${title}</p><img src="https://example.org/${title}.png">` });
  try {
    const base = (await worker.call("documentVersion", entry))!;
    await worker.call("enqueue", entry.id);
    const pending = (await worker.call("nextAcquisition"))!;
    expect(await worker.call("beginAcquisition", pending)).toBe(true);
    await worker.call("finishAttempt", entry, 2, base, "timeout");
    expect(db.articles.acquisitionState(entry)).toBe("running");
    expect(await worker.call("commitRead", entry, "", base, article("old"), false, 2)).toBe("stale");
    expect(db.articles.read(entry.id)).toBeUndefined();
    expect(await worker.call("commitRead", entry, "", base, article("new"), true)).toBe("saved");
    expect(await worker.call("commitRead", entry, "", base, article("old"), false, 1)).toBe("current");
    await worker.call("finishAttempt", entry, 1, base, "network");
    expect(db.articles.read(entry.id)?.title).toBe("new");
    expect(db.articles.ownsImage(entry.id, "https://example.org/new.png")).toBe(true);
    expect(db.articles.ownsImage(entry.id, "https://example.org/old.png")).toBe(false);
    expect(db.articles.acquisitionState(entry)).toBe("done");
    const next = (await worker.call("documentVersion", entry))!;
    expect(await worker.call("commitRead", entry, "", next, article("latest"), true)).toBe("saved");
    expect(await worker.call("commitRead", entry, "", next, article("obsolete"), true)).toBe("current");
    expect(db.articles.read(entry.id)?.title).toBe("latest");
    db.deleteSource(source.id);
    expect(await worker.call("commitRead", entry, "", next, article("deleted"), true)).toBe("stale");
    expect(db.articles.read(entry.id)).toBeUndefined();
    expect(db.articles.acquisitionState(entry)).toBeUndefined();
    expect(db.articles.ownsImage(entry.id, "https://example.org/latest.png")).toBe(false);
  } finally { await worker.close(); db.close(); }
});

it("does not enable a different database after a successful scan or create a replacement on deletion", async () => {
  const root = path.join(directory, "handoff");
  const validator = new StorageWorkerClient(undefined, startupWorkerFile);
  const options = { canonicalDirectory: root, legacyDirectories: [] };
  try {
    const { databasePath } = await validator.prepare(options);
    const snapshot = await validator.preflight(options);
    expect(snapshot).toBeDefined();
    const reader = new StorageWorkerClient(databasePath, workerFile, snapshot);
    try {
      await reader.openPreview();
      await validator.verifyPreview();
      renameSync(databasePath, databasePath + ".kept");
      await expect(reader.enableWrites()).rejects.toThrow("本地存储");
      await expect(reader.database("beginLibrarySession")).rejects.toThrow("本地存储");
      expect(existsSync(databasePath)).toBe(false);
      expect(existsSync(databasePath + ".kept")).toBe(true);
    } finally { await reader.close(); }
  } finally { await validator.close(); }
});

async function startLibrary(root: string) {
  const location = await prepareStartupLibrary({ canonicalDirectory: root, legacyDirectories: [] },
    new StorageWorkerClient(undefined, startupWorkerFile));
  if (location.kind !== "preview") throw new Error("Expected an active database");
  const writer = new StorageWorkerClient(location.databasePath, workerFile, location.snapshot);
  try {
    await Promise.all([writer.openPreview(), location.verified]);
    await writer.enableWrites();
    return { writer, file: location.databasePath, location };
  } catch (error) { await writer.close(); throw error; }
}

it("reads the same Today groups before and after startup handoff without changing the stored library", async () => {
  const root = mkdtempSync(path.join(directory, "today-"));
  const file = path.join(root, "reading-hub.sqlite");
  const db = new ReadingDatabase(file);
  const query = { collectedToday: true, startAt: 1, endAt: 86400001, todayGroup: "preview" } as const;
  const before = (() => {
    try {
      const source = db.createSource({ url: "https://example.org/feed", kind: "rss", title: "Daily", pollingEnabled: true });
      db.saveEntries(Array.from({ length: 6 }, (_, i) => {
        const url = "https://example.org/" + i;
        return { id: "post-" + i, sourceId: source.id, url, canonicalUrl: url, title: "Post " + i,
          contentHash: "hash-" + i, read: i === 0, favorite: i === 1, createdAt: i + 1, publishedAt: i + 1 };
      }));
      return db.listEntries();
    } finally { db.close(); }
  })();
  const location = await prepareStartupLibrary({ canonicalDirectory: root, legacyDirectories: [] },
    new StorageWorkerClient(undefined, startupWorkerFile));
  if (location.kind !== "preview") throw new Error("Expected a library preview");
  const worker = new StorageWorkerClient(file, workerFile, location.snapshot);
  try {
    await worker.openPreview();
    const page = await worker.query("listEntryPage", query);
    expect(page.entries).toEqual(before.slice(0, 5));
    const group = page.todayGroups![0];
    expect(group.total).toBe(6);
    await location.verified;
    await worker.enableWrites();
    expect(await worker.query("listEntryPage", query)).toEqual(page);
    const rest = await worker.query("listEntryPage", { ...query, todayGroup: { sourceId: group.sourceId }, cursor: group.nextCursor });
    expect(rest.entries).toEqual(before.slice(5));
  } finally { await worker.close(); }
  const reopened = new ReadingDatabase(file, "readonly");
  try { expect(reopened.listEntries()).toEqual(before); } finally { reopened.close(); }
});

it("checkpoints a drained session, reuses one check across restarts, then verifies the upgraded database", async () => {
  const root = path.join(directory, "quick-start");
  const first = await startLibrary(root);
  const checked = Date.now() - 100;
  const file = first.file;
  try {
    expect(first.location.prepared?.kind).toBe("fresh");
    const admitted = first.writer.database("beginLibrarySession", 101);
    await first.writer.close();
    await admitted;
  } finally { await first.writer.close(); }
  expect(first.writer.closedSnapshot).toBeDefined();
  await recordCleanShutdown(first.writer.closedSnapshot!, checked);

  for (const time of [102, 103]) {
    const { writer, location } = await startLibrary(root);
    try {
      expect(location.snapshot.lastFullCheckAt).toBe(checked);
      expect(await location.verified).toBe(checked);
      expect(existsSync(file + ".clean")).toBe(false);
      await Promise.all([writer.checkIntegrity(), writer.database("beginLibrarySession", time)]);
    } finally { await writer.close(); }
    await recordCleanShutdown(writer.closedSnapshot!, location.snapshot.lastFullCheckAt!);
  }
  const old = new Sqlite(file);
  try {
    expect(old.prepare("SELECT last_visit_at FROM library_state").get()).toEqual({ last_visit_at: 103 });
    old.exec("DROP TABLE source_collection_state; ALTER TABLE entries DROP COLUMN recovery_collection; DELETE FROM schema_migrations WHERE version=23");
  } finally { old.close(); }
  const upgraded = await startLibrary(root);
  try {
    expect(upgraded.location.snapshot.lastFullCheckAt).toBeUndefined();
    expect(existsSync(file + ".clean")).toBe(false);
    const result = upgraded.location.prepared;
    if (result?.kind !== "canonical" || !result.migrationBackupPath) throw new Error("Missing backup");
    const backup = new Sqlite(result.migrationBackupPath, { readonly: true });
    try { expect(backup.prepare("SELECT MAX(version) FROM schema_migrations").pluck().get()).toBe(22); }
    finally { backup.close(); }
    const db = new Sqlite(file, { readonly: true });
    try {
      expect(db.prepare("SELECT MAX(version) FROM schema_migrations").pluck().get()).toBe(23);
      expect(db.prepare("SELECT last_visit_at FROM library_state").get()).toEqual({ last_visit_at: 103 });
    } finally { db.close(); }
  } finally { await upgraded.writer.close(); }
});

async function fastPreviewWithVisit(invalidForeignKey = false) {
  const root = mkdtempSync(path.join(directory, "handoff-"));
  const { writer, file } = await startLibrary(root);
  try { await writer.database("beginLibrarySession", 101); }
  finally { await writer.close(); }
  const checked = Date.now() - 1000;
  if (invalidForeignKey) {
    // Simulate stale trust in a damaged file. A fresh integrity scan must
    // catch this even though the test marker admits a fast preview.
    const external = new Sqlite(file);
    try { external.exec("PRAGMA foreign_keys=OFF; INSERT INTO article_acquisitions(entry_id) VALUES('orphan')"); }
    finally { external.close(); }
    await recordCleanShutdown(snapshotLibrary([file]), checked);
  } else {
    await recordCleanShutdown(writer.closedSnapshot!, checked);
  }
  const location = await prepareStartupLibrary({ canonicalDirectory: root, legacyDirectories: [] },
    new StorageWorkerClient(undefined, startupWorkerFile));
  if (location.kind !== "preview") throw new Error("Expected a fast preview");
  expect(location.snapshot.lastFullCheckAt).toBe(checked);
  expect(await location.verified).toBe(checked);
  return { file, reader: new StorageWorkerClient(file, workerFile, location.snapshot) };
}

function changeStatusTimeOnly(file: string) {
  const before = statSync(file, { bigint: true });
  const mode = Number(before.mode & 0o777n);
  chmodSync(file, mode & ~0o200);
  chmodSync(file, mode);
  const after = statSync(file, { bigint: true });
  expect(after.ctimeNs).not.toBe(before.ctimeNs);
  expect(after).toMatchObject({ dev: before.dev, ino: before.ino, mode: before.mode, size: before.size, mtimeNs: before.mtimeNs });
}

function expectStoredVisit(file: string, visit: number, foreignKeyIssues = 0) {
  const db = new Sqlite(file, { readonly: true, fileMustExist: true });
  try {
    expect(db.prepare("SELECT last_visit_at FROM library_state WHERE id=1").pluck().get()).toBe(visit);
    expect(db.pragma("foreign_key_check")).toHaveLength(foreignKeyIssues);
  } finally { db.close(); }
}

it.each(["unchanged", "before preview", "after preview"])("rechecks only a status-time change during a fast handoff (%s)", async phase => {
  const { file, reader } = await fastPreviewWithVisit();
  try {
    if (phase === "before preview") changeStatusTimeOnly(file);
    await reader.openPreview();
    if (phase === "after preview") changeStatusTimeOnly(file);
    expect(await reader.query("getLibraryCounts")).toMatchObject({ unread: 0 });
    const before = Date.now();
    const checked = await reader.enableWrites();
    if (phase === "unchanged") expect(checked).toBeUndefined();
    else {
      expect(checked).toBeGreaterThanOrEqual(before);
      expect(checked).toBeLessThanOrEqual(Date.now());
    }
    expect(await reader.database("beginLibrarySession", 102)).toBe(101);
  } finally { await reader.close(); }
  expectStoredVisit(file, 102);
});

it.each(["unchanged", "ctime", "another commit"])("checks an existing WAL at full startup handoff (%s)", async fault => {
  const root = mkdtempSync(path.join(directory, "full-handoff-"));
  const file = path.join(root, "reading-hub.sqlite");
  new ReadingDatabase(file).close();
  const external = new Sqlite(file);
  try {
    external.exec("UPDATE library_state SET last_visit_at=101 WHERE id=1");
    expect(statSync(file + "-wal").size).toBeGreaterThan(0);
    const location = await prepareStartupLibrary({ canonicalDirectory: root, legacyDirectories: [] },
      new StorageWorkerClient(undefined, startupWorkerFile));
    if (location.kind !== "preview") throw new Error("Expected a library preview");
    expect(location.snapshot.lastFullCheckAt).toBeUndefined();
    const checked = await location.verified;
    const reader = new StorageWorkerClient(file, workerFile, location.snapshot);
    try {
      await reader.openPreview();
      if (fault !== "unchanged") changeStatusTimeOnly(file);
      if (fault === "another commit") {
        external.exec("UPDATE library_state SET last_visit_at=99 WHERE id=1");
        await expect(reader.enableWrites()).rejects.toMatchObject({ kind: "changed" });
        await expect(reader.database("beginLibrarySession", 102)).rejects.toThrow("本地存储");
      } else {
        const rechecked = await reader.enableWrites();
        if (fault === "unchanged") expect(rechecked).toBeUndefined();
        else expect(rechecked).toBeGreaterThanOrEqual(checked);
        expect(await reader.database("beginLibrarySession", 102)).toBe(101);
      }
    } finally { await reader.close(); }
  } finally { external.close(); }
  expectStoredVisit(file, fault === "another commit" ? 99 : 102);
});

it("refuses writes when a fresh handoff scan uncovers a foreign key violation", async () => {
  const { file, reader } = await fastPreviewWithVisit(true);
  try {
    await reader.openPreview();
    changeStatusTimeOnly(file);
    await expect(reader.enableWrites()).rejects.toMatchObject({ kind: "foreignKey" });
    await expect(reader.database("beginLibrarySession", 102)).rejects.toThrow("本地存储");
  } finally { await reader.close(); }
  expect(reader.closedSnapshot).toBeUndefined();
  expectStoredVisit(file, 101, 1);
});

// c528061. A successful preview of one database may not authorize another.
it.each(["mtime", "replacement", "external WAL commit"])("does not admit %s as harmless status-time drift", async fault => {
  const { file, reader } = await fastPreviewWithVisit();
  let external: Sqlite.Database | undefined;
  try {
    await reader.openPreview();
    if (fault === "replacement") {
      renameSync(file, file + ".kept");
      copyFileSync(file + ".kept", file);
    } else if (fault === "mtime") {
      utimesSync(file, new Date(), new Date(Date.now() - 60_000));
    } else {
      external = new Sqlite(file);
      external.exec("UPDATE library_state SET last_visit_at=99 WHERE id=1");
      expect(statSync(file + "-wal").size).toBeGreaterThan(0);
      changeStatusTimeOnly(file);
    }
    await expect(reader.enableWrites()).rejects.toMatchObject({ kind: "changed" });
    await expect(reader.database("beginLibrarySession", 102)).rejects.toThrow("本地存储");
  } finally { external?.close(); await reader.close(); }
  expect(reader.closedSnapshot).toBeUndefined();
  expectStoredVisit(file, fault === "external WAL commit" ? 99 : 101);
  if (fault === "replacement") expectStoredVisit(file + ".kept", 101);
});

it("freezes the storage worker after a maintenance failure and refuses the same database on restart", async () => {
  const root = path.join(directory, "corrupt-during-session");
  const { writer, file } = await startLibrary(root);
  try {
    await writer.database("beginLibrarySession", 101);
    const external = new Sqlite(file);
    try { external.exec("PRAGMA foreign_keys=OFF; INSERT INTO article_acquisitions(entry_id) VALUES('orphan')"); }
    finally { external.close(); }
    await expect(writer.checkIntegrity()).rejects.toThrow("本地存储");
    await expect(writer.database("beginLibrarySession", 102)).rejects.toThrow("本地存储");
  } finally { await writer.close(); }
  expect(writer.closedSnapshot).toBeUndefined();
  await expect(startLibrary(root)).rejects.toThrow("本地存储");
  const db = new Sqlite(file, { readonly: true });
  try {
    expect(db.prepare("SELECT last_visit_at FROM library_state").get()).toEqual({ last_visit_at: 101 });
    expect(db.pragma("foreign_key_check")).toHaveLength(1);
  } finally { db.close(); }
});

it.each(["external write", "pinned WAL"])("does not authorize a fast restart with %s", async fault => {
  const root = path.join(directory, fault);
  const { writer, file } = await startLibrary(root);
  const other = new Sqlite(file);
  try {
    if (fault === "external write") other.exec("UPDATE library_state SET last_visit_at=70");
    else other.exec("BEGIN; SELECT last_visit_at FROM library_state");
    await writer.database("beginLibrarySession", 71);
    await writer.close();
    expect(writer.closedSnapshot).toBeUndefined();
    if (other.inTransaction) other.exec("ROLLBACK");
    expect(other.prepare("SELECT last_visit_at FROM library_state").pluck().get()).toBe(71);
  } finally { other.close(); await writer.close(); }
});

it("keeps a missing database and orphaned logs intact across the blocking repair boundary", async () => {
  const root = path.join(directory, "missing-before-repair");
  const options = { canonicalDirectory: root, legacyDirectories: [] };
  const worker = new StorageWorkerClient(undefined, startupWorkerFile);
  try {
    const { databasePath: file } = await worker.prepare(options);
    const db = new Sqlite(file);
    db.exec("DROP INDEX article_documents_quality");
    db.close();
    expect(await worker.preflight(options)).toBeUndefined();
    renameSync(file, file + ".kept");
    await expect(worker.prepare(options)).rejects.toThrow("本地存储");
    expect(existsSync(file)).toBe(false);
    writeFileSync(file + "-wal", "pending");
    await expect(worker.prepare(options)).rejects.toThrow("本地存储");
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(file + "-wal", "utf8")).toBe("pending");
  } finally { await worker.close(); }
});

it("recovers the committed WAL after an interrupted process and never replays an uncommitted write", async () => {
  const root = path.join(directory, "interrupted");
  const first = await startLibrary(root);
  await first.writer.close();
  await recordCleanShutdown(first.writer.closedSnapshot!, await first.location.verified);
  const options = { canonicalDirectory: root, legacyDirectories: [] };
  const admitted = await prepareStartupLibrary(options, new StorageWorkerClient(undefined, startupWorkerFile));
  if (admitted.kind !== "preview") throw new Error("Expected a reader");
  expect(await admitted.verified).toBe(admitted.snapshot.lastFullCheckAt);
  expect(existsSync(first.file + ".clean")).toBe(false);
  // Exit the isolated writer without closing SQLite, rolling back or issuing a
  // new shutdown record. The next app must keep committed data in the WAL.
  const child = spawnSync(process.execPath, ["-e", `
    const Sqlite = require("better-sqlite3");
    const db = new Sqlite(process.argv[1], { fileMustExist: true });
    db.exec("UPDATE library_state SET last_visit_at=80; BEGIN; UPDATE library_state SET last_visit_at=90");
    process.exit(18);
  `, first.file], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, timeout: 10000 });
  expect(child.status).toBe(18);
  expect(readFileSync(first.file + "-wal").length).toBeGreaterThan(0);
  const restarted = await startLibrary(root);
  try {
    expect(restarted.location.snapshot.lastFullCheckAt).toBeUndefined();
    expect(await restarted.writer.database("beginLibrarySession", 100)).toBe(80);
  } finally { await restarted.writer.close(); }
  expect(restarted.writer.closedSnapshot).toBeDefined();
});
