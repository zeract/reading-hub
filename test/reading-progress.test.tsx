// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Entry, ReaderArticle } from "../src/shared/types";
import { ReaderPreferencesProvider } from "../src/renderer/reader-preferences-context";
import { ReaderView } from "../src/renderer/reader-view";

const url = "https://example.test/private-url";
const card: Entry = { id: "one", sourceId: "source", url, canonicalUrl: url, title: "Test",
  contentHash: "hash", read: true, favorite: false, createdAt: 8 };
const languages = ["en", "zh"].map(language => ({ url, language, inlineLanguage: language,
  label: language === "zh" ? "中文" : "English" }));
const fixture = (id: string, language = "en"): ReaderArticle => ({
  entryId: id, title: card.title, url, renderProfile: "standard", activeLanguage: language,
  languageVariants: languages, contentHtml: "<section><p>Header</p><p>Private paragraph</p></section>"
});
const read = vi.fn();
const update = vi.fn();
const getRewrite = vi.fn();
const resize = new Set<() => void>();
let host: HTMLDivElement;
let root: Root;
let before: number;
let height: number;
const scroller = () => host.querySelector<HTMLDivElement>(".reader-scroll")!;
const show = async (entry: Entry = card) => act(async () => {
  root.render(<StrictMode><ReaderPreferencesProvider><ReaderView
    entry={entry} onUpdateEntry={update} favoriteUpdating={false} readerOnly={false}
    onToggleReaderOnly={() => undefined} onOpenSettings={() => undefined} />
  </ReaderPreferencesProvider></StrictMode>);
});
const click = async (label: string) => act(async () => {
  [...host.querySelectorAll("button")].find(b => b.textContent === label)!.click();
});
const move = (top: number) => {
  scroller().scrollTop = top;
  scroller().dispatchEvent(new Event("scroll"));
};
const key = () => Object.keys(localStorage).find(k => k.startsWith("reading-hub.reading-progress."))!;

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: () => void) {}
    observe() { resize.add(this.callback); }
    disconnect() { resize.delete(this.callback); }
  });
  before = 500;
  height = 200;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  // Simulate a paragraph whose top and height change independently of the
  // surrounding reading pane. The React commit, ref and event lifecycles are real.
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(300);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const paragraph = this.tagName === "P";
    return new DOMRect(12, 75 + (paragraph ? before - scroller().scrollTop : 0), 500, paragraph ? height : 300);
  });
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true, value: () => host.querySelector(".article-body p:last-child")
  });
  read.mockImplementation(async (id: string) => ({ kind: "article", article: fixture(id) }));
  getRewrite.mockImplementation(async (entryId: string, metadataOnly?: boolean) => ({
    entryId, status: "complete", hasResult: true,
    result: metadataOnly ? undefined : { createdAt: 5, sourceHash: "hash", sourceUrl: url, sourceTitle: "标题",
      content: { version: 1, provenance: "rewrite", children: [
        { type: "element", id: "p", tag: "p", attrs: {}, children: [{ type: "text", id: "t", text: "改写" }] }
      ] } }
  }));
  Object.defineProperty(window, "reader", { configurable: true, value: {
    readEntry: read, cancelEntryRead: async () => undefined, getArticleRewrite: getRewrite,
    readEntryLanguageVariant: async (id: string, _url: string, _request: string, language: string) =>
      ({ kind: "article", article: fixture(id, language) })
  } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  Reflect.deleteProperty(document, "elementFromPoint");
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  resize.clear();
});

it("keeps the same paragraph and relative offset across entry switches, remount, text reflow and late media", async () => {
  await show();
  expect(key()).toBeUndefined();
  move(550);
  await show({ ...card, id: "two" });
  expect(scroller().scrollTop).toBe(0);
  expect(JSON.stringify(localStorage)).not.toMatch(/private-url|Private paragraph/);
  expect(JSON.parse(localStorage.getItem(key())!)).toMatchObject({ path: [0, 1], offset: 0.25 });
  move(625);
  await act(async () => root.render(null));
  before = 720;
  height = 320;
  await show();
  expect(scroller().scrollTop).toBe(800);
  before += 180;
  resize.forEach(notify => notify());
  expect(scroller().scrollTop).toBe(980);
  move(1060);
  await show({ ...card, favorite: true });
  expect(scroller().scrollTop).toBe(1060);
  height = 480;
  resize.forEach(notify => notify());
  expect(scroller().scrollTop).toBe(1140);
  await show({ ...card, id: "two" });
  expect(scroller().scrollTop).toBe(1200);
  expect(update).not.toHaveBeenCalled();
});

