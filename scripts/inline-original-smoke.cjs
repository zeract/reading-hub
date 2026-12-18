// Run after build with Electron. All HTTPS responses are local fixtures.
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { InlineOriginalPages } = require("../dist/main/main/inline-original");
const { ReadingDatabase } = require("../dist/main/main/database");
const { ArticleLibrary } = require("../dist/main/main/article-library");
const { ArticleReader } = require("../dist/main/main/article-reader");
const { ReaderConversionClient } = require("../dist/main/main/reader-conversion-client");

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "reading-hub-inline-"));
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.on("window-all-closed", () => {});
setTimeout(() => app.exit(2), 30000);

async function run() {
  const db = new ReadingDatabase(":memory:");
  const reader = new ArticleReader({}, {}, undefined, undefined, new ReaderConversionClient());
  const library = new ArticleLibrary(db, reader, {});
  const source = db.createSource({ url: "https://example.com/feed", kind: "rss", title: "Fixture", pollingEnabled: true });
  const id = "fixture", url = "https://example.com/post";
  db.saveEntries([{ id, sourceId: source.id, url, canonicalUrl: url, title: "Public article", contentHash: "test", read: false, favorite: false, createdAt: 1 }]);
  const entry = db.getEntry(id);
  db.articles.save(id, await reader.readFeedBody(entry, '<p>Opening paragraph of this article.</p><p><a href="https://example.com/post">[...]</a></p>', source.url));
  db.articles.enqueue(id);
  db.articles.beginAcquisition(db.articles.nextAcquisition());
  db.articles.finishAcquisition(id, "http_403");

  const parent = new BrowserWindow({ show: true, width: 1040, height: 800 });
  const owner = parent.webContents;
  await parent.loadURL("data:text/html,<main>Reader</main>");
  let allowed = true, status = 403;
  const pages = new InlineOriginalPages(library, { assertAllowed: async target => {
    assert.equal(target, url);
    if (!allowed) throw new Error("robots");
  } });
  const lease = await pages.sessions.acquire(new AbortController().signal);
  const isolated = lease.session;
  assert.notEqual(isolated, owner.session);
  let html = '<html><head><title>Public article</title></head><body><article><h1>Public article</h1><p>' +
    "Public article text in a controlled test. ".repeat(35) +
    '</p><script>document.title = typeof window.reader + "/" + typeof require</script></article></body></html>';
  isolated.protocol.handle("https", req => new Response(req.url === url ? html : "", {
    status, headers: { "content-type": "text/html; charset=utf-8" }
  }));
  await lease.release();
  const bounds = { x: 420, y: 120, width: 480, height: 450 };
  const save = token => pages.action(owner, token, id, "save");
  async function open(token) {
    await pages.open(owner, token, entry, bounds);
    const view = pages.current.view, contents = view.webContents;
    for (let i = 0; i < 100 && (contents.isLoadingMainFrame() || contents.getURL() !== url); i++) await delay(30);
    assert.equal(contents.getURL(), url);
    assert.equal(contents.getTitle(), "undefined/undefined");
    assert.deepEqual(view.getBounds(), bounds);
    assert.equal(db.articles.read(id).contentMode, "feed_excerpt");
    return contents;
  }
  try {
    const first = await open("first");
    await assert.rejects(save("first"), /403/);
    assert.equal(db.articles.read(id).contentMode, "feed_excerpt");
    await pages.action(owner, "first", id, "close");
    status = 206;
    await open("partial");
    await assert.rejects(save("partial"), /完整网页/);
    status = 200;
    const complete = html;
    html = html.replace("<article>", '<input type="password"><article>');
    await open("login");
    await assert.rejects(save("login"), /公开正文/);
    html = complete;
    const second = await open("second");
    assert.ok(first.isDestroyed());
    await assert.rejects(save("first"));
    await second.executeJavaScript("history.pushState(null, '', '/other')");
    await assert.rejects(save("second"));
    await second.executeJavaScript("history.replaceState(null, '', '/post')");
    await assert.rejects(pages.action(second, "second", id, "save"));
    await pages.action(owner, "second", id, "position", { ...bounds, height: 0 });
    await assert.rejects(save("second"));
    await pages.action(owner, "second", id, "position", bounds);
    allowed = false;
    await assert.rejects(save("second"), /robots/);
    allowed = true;
    assert.equal(db.articles.hasOriginal(id), false);
    const result = await save("second");
    assert.ok(result.document);
    assert.equal(db.articles.hasOriginal(id), true);
    assert.match(db.articles.read(id, "", true).contentHtml, /controlled test/);
    assert.doesNotMatch(JSON.stringify(result.document), /document.title/);
    assert.equal(pages.current, undefined);
    assert.equal(parent.contentView.children.length, 0);
    console.log("Inline original 403, isolated 200, manual save and close passed.");
  } finally {
    pages.close();
    await pages.shutdown();
    isolated.protocol.unhandle("https");
    parent.destroy();
    await library.close();
    db.close();
  }
}
app.whenReady().then(run).then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
