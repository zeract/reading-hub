// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App";
import type { Source } from "../src/shared/types";
import { stubDialogPlatform } from "./dialog-platform";

stubDialogPlatform();
const sources: Source[] = Array.from({ length: 51 }, (_, id) => ({
  id: "source-" + id, title: "Journal " + id, url: "https://journal-" + id + ".example.org/feed", kind: "rss",
  status: "active", pollingEnabled: true, failureCount: 0, consecutiveEmpty: 0, createdAt: 1, updatedAt: 1
}));
const address = "https://next.example.org/news";
const preview = { token: "new", probe: { title: "New journal", url: address, kind: "rss", confidence: 1, requiresReview: false, preview: [] } };
let root: Root;
let host: HTMLDivElement;
const previewSource = vi.fn(), confirmSource = vi.fn(), listEntryPage = vi.fn(), loadSourceIcon = vi.fn();

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  previewSource.mockResolvedValue(preview);
  confirmSource.mockResolvedValue({ ...sources[0], id: "new", url: address });
  listEntryPage.mockResolvedValue({ entries: [] });
  loadSourceIcon.mockResolvedValue(undefined);
  Object.defineProperty(window, "reader", { configurable: true, value: {
    getLibraryRevision: async () => 1, listSources: async () => sources, listEntryPage,
    getLibraryCounts: async () => ({ unread: 0, favorite: 0, today: 0 }), onLibraryChanged: () => () => undefined,
    isWindowFullscreen: async () => false, onWindowFullscreenChange: () => () => undefined,
    previewSource, confirmSource, loadSourceIcon
  } });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(<StrictMode><App /></StrictMode>));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="显示来源边栏"]')!.click());
  vi.clearAllMocks();
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const search = ".source-search input";
async function edit(value: string, selector = search) {
  const input = host.querySelector<HTMLInputElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const click = async (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
const submit = async () => act(async () => host.querySelector<HTMLFormElement>(".source-search")!.requestSubmit());
const rows = () => [...host.querySelectorAll(".source-row:not([hidden]) .source-filter")];

it("narrows 51 rows by title or domain without probing, reloading icons or changing the article search", async () => {
  expect(rows()).toHaveLength(51);
  await edit("  ＪＯＵＲＮＡＬ 50 ");
  expect(rows().map(row => row.querySelector(".source-title")?.textContent)).toEqual(["Journal 50"]);
  await edit("journal-34.EXAMPLE.org");
  expect(rows()[0].querySelector(".source-title")?.textContent).toBe("Journal 34");
  await edit("example.org");
  await submit();
  expect(rows()).toHaveLength(51);
  await edit("nobody.example.org");
  await submit();
  expect(rows()).toHaveLength(0);
  expect(host.querySelector(".source-list [role=status]")?.textContent).toContain("未找到");
  await click(".source-search-clear");
  expect(rows()).toHaveLength(51);
  expect(document.activeElement).toBe(host.querySelector(search));
  expect(listEntryPage).not.toHaveBeenCalled();
  expect(loadSourceIcon).not.toHaveBeenCalled();
  expect(previewSource).not.toHaveBeenCalled();
});

it("reveals a match in a collapsed folder without probing its icon or changing the folder state", async () => {
  await click(".source-group-heading");
  expect(rows()).toHaveLength(0);
  await edit("journal 42");
  expect(rows()).toHaveLength(1);
  await submit();
  expect(listEntryPage).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "source-42" }));
  const input = host.querySelector<HTMLInputElement>(search)!;
  const escape = (isComposing: boolean) => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing, bubbles: true, cancelable: true }));
  await act(async () => { escape(true); });
  expect(input.value).toBe("journal 42");
  await act(async () => { escape(false); });
  expect(input.value).toBe("");
  expect(rows()).toHaveLength(0);
  expect(host.querySelector(".source-group-heading")?.getAttribute("aria-expanded")).toBe("false");
  expect(loadSourceIcon).not.toHaveBeenCalled();
  expect(previewSource).not.toHaveBeenCalled();
});

it("recognizes the exact Feed identity, including meaningful paths and queries", async () => {
  await edit("https://JOURNAL-12.example.org/feed#heading");
  await submit();
  expect(listEntryPage).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "source-12" }));
  expect(previewSource).not.toHaveBeenCalled();
  await edit("https://journal-12.example.org/feed?lang=zh");
  expect(host.querySelector(".source-search-submit")).not.toBeNull();
  expect(previewSource).not.toHaveBeenCalled();
});

it("limits quick probes to intentionally submitted HTTP addresses accepted by the shared URL policy", async () => {
  for (const text of ["data:text/plain,test", "http://10.0.0.1/", "https://name@example.org", "https://example.org/ other", "http://", "https://example.org/" + "a".repeat(2000)]) {
    await edit(text);
    expect(host.querySelector(".source-search-submit")).toBeNull();
    await submit();
  }
  expect(host.querySelector("dialog")).toBeNull();
  expect(previewSource).not.toHaveBeenCalled();
  expect(confirmSource).not.toHaveBeenCalled();
});

it("reuses the existing probe and requires explicit confirmation even across Strict Mode replay and repeated submits", async () => {
  await edit(address);
  expect(previewSource).not.toHaveBeenCalled();
  const button = host.querySelector<HTMLButtonElement>(".source-search-submit")!;
  await act(async () => { button.click(); button.click(); });
  expect(previewSource).toHaveBeenCalledExactlyOnceWith(address);
  expect(confirmSource).not.toHaveBeenCalled();
  await click(".dialog--preview .primary");
  expect(confirmSource).toHaveBeenCalledExactlyOnceWith("new");
  expect(host.querySelector("dialog")).toBeNull();
  expect(host.querySelector<HTMLInputElement>(search)!.value).toBe("");
});

it("ignores a late quick probe after cancel and allows editing and retrying a failed address", async () => {
  let resolve!: (value: typeof preview) => void;
  previewSource.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await edit(address);
  await submit();
  await click('dialog [aria-label="关闭"]');
  previewSource.mockRejectedValueOnce(new Error("Temporarily offline"));
  await edit("https://other.example.org/");
  await submit();
  await act(async () => resolve(preview));
  expect(host.querySelector(".connector-form [role=alert]")?.textContent).toContain("Temporarily offline");
  expect(host.querySelector<HTMLInputElement>("#source-url")!.value).toBe("https://other.example.org/");
  await edit(address, "#source-url");
  await click(".connector-form .primary");
  expect(host.querySelector(".dialog--preview")).not.toBeNull();
  expect(previewSource).toHaveBeenCalledTimes(3);
  expect(confirmSource).not.toHaveBeenCalled();
});
