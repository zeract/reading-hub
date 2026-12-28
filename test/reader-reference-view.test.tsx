// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReaderPreferencesProvider } from "../src/renderer/reader-preferences-context";
import { ReaderView } from "../src/renderer/reader-view";
import type { Entry } from "../src/shared/types";

const url = "https://example.org/article";
const card: Entry = { id: "one", sourceId: "source", url, canonicalUrl: url, title: "Article", read: true,
  favorite: false, contentHash: "hash", createdAt: 1 };
const html = `<p>Paragraph <a href="${url}#n" data-reader-ref="r1" data-reader-target="r4"><sup>1</sup></a>
  <a href="${url}#s" data-reader-ref="r2">Section</a>
  <span role="link" tabindex="0" data-reader-ref="t1">Equation</span>
  <a href="https://example.org/other#s">Other page</a></p>
  <h2 data-reader-target="r2">Section</h2>
  <details><summary>Math</summary><div data-reader-target="t1">A = B</div></details>
  <ol><li data-reader-target="r1" data-reader-note="true"><p>A <b>short</b> note.
    <a href="${url}#ref" data-reader-ref="r4" data-reader-backref="true">↩</a></p></li></ol>`;
let host: HTMLDivElement;
let root: Root;
let paragraphTop: number;
const resize = new Set<() => void>();
const external = vi.fn();
const find = (selector: string) => host.querySelector<HTMLElement>(selector)!;
const reader = () => find(".reader-scroll");
const note = () => find(".reader-reference-note");
const back = () => find(".reader-reference-back");
const footnote = () => find("a[data-reader-ref='r1']");
const section = () => find("a[data-reader-ref='r2']");
const show = async (id = "one") => act(async () => {
  root.render(<StrictMode><ReaderPreferencesProvider><ReaderView entry={{ ...card, id }}
    onUpdateEntry={async () => true} favoriteUpdating={false} readerOnly={false}
    onToggleReaderOnly={() => undefined} onOpenSettings={() => undefined} />
  </ReaderPreferencesProvider></StrictMode>);
});
const click = async (element: HTMLElement) => act(async () => element.click());
const scroll = async (top: number) => act(async () => {
  reader().scrollTop = top;
  reader().dispatchEvent(new Event("scroll"));
  reader().dispatchEvent(new Event("scrollend"));
});

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    constructor(readonly callback: () => void) {}
    observe() { resize.add(this.callback); }
    disconnect() { resize.delete(this.callback); }
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  paragraphTop = 500;
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function(this: Element) {
    if (this.classList.contains("reader-scroll")) return new DOMRect(20, 70, 450, 400);
    const target = this.getAttribute("data-reader-target");
    const top = target === "r2" ? 1700 : target === "t1" ? 3000 : this.tagName === "P" ? paragraphTop : 610;
    return new DOMRect(30, 70 + top - (reader()?.scrollTop ?? 0), 150, 150);
  });
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => find(".article-body p") });
  Object.defineProperty(window, "reader", { configurable: true, value: {
    openExternal: external,
    cancelEntryRead: async () => undefined,
    readEntry: async (id: string) => ({ kind: "article", article: {
      entryId: id, url, title: "Article", renderProfile: "standard", contentHtml: html,
      ...(id === "refreshable" && { contentMode: "feed_body", originalAction: "refresh" })
    } }),
    getArticleRewrite: async (entryId: string, metadataOnly?: boolean) => ({
      entryId, status: "complete", hasResult: true,
      result: metadataOnly ? undefined : { createdAt: 5, sourceHash: "hash", sourceUrl: url, sourceTitle: "Article",
        content: { version: 1, provenance: "rewrite", children: [
          { type: "element", id: "n", tag: "a", attrs: { href: url + "#n", "data-reader-ref": "r1" },
            children: [{ type: "text", id: "n1", text: "注" }] },
          { type: "element", id: "p", tag: "p", attrs: { "data-reader-note": "true", "data-reader-target": "r1" },
            children: [{ type: "text", id: "t", text: "改写注释" }] }
        ] } }
    })
  } });
  await show();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  Reflect.deleteProperty(document, "elementFromPoint");
  resize.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  external.mockClear();
});

