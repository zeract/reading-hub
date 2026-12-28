// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReaderPreferencesProvider } from "../src/renderer/reader-preferences-context";
import { ReaderView } from "../src/renderer/reader-view";
import type { AiProviderSettings, Entry } from "../src/shared/types";
const entry: Entry = { id: "fixture", sourceId: "source", url: "https://example.com/article", canonicalUrl: "https://example.com/article", title: "Fixture", read: true, favorite: false, contentHash: "fixture", createdAt: 1 };
const providers: AiProviderSettings[] = [{ id: "openai", label: "Fixture", configured: true, requiresApiKey: true, model: "fixture" }];
let root: Root; let container: HTMLDivElement; let list: ReturnType<typeof vi.fn>; let start: ReturnType<typeof vi.fn>; let settings: ReturnType<typeof vi.fn>; let selectedRect: DOMRect;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  list = vi.fn().mockResolvedValue(providers); start = vi.fn().mockResolvedValue(undefined); settings = vi.fn();
  Object.defineProperty(window, "reader", { configurable: true, value: {
    getArticleRewrite: vi.fn(async () => undefined),
    readEntry: vi.fn(async () => ({ kind: "article", article: { entryId: entry.id, url: entry.url, title: "Fixture", renderProfile: "standard", contentHtml: "<p>Fixture text to translate.</p>" } })),
    cancelEntryRead: vi.fn(async () => undefined), listAiProviders: list,
    onAiStream: vi.fn(() => () => undefined), startAiStream: start, cancelAiStream: vi.fn(async () => undefined)
  } });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 700));
  selectedRect = new DOMRect(50, 100, 180, 25);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(<ReaderPreferencesProvider><ReaderView favoriteUpdating={false} entry={entry} onUpdateEntry={async () => true} readerOnly={false} onToggleReaderOnly={() => undefined} onOpenSettings={settings} /></ReaderPreferencesProvider>));
});
afterEach(async () => { await act(async () => root.unmount()); getSelection()?.removeAllRanges(); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
async function selectText() {
  await act(async () => {
    const paragraph = container.querySelector(".article-body p")!;
    const range = document.createRange(); range.selectNodeContents(paragraph);
    Object.defineProperty(range, "getClientRects", { value: () => [selectedRect] });
    vi.spyOn(range, "cloneRange").mockReturnValue(range);
    getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
    paragraph.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
}
async function translate() {
  await selectText();
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>(".reader-selection-toolbar button")].find((button) => button.textContent === "翻译")!.click());
}
async function retry() { await act(async () => container.querySelector<HTMLButtonElement>(".ai-provider-feedback button")!.click()); }
it("recovers failed discovery and starts the original translation only once without article context", async () => {
  list.mockRejectedValueOnce(new Error("Synthetic discovery failure")); await translate();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Synthetic discovery failure");
  expect(container.querySelector(".selection-assistant-settings")).toBeNull(); expect(start).not.toHaveBeenCalled();
  await retry();
  expect(start).toHaveBeenCalledTimes(1);
  expect(start.mock.calls[0][0].request).toMatchObject({ provider: "openai", selection: { intent: "translate", text: "Fixture text to translate." } });
  expect(start.mock.calls[0][0].request.article).toBeUndefined();
  expect(container.querySelector(".ai-provider-feedback")).toBeNull();
});
it("distinguishes an empty discovery from successfully discovered unconfigured providers", async () => {
  list.mockResolvedValueOnce([]); await translate();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("没有可用的 AI 服务");
  list.mockResolvedValueOnce(providers.map((provider) => ({ ...provider, configured: false })));
  await retry();
  expect(container.querySelector(".ai-provider-feedback")).toBeNull();
  expect(container.querySelector(".selection-assistant-error")?.textContent).toContain("尚未配置");
  await act(async () => container.querySelector<HTMLButtonElement>(".selection-assistant-settings")!.click());
  expect(settings).toHaveBeenCalledTimes(1); expect(start).not.toHaveBeenCalled();
});
it("does not start translation when a retry completes after its card closes", async () => {
  list.mockRejectedValueOnce(new Error("Synthetic discovery failure")); await translate();
  let resolve!: (next: AiProviderSettings[]) => void;
  list.mockReturnValueOnce(new Promise<AiProviderSettings[]>((done) => { resolve = done; }));
  await retry();
  expect(container.querySelector('.ai-provider-feedback [role="status"]')?.textContent).toContain("正在读取");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="关闭所选文字回答"]')!.click());
  await act(async () => resolve(providers));
  expect(container.querySelector(".selection-assistant-card")).toBeNull(); expect(start).not.toHaveBeenCalled();
});

it("reanchors a retained selection after reflow without resending and still closes on reader scroll", async () => {
  await translate();
  const card = container.querySelector<HTMLElement>(".selection-assistant-card")!;
  const oldLeft = card.style.left;
  expect(start).toHaveBeenCalledTimes(1);
  expect(getSelection()?.rangeCount).toBe(0);
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 480, 500));
  await act(async () => { window.dispatchEvent(new Event("resize")); await new Promise(resolve => window.requestAnimationFrame(resolve)); });
  expect(card.style.left).not.toBe(oldLeft);
  expect(Number.parseFloat(card.style.left) + Number.parseFloat(card.style.width)).toBeLessThanOrEqual(464);
  expect(Number.parseFloat(card.style.top) + Number.parseFloat(card.style.maxHeight)).toBeLessThanOrEqual(484);
  const oldTop = card.style.top;
  selectedRect = new DOMRect(50, 40, 180, 25);
  await act(async () => { window.dispatchEvent(new Event("resize")); await new Promise(resolve => window.requestAnimationFrame(resolve)); });
  expect(card.style.top).not.toBe(oldTop);
  expect(start).toHaveBeenCalledTimes(1);
  const scroll = container.querySelector(".reader-scroll")!;
  scroll.scrollTop += 30;
  await act(async () => scroll.dispatchEvent(new Event("scroll")));
  expect(container.querySelector(".selection-assistant-card")).toBeNull();
  expect(start).toHaveBeenCalledTimes(1);
});


it("keeps the selection question draft during IME Escape and dismisses on a later ordinary Escape", async () => {
  const scroll = container.querySelector(".reader-scroll")!;
  scroll.scrollTop = 70;
  await selectText();
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>(".reader-selection-toolbar button")].find((button) => button.textContent === "提问")!.click());
  const input = container.querySelector<HTMLInputElement>(".reader-selection-toolbar input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "解释这段文字");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }));
  });
  // A previously scheduled scroll event reaches the renderer after focus.
  await act(async () => scroll.dispatchEvent(new Event("scroll")));
  expect(container.querySelector(".reader-selection-toolbar input")).toBe(input);
  expect(input.value).toBe("解释这段文字");
  expect(start).not.toHaveBeenCalled();
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  expect(container.querySelector(".reader-selection-toolbar")).toBeNull();
});
