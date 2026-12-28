// @vitest-environment jsdom
// App-level ordering between refresh, quiet writes and deletion undo.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App";
import type { ReaderApi } from "../src/shared/ipc";
import type { Entry, EntryPage, Source } from "../src/shared/types";

const source: Source = { id: "source", url: "https://example.com/feed", title: "Fixture source", kind: "rss", status: "active", pollingEnabled: true, failureCount: 0, consecutiveEmpty: 0, createdAt: 1, updatedAt: 1 };
const entry: Entry = { id: "entry", sourceId: source.id, url: "https://example.com/article", canonicalUrl: "https://example.com/article", title: "Fixture entry", contentHash: "fixture", createdAt: 1, read: false, favorite: true };
let root: Root; let container: HTMLDivElement; let pages: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let deleted = false;
  pages = vi.fn(async () => ({ entries: deleted ? [] : [entry] }));
  Object.defineProperty(window, "reader", { configurable: true, value: {
    getLibraryRevision: vi.fn(async () => 1), listSources: vi.fn(async () => [source]), listEntryPage: pages,
    getLibraryCounts: vi.fn(async () => ({ unread: 1, favorite: 1, today: 0 })), onLibraryChanged: () => () => undefined,
    isWindowFullscreen: vi.fn(async () => false), onWindowFullscreenChange: () => () => undefined,
    markRead: vi.fn(async () => undefined), markFavorite: vi.fn(async () => undefined),
    loadSourceIcon: vi.fn(async () => undefined), dismissEntry: vi.fn(async () => { deleted = true; })
  } satisfies Partial<ReaderApi> });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(<App />));
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
async function click(selector: string) { await act(async () => container.querySelector<HTMLButtonElement>(selector)!.click()); }
function deferPage() {
  let resolve!: (page: EntryPage) => void;
  pages.mockReturnValueOnce(new Promise<EntryPage>((done) => { resolve = done; }));
  return () => resolve({ entries: [entry] });
}

it.each([false, true])("does not overwrite or revive a newer deletion notice after old refresh (dismissed=%s)", async (dismissed) => {
  const complete = deferPage();
  await click('[aria-label="重新载入收件箱"]');
  await click(".delete-entry");
  expect(container.querySelector(".notice-actions")?.textContent).toContain("撤销删除");
  const notice = container.querySelector(".notice-message")!.textContent;
  if (dismissed) await click('[aria-label="关闭通知"]');
  await act(async () => complete());
  if (dismissed) expect(container.querySelector(".notice")).toBeNull();
  else {
    expect(container.querySelector(".notice-message")?.textContent).toBe(notice);
    expect(container.querySelector(".notice-actions")?.textContent).toContain("撤销删除");
  }
});

it("does not let an older refresh revive the dismissed result of a newer refresh", async () => {
  const first = deferPage(); await click('[aria-label="重新载入收件箱"]');
  const second = deferPage(); await click('[aria-label="重新载入收件箱"]');
  await act(async () => second());
  expect(container.querySelector(".notice-message")?.textContent).toBe("已重新载入收件箱。");
  await click('[aria-label="关闭通知"]');
  await act(async () => first());
  expect(container.querySelector(".notice")).toBeNull();
});


it.each([
  ["read", false], ["read", true], ["favorite", false], ["favorite", true]
] as const)("keeps newer deletion notice ownership after late %s failure (dismissed=%s)", async (field, dismissed) => {
  let reject!: (error: Error) => void;
  vi.mocked(field === "read" ? window.reader.markRead : window.reader.markFavorite)
    .mockReturnValueOnce(new Promise<never>((_resolve, fail) => { reject = fail; }));
  await click(field === "read" ? ".entry-actions button:nth-child(2)" : '.entry-actions [aria-label="收藏"]');
  await click(".delete-entry");
  const notice = container.querySelector(".notice-message")!.textContent;
  if (dismissed) await click('[aria-label="关闭通知"]');
  await act(async () => reject(new Error("Synthetic old mutation failure")));
  if (dismissed) expect(container.querySelector(".notice")).toBeNull();
  else {
    expect(container.querySelector(".notice-message")?.textContent).toBe(notice);
    expect(container.querySelector(".notice-actions")?.textContent).toContain("撤销删除");
  }
});

it("reports a current mutation failure and lets a later retry report its own failure", async () => {
  vi.mocked(window.reader.markFavorite).mockRejectedValueOnce(new Error("First failure"));
  await click('.entry-actions [aria-label="收藏"]');
  expect(container.querySelector(".notice-message")?.textContent).toBe("First failure");
  vi.mocked(window.reader.markFavorite).mockRejectedValueOnce(new Error("Retry failure"));
  await click('.entry-actions [aria-label="收藏"]');
  expect(container.querySelector(".notice-message")?.textContent).toBe("Retry failure");
  expect(container.querySelector<HTMLButtonElement>('.entry-actions [aria-label="收藏"]')!.disabled).toBe(false);
});

it("keeps the article open and preserves focus on a surviving row when its neighbour leaves unread", async () => {
  const other = { ...entry, id: "next", title: "Neighbour" };
  pages.mockResolvedValue({ entries: [entry, other] });
  Object.assign(window.reader, {
    markRead: vi.fn(async () => 2),
    getArticleRewrite: vi.fn(async () => undefined),
    readEntry: vi.fn(async () => ({ kind: "article", article: {
      entryId: entry.id, title: entry.title, url: entry.url, contentHtml: "<p>Local reader</p>"
    } }))
  });
  const unread = Array.from(container.querySelectorAll<HTMLButtonElement>(".library-filter"))
    .find(button => button.textContent?.includes("未读"))!;
  await act(async () => unread.click());
  const neighbour = container.querySelector<HTMLButtonElement>('[data-entry-id="next"] .entry-main')!;
  await act(async () => neighbour.focus());
  pages.mockClear();
  vi.mocked(window.reader.getLibraryCounts).mockResolvedValue({ unread: 1, favorite: 2, today: 0 });
  await click('[data-entry-id="entry"] .entry-main');
  expect(window.reader.markRead).toHaveBeenCalledExactlyOnceWith(entry.id, true);
  expect(container.querySelector(".article-body")?.textContent).toBe("Local reader");
  expect(container.querySelector('[data-entry-id="entry"]')).toBeNull();
  expect(document.activeElement).toBe(neighbour);
  expect(neighbour.closest('[role="listitem"]')?.getAttribute("aria-posinset")).toBe("1");
  expect(unread.querySelector("em")).toBeNull();
  expect(container.querySelector(".timeline .count")?.textContent).toBe("1 篇内容");
  expect(pages).not.toHaveBeenCalled();
});
