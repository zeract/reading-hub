// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App";
import type { ReaderApi } from "../src/shared/ipc";
import type { Source } from "../src/shared/types";
import { stubDialogPlatform } from "./dialog-platform";

stubDialogPlatform();
let root: Root; let container: HTMLDivElement; let source: Source;
let pages: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  source = { id: "fixture", title: "Fixture source", url: "https://example.com/feed", kind: "rss", status: "active", subscribed: true, pollingEnabled: true, failureCount: 0, consecutiveEmpty: 0, createdAt: 1, updatedAt: 1 };
  pages = vi.fn(async () => ({ entries: [] }));
  Object.defineProperty(window, "reader", { configurable: true, value: {
    getLibraryRevision: vi.fn(async () => 1), listSources: vi.fn(async () => source.subscribed ? [{ ...source }] : []), listEntryPage: pages,
    getLibraryCounts: vi.fn(async () => ({ unread: 0, favorite: 0, today: 0 })), onLibraryChanged: () => () => undefined,
    isWindowFullscreen: vi.fn(async () => false), onWindowFullscreenChange: () => () => undefined,
    loadSourceIcon: vi.fn(async () => undefined),
    refreshSource: vi.fn(async () => ({ inserted: 0, source: { ...source } })),
    updateSourceSettings: vi.fn(async () => ({ ...source })),
    updateSourceCollectionScope: vi.fn(async (_id, scope) => ({ scope, facets: [] })),
    getSourceCollectionSettings: vi.fn(async () => ({ scope: { facetSelections: [], history: { mode: "none" as const } }, facets: [] })),
    deleteSource: vi.fn(async (_id: string) => { source.subscribed = false; }),
    importOpml: vi.fn(async () => ({ imported: 2, existing: 1, skipped: 1, cancelled: false }))
  } satisfies Partial<ReaderApi> });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(<App />));
  await click('[aria-label="显示来源边栏"]');
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
async function click(selector: string) { await act(async () => container.querySelector<HTMLButtonElement>(selector)!.click()); }
async function clickText(text: string) {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === text);
  expect(button).toBeDefined(); await act(async () => button!.click());
}
async function openSettings() {
  await act(async () => container.querySelector(".source-filter")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
}

// 0c0b208 7121b66 — fail each operation in the post-command snapshot,
// including the revision read that precedes the three parallel reads.
const snapshotReads = ["getLibraryRevision", "listSources", "listEntryPage", "getLibraryCounts"] as const;
function failNextRead(read: typeof snapshotReads[number]) {
  vi.mocked(window.reader[read]).mockRejectedValueOnce(new Error("Synthetic list failure"));
}

it.each(snapshotReads)("keeps a committed unsubscribe successful when %s fails", async read => {
  await openSettings();
  failNextRead(read);
  await clickText("取消订阅");
  expect(source.subscribed).toBe(false);
  expect(container.querySelector(".source-settings-form")).toBeNull();
  expect(container.querySelector(".notice")?.textContent).toContain("Synthetic list failure");
  await click('[aria-label="重新载入收件箱"]');
  expect(window.reader.deleteSource).toHaveBeenCalledExactlyOnceWith(source.id);
  expect(container.querySelector(".archived-sources")).toBeNull();
  expect(container.querySelector(".source-filter")).toBeNull();
});

it("keeps a failed subscription change in its dialog for retry", async () => {
  await openSettings();
  vi.mocked(window.reader.deleteSource).mockRejectedValueOnce(new Error("Synthetic write failure"));
  const reads = pages.mock.calls.length;
  await clickText("取消订阅");
  expect(container.querySelector(".source-settings-form [role=alert]")?.textContent).toBe("Synthetic write failure");
  expect(source.subscribed).toBe(true); expect(pages).toHaveBeenCalledTimes(reads);
  await clickText("取消订阅");
  expect(container.querySelector(".source-settings-form")).toBeNull();
  expect(window.reader.deleteSource).toHaveBeenCalledTimes(2);
});

it.each(snapshotReads)("returns import counts even when the subsequent %s fails", async read => {
  await click('[aria-label="添加来源"]');
  failNextRead(read);
  await clickText("导入 OPML…");
  expect(container.querySelector(".connector-form [role=status]")?.textContent).toBe("已导入 2 个 Feed；1 个已存在；跳过 1 个。");
  expect(container.querySelector(".connector-form [role=alert]")).toBeNull();
  expect(container.querySelector(".notice")?.textContent).toContain("Synthetic list failure");
  await click('.dialog [aria-label="关闭"]');
  await click('[aria-label="重新载入收件箱"]');
  expect(window.reader.importOpml).toHaveBeenCalledTimes(1);
});

it.each(["cancelled", "failed"])("does not reload after an import is %s", async (outcome) => {
  await click('[aria-label="添加来源"]');
  if (outcome === "cancelled") vi.mocked(window.reader.importOpml).mockResolvedValueOnce({ imported: 0, existing: 0, skipped: 0, cancelled: true });
  else vi.mocked(window.reader.importOpml).mockRejectedValueOnce(new Error("Synthetic import failure"));
  const reads = pages.mock.calls.length;
  await clickText("导入 OPML…");
  expect(pages).toHaveBeenCalledTimes(reads);
  expect(container.querySelector(".connector-form [role=status]")).toBeNull();
  if (outcome === "failed") expect(container.querySelector(".connector-form [role=alert]")?.textContent).toContain("Synthetic import failure");
  else expect(container.querySelector(".connector-form [role=alert]")).toBeNull();
});

it.each(snapshotReads)("does not repeat a completed source refresh or the failed %s", async read => {
  await openSettings();
  const reads = vi.mocked(window.reader[read]).mock.calls.length;
  failNextRead(read);
  await clickText("立即刷新");
  expect(container.querySelector(".source-settings-form [role=alert]")).toBeNull();
  expect(window.reader[read]).toHaveBeenCalledTimes(reads + 1);
  expect(container.querySelector(".notice")?.textContent).toContain("Synthetic list failure");
  await click('.dialog [aria-label="关闭"]');
  await click('[aria-label="重新载入收件箱"]');
  expect(window.reader.refreshSource).toHaveBeenCalledExactlyOnceWith(source.id);
});

it.each(snapshotReads)("keeps the actual refresh error when %s also fails", async read => {
  await openSettings();
  vi.mocked(window.reader.refreshSource).mockRejectedValueOnce(new Error("Synthetic refresh failure"));
  failNextRead(read);
  const reads = vi.mocked(window.reader[read]).mock.calls.length;
  await clickText("立即刷新");
  expect(container.querySelector(".source-settings-form [role=alert]")?.textContent).toBe("Synthetic refresh failure");
  expect(window.reader[read]).toHaveBeenCalledTimes(reads + 1);
  await clickText("立即刷新");
  expect(container.querySelector(".source-settings-form [role=alert]")).toBeNull();
  expect(window.reader.refreshSource).toHaveBeenCalledTimes(2);
});

it.each(snapshotReads.flatMap(read => [true, false].map(recover => ({ read, recover }))))(
  "finishes a saved scope after $read fails during refresh (recovered on close=$recover)", async ({ read, recover }) => {
    vi.mocked(window.reader.getSourceCollectionSettings).mockResolvedValueOnce({
      scope: { facetSelections: [], history: { mode: "none" } },
      facets: [{ scheme: "fixture", key: "science", label: "Science", sourceId: source.id, entryCount: 1 }]
    });
    await openSettings();
    await click('.facet-option input');
    failNextRead(read);
    if (!recover) failNextRead(read);
    await act(async () => container.querySelector(".source-settings-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(window.reader.updateSourceCollectionScope).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".source-settings-form")).toBeNull();
    expect(container.querySelector(".notice")?.textContent).toContain(recover ? "已检查" : "Synthetic list failure");
    await click('[aria-label="重新载入收件箱"]');
    expect(window.reader.updateSourceCollectionScope).toHaveBeenCalledTimes(1);
    expect(window.reader.refreshSource).toHaveBeenCalledTimes(1);
  }
);
