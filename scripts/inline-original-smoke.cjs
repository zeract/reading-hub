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
  async function open(token) {
    const pending = pages.open(owner, token, entry, bounds);
    for (let i = 0; i < 100; i++) {
      const view = pages.current?.view;
      if (view && view.webContents.getURL() === url && !view.webContents.isLoadingMainFrame()) {
        assert.equal(view.webContents.getTitle(), "undefined/undefined");
        assert.deepEqual(view.getBounds(), bounds);
        assert.equal(view.getVisible(), false);
        assert.equal(parent.contentView.children.length, 0);
        assert.equal(db.articles.read(id).contentMode, "feed_excerpt");
        return { contents: view.webContents, pending };
      }
      await delay(30);
    }
    throw new Error("Fixture page did not load");
  }
  try {
    for (const error of [403, 206]) {
      status = error;
      const {contents, pending} = await open("error");
      assert.throws(() => pages.action(owner, "error", id, "save"), /无效/);
      await delay(1000);
      assert.equal(db.articles.read(id).contentMode, "feed_excerpt");
      const destroyed = new Promise(resolve => contents.once("destroyed", resolve));
      pages.action(owner, "error", id, "close");
      assert.equal(await pending, undefined);
      await destroyed;
      assert.ok(contents.isDestroyed());
    }
    status = 200;
    const complete = html;
    html = html.replace("<article>", '<input type="password"><article>');
    for (const [token, content] of [
      ["login", html],
      ["dialog", complete.replace("<article>", '<div role="dialog" aria-modal="true"><button>Confirm</button></div><article>')]
    ]) {
      html = content;
      const page = await open(token);
      assert.equal(await page.pending, "interaction");
      assert.equal(parent.contentView.children.length, 1);
      assert.equal(parent.contentView.children[0].webContents, page.contents);
      assert.ok(parent.contentView.children[0].getVisible());
      assert.equal(db.articles.hasOriginal(id), false);
      pages.action(owner, token, id, "close");
      assert.equal(parent.contentView.children.length, 0);
    }
    html = complete.replace("<article>", '<input type="password" hidden><article>');
    assert.equal(await (await open("hidden-form")).pending, undefined);
    assert.equal(pages.current, undefined);
    html = complete;
    const changed = await open("changed");
    await changed.contents.executeJavaScript("history.pushState(null, '', '/other')");
    assert.equal(await changed.pending, undefined);
    const hidden = await open("hidden");
    pages.action(owner, "hidden", id, "position", { ...bounds, height: 0 });
    assert.equal(await hidden.pending, undefined);
    const policy = await open("policy");
    allowed = false;
    assert.equal(await policy.pending, undefined);
    allowed = true;
    const closed = await open("closed");
    pages.action(owner, "closed", id, "close");
    assert.equal(await closed.pending, undefined);
    assert.equal(db.articles.hasOriginal(id), false);

    // Invalidate the captured document while conversion is still pending.
    const convert = reader.importInlineOriginal.bind(reader);
    let started, release;
    const converting = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    reader.importInlineOriginal = async (...args) => {
      const converted = await convert(...args);
      started();
      await gate;
      return converted;
    };
    const stale = await open("stale");
    await converting;
    await stale.contents.executeJavaScript("history.pushState(null, '', '/other')");
    release();
    assert.equal(await stale.pending, undefined);
    assert.equal(db.articles.hasOriginal(id), false);
    reader.importInlineOriginal = convert;

    html = complete.replace("<article>", '<div role="dialog" aria-modal="true" hidden><button>Hidden</button></div><article>');
    const final = await open("public");
    pages.action(owner, "public", id, "position", { ...bounds, width: 460 });
    assert.equal(pages.current.view.getVisible(), false);
    assert.equal(parent.contentView.children.length, 0);
    pages.action(owner, "stale", id, "close");
    pages.action(final.contents, "public", id, "close");
    pages.action(owner, "public", "wrong-entry", "close");
    const result = await final.pending;
    assert.ok(result.document);
    assert.equal(db.articles.hasOriginal(id), true);
    assert.match(db.articles.read(id, "", true).contentHtml, /controlled test/);
    assert.doesNotMatch(JSON.stringify(result.document), /document.title/);
    assert.equal(pages.current, undefined);
    assert.equal(parent.contentView.children.length, 0);
    console.log("Inline refusal, cancellation, navigation invalidation and automatic import passed.");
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