it("previews a note on hover without navigation, hiding the backlink", async () => {
  await act(async () => find("sup").dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
  expect(note()?.textContent).toContain("A short note.");
  expect(note()?.textContent).not.toContain("↩");
  expect(external).not.toHaveBeenCalled();
  vi.useFakeTimers();
  try {
    await act(async () => {
      find("sup").dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      note().dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      vi.advanceTimersByTime(200);
    });
    expect(note()?.textContent).toContain("A short note.");
    await act(async () => {
      note().dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      vi.advanceTimersByTime(200);
    });
    expect(note()).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("pins a note on click and closes on Escape or an outside click without scrolling", async () => {
  await scroll(550);
  await click(find("sup"));
  expect(external).not.toHaveBeenCalled();
  expect(reader().scrollTop).toBe(550);
  expect(note()?.textContent).toContain("A short note.");
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })));
  expect(note()).toBeNull();
  await act(async () => footnote().focus());
  expect(footnote().getAttribute("aria-describedby")).toBe(note().id);
  await click(footnote());
  await click(find(".article-body p"));
  expect(note()).toBeNull();
});

it("does not queue a manual refresh behind a reference or expose it on the rewritten version", async () => {
  await show("refreshable");
  const retry = () => find('[aria-label="重新读取原页"]') as HTMLButtonElement;
  const read = vi.spyOn(window.reader, "readEntry");
  expect(retry().disabled).toBe(false);
  await click(section());
  expect(retry().disabled).toBe(true);
  await click(retry());
  await click(back());
  expect(retry().disabled).toBe(false);
  expect(read).not.toHaveBeenCalled();
  await click(find('.reader-version-tabs button:last-child'));
  expect(retry()).toBeNull();
});

it("jumps locally, preserves the pre-jump reading location through reflow and returns to the link", async () => {
  await scroll(550);
  const initial = JSON.stringify(localStorage);
  await click(section());
  expect(external).not.toHaveBeenCalled();
  expect(reader().scrollTop).toBeGreaterThan(1450);
  await scroll(reader().scrollTop);
  expect(JSON.stringify(localStorage)).toBe(initial);
  await scroll(1790);
  expect(JSON.stringify(localStorage)).not.toBe(initial);
  paragraphTop += 120;
  await act(async () => resize.forEach(fn => fn()));
  await click(back());
  expect(reader().scrollTop).toBe(670);
  expect(document.activeElement).toBe(section());
  expect(back()).toBeNull();
  expect(JSON.stringify(localStorage)).toBe(initial);
  await show("two");
  await show();
  expect(reader().scrollTop).toBe(670);
});

it("does not remember a temporary visit when leaving the article and never carries history into rewrites", async () => {
  await scroll(550);
  await click(section());
  await scroll(reader().scrollTop);
  await show("two");
  expect(back()).toBeNull();
  await show();
  expect(reader().scrollTop).toBe(550);
  await click(section());
  await click(host.querySelectorAll<HTMLElement>('[role="tab"]')[1]);
  expect(back()).toBeNull();
  await click(footnote());
  expect(note()?.textContent).toBe("改写注释");
  await click(host.querySelectorAll<HTMLElement>('[role="tab"]')[0]);
  expect(note()).toBeNull();
  expect(back()).toBeNull();
  expect(reader().scrollTop).toBe(550);
  expect(external).not.toHaveBeenCalled();
});

it("follows keyboard-activated equation references and returns through nested jumps", async () => {
  await click(section());
  const first = reader().scrollTop;
  await act(async () => find("[role=link]").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(reader().scrollTop).toBeGreaterThan(2500);
  expect(find("details").hasAttribute("open")).toBe(true);
  await click(back());
  expect(reader().scrollTop).toBe(first);
  await click(back());
  expect(reader().scrollTop).toBe(0);
  expect(external).not.toHaveBeenCalled();
});

it("keeps normal external navigation on cross-page and missing or duplicate targets", async () => {
  await click(find("a[href*=other]"));
  const target = find("h2");
  target.after(target.cloneNode(true));
  await click(section());
  find("li").remove();
  await click(footnote());
  expect(external.mock.calls).toEqual([["https://example.org/other#s"], [url + "#s"], [url + "#n"]]);
  expect(back()).toBeNull();
  expect(note()).toBeNull();
});