it("keeps a new selection during a restored reflow but dismisses on subsequent scrolling", async () => {
  await show();
  move(550);
  const paragraph = host.querySelector(".article-body p:last-child")!;
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  Object.defineProperty(range, "getClientRects", { value: () => [new DOMRect(50, 150, 180, 24)] });
  vi.spyOn(range, "cloneRange").mockReturnValue(range);
  getSelection()!.removeAllRanges();
  getSelection()!.addRange(range);
  await act(async () => paragraph.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })));
  const toolbar = host.querySelector(".reader-selection-toolbar");
  expect(toolbar).not.toBeNull();
  before += 80;
  await act(async () => resize.forEach(notify => notify()));
  expect(scroller().scrollTop).toBe(630);
  await act(async () => move(630));
  expect(host.querySelector(".reader-selection-toolbar")).toBe(toolbar);
  await act(async () => move(680));
  expect(host.querySelector(".reader-selection-toolbar")).toBeNull();
});

it("separates same-page languages and the structured rewrite and clears only the version scrolled to top", async () => {
  await show();
  move(540);
  await click("中文");
  expect(scroller().scrollTop).toBe(0);
  move(620);
  await click("中文改写");
  expect(scroller().scrollTop).toBe(0);
  expect(host.querySelector(".article-body")?.textContent).toBe("改写");
  move(580);
  await click("原文");
  expect(scroller().scrollTop).toBe(620);
  await click("English");
  expect(scroller().scrollTop).toBe(540);
  move(0);
  await click("中文改写");
  expect(scroller().scrollTop).toBe(580);
  await click("原文");
  expect(scroller().scrollTop).toBe(0);
  await click("中文");
  expect(scroller().scrollTop).toBe(620);
});

it("flushes on pagehide and ignores stale bodies, missing entries and broken position data", async () => {
  await show();
  move(550);
  window.dispatchEvent(new Event("pagehide"));
  const stored = localStorage.getItem(key());
  expect(stored).toBeTruthy();
  await show({ ...card, id: "two" });
  read.mockResolvedValueOnce({ kind: "article", article: { ...fixture(card.id), contentHtml: "<section><p>Header</p><p>New content</p></section>" } });
  await show();
  expect(scroller().scrollTop).toBe(0);
  expect(localStorage.getItem(key())).toBe(stored);
  await show({ ...card, id: "two" });
  read.mockRejectedValueOnce(new Error("lost connection"));
  await show();
  expect(host.querySelector(".reader-failure")).not.toBeNull();
  expect(localStorage.getItem(key())).toBe(stored);
  await show({ ...card, id: "two" });
  localStorage.setItem(key(), "invalid");
  await show();
  expect(scroller().scrollTop).toBe(0);
  expect(host.querySelector(".article-body")).not.toBeNull();
});

it("uses session progress when preferences cannot be written without evicting the user's other keys", async () => {
  localStorage.setItem("other", "keep");
  const onlyHere = { ...card, id: "no-room" };
  await show(onlyHere);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  move(545);
  await show({ ...card, id: "two" });
  await show(onlyHere);
  expect(scroller().scrollTop).toBe(545);
  expect(localStorage.getItem("other")).toBe("keep");
});

it("ignores an old position after re-collection and preserves it for the original identity", async () => {
  await show();
  move(560);
  await show({ ...card, id: "two" });
  await show({ ...card, createdAt: card.createdAt + 1 });
  expect(scroller().scrollTop).toBe(0);
  move(640);
  await show({ ...card, id: "two" });
  await show();
  expect(scroller().scrollTop).toBe(560);
});

it("retains a margin above the next block and never saves an automatic restore as user movement", async () => {
  const writes = vi.spyOn(Storage.prototype, "setItem");
  await show();
  move(485);
  await show({ ...card, id: "two" });
  expect(writes).toHaveBeenCalledTimes(1);
  before = 750;
  height = 300;
  await show();
  expect(scroller().scrollTop).toBe(735);
  scroller().dispatchEvent(new Event("scroll"));
  scroller().dispatchEvent(new Event("scrollend"));
  expect(writes).toHaveBeenCalledTimes(1);
  move(810);
  scroller().dispatchEvent(new Event("scrollend"));
  expect(writes).toHaveBeenCalledTimes(2);
  expect(JSON.parse(localStorage.getItem(key())!).offset).toBe(0.2);
});
