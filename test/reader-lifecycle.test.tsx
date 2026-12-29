// @vitest-environment jsdom
import { ReaderPreferencesProvider } from "../src/renderer/reader-preferences-context";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReaderView } from "../src/renderer/reader-view";
import type { Entry, ReaderArticle } from "../src/shared/types";
import { MAX_AI_ARTICLE_RAW_TEXT_LENGTH } from "../src/shared/ai-input";
let root: Root;
let container: HTMLDivElement;
const card: Entry = { id: "one", sourceId: "source", url: "https://example.com/one", canonicalUrl: "https://example.com/one", title: "One", contentHash: "hash", read: false, favorite: false, createdAt: 1 };
const article: ReaderArticle = { entryId: card.id, renderProfile: "standard", title: "One", url: card.url, contentHtml: "<p>Loaded article content</p>" };
let update: ReturnType<typeof vi.fn>;
let read: ReturnType<typeof vi.fn>;
let cancelRead: ReturnType<typeof vi.fn>;
const activated = () => true;
async function render(entry = card, strict = false, consumeOpen = activated) {
  const view = <ReaderPreferencesProvider><ReaderView consumeOpen={consumeOpen} favoriteUpdating={false} entry={entry} onUpdateEntry={update} readerOnly={false} onToggleReaderOnly={() => undefined} onOpenSettings={() => undefined} /></ReaderPreferencesProvider>;
  await act(async () => root.render(strict ? <StrictMode>{view}</StrictMode> : view));
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  update = vi.fn(async () => true);
  read = vi.fn(async () => ({ kind: "article", article }));
  cancelRead = vi.fn(async () => undefined);
  Object.defineProperty(window, "reader", { configurable: true, value: { readEntry: read, cancelEntryRead: cancelRead } });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

describe("successful reading lifecycle", () => {
  it("keeps available metadata above the title without adding a missing author or date", async () => {
    read.mockResolvedValueOnce({ kind: "article", article: { ...article, author: "Author", publishedAt: Date.UTC(2026, 10, 15) } });
    await render();
    const byline = container.querySelector(".reader-article > header > .reader-byline");
    expect(byline?.firstElementChild?.textContent).toBe("已保存内容");
    expect(byline?.lastElementChild?.textContent).toMatch(/^Author · 2026/);
    expect(byline?.nextElementSibling?.textContent).toBe(article.title);
    await render({ ...card, id: "two" });
    expect(container.querySelector(".reader-byline")?.textContent).toBe("已保存内容");
  });

  it("keeps the committed excerpt visible while one opening request recovers its original", async () => {
    let resolve!: (result: unknown) => void;
    read.mockResolvedValueOnce({kind:"article",article:{...article,contentMode:"feed_excerpt",savedAt:1,contentHtml:"<p>Local opening</p>"}})
      .mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    await render();
    expect(container.textContent).toContain("Local opening");
    expect(container.querySelector(".reader-content-notice")?.textContent).toContain("节选");
    expect(container.querySelector(".reader-loading")).toBeNull();
    expect(read.mock.calls.at(-1)?.[2]).toBe("recover-excerpt");
    await render({...card, read:true});
    expect(read.mock.calls.filter(args => args[2] === "recover-excerpt")).toHaveLength(1);
    await act(async () => resolve({kind:"article",article}));
    expect(container.textContent).toContain("Loaded article content");
    expect(container.querySelector(".reader-content-notice")).toBeNull();
  });

  it("cancels an excerpt upgrade on selection change and ignores a late success", async () => {
    let resolve!: (result: unknown) => void;
    read.mockResolvedValueOnce({kind:"article",article:{...article,contentMode:"feed_excerpt",savedAt:1}})
      .mockImplementationOnce(() => new Promise(done => { resolve = done; }))
      .mockResolvedValueOnce({kind:"article",article:{...article,entryId:"two",contentHtml:"<p>Other article</p>"}});
    await render();
    const recoveryId = read.mock.calls[1][1];
    await render({...card,id:"two"});
    expect(cancelRead).toHaveBeenCalledWith(recoveryId);
    await act(async () => resolve({kind:"article",article}));
    expect(container.textContent).toContain("Other article");
    expect(container.textContent).not.toContain("Loaded article content");
  });

  it.each(["feed_body", "feed_summary", "feed_excerpt"])("offers one manual refresh for a retryable %s and labels only missing content", async (contentMode) => {
    read.mockResolvedValueOnce({ kind: "article", article: { ...article, contentMode, originalAction: "refresh" } });
    await render();
    const notice = container.querySelector(".reader-content-notice");
    if (contentMode === "feed_body") expect(notice).toBeNull();
    else expect(notice?.textContent).toContain(contentMode === "feed_excerpt" ? "节选" : "摘要");
    expect(container.textContent).not.toMatch(/Feed|自动读取|订阅|完整原文/);
    const parent = contentMode === "feed_body" ? container.querySelector(".reader-toolbar") : notice;
    const retry = parent?.querySelector<HTMLButtonElement>('[aria-label="重新读取原页"]');
    expect(retry).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => retry!.click());
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1][2]).toBe(true);
    expect(read.mock.calls[1][1]).not.toBe(read.mock.calls[0][1]);
    expect(container.querySelector(".reader-content-notice")).toBeNull();
    expect(container.querySelector('[aria-label="重新读取原页"]')).toBeNull();
    expect(container.textContent).toContain("Loaded article content");
  });

  it.each(["feed_body", "feed_summary", "feed_excerpt", "source_summary"])("keeps %s readable without a futile retry on a known denial", async contentMode => {
    const openExternal = vi.fn();
    Object.assign(window.reader, { openExternal });
    read.mockResolvedValueOnce({ kind: "article", article: { ...article, contentMode, originalAction: "external", savedAt: 1 } });
    await render();
    expect(container.querySelector(".article-body")?.textContent).toContain("Loaded article content");
    expect(container.querySelector('[aria-label="重新读取原页"]')).toBeNull();
    const notice = container.querySelector(".reader-content-notice");
    if (contentMode === "feed_body") expect(notice).toBeNull();
    else expect(notice?.textContent).toMatch(/节选|摘要/);
    expect(container.textContent).not.toMatch(/Feed|robots|403|拒绝/);
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="在浏览器中打开原文"]')!.click());
    expect(openExternal).toHaveBeenCalledWith(card.url);
  });

  it("lets a manual refresh finish after the opening check found no newer content", async () => {
    let finish!: (value: unknown) => void;
    read.mockResolvedValueOnce({ kind: "article", article: { ...article, contentMode: "feed_excerpt", originalAction: "refresh", savedAt: 1 } })
      .mockResolvedValueOnce({ kind: "unchanged", originalAction: "refresh" })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await render();
    const retry = container.querySelector<HTMLButtonElement>(".reader-content-notice button")!;
    await act(async () => retry.click());
    expect(read.mock.calls.map(args => args[2])).toEqual([false, "recover-excerpt", true]);
    expect(cancelRead).not.toHaveBeenCalledWith(read.mock.calls[2][1]);
    expect(retry.disabled).toBe(true);
    await act(async () => finish({ kind: "article", article }));
    expect(container.querySelector(".reader-content-notice")).toBeNull();
  });

  it("keeps the same body during an explicit refresh, including failure and late results", async () => {
    let fail!: (reason: Error) => void, finish!: (value: unknown) => void;
    read.mockResolvedValueOnce({ kind: "article", article: { ...article, contentMode: "feed_body", originalAction: "refresh" } })
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ kind: "article", article: { ...article, entryId: "two", contentHtml: "<p>Next article</p>" } });
    await render();
    const body = container.querySelector(".article-body");
    const retry = container.querySelector<HTMLButtonElement>('[aria-label="重新读取原页"]')!;
    await act(async () => retry.click());
    expect(retry.disabled).toBe(true);
    await act(async () => retry.click());
    expect(read).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".article-body")).toBe(body);
    await act(async () => fail(new Error("sensitive network details")));
    expect(container.querySelector(".article-body")).toBe(body);
    expect(container.textContent).not.toContain("sensitive");
    expect(retry.disabled).toBe(false);
    await act(async () => retry.click());
    await render({ ...card, id: "two" });
    expect(cancelRead).toHaveBeenCalledWith(read.mock.calls[2][1]);
    await act(async () => finish({ kind: "article", article }));
    expect(container.querySelector(".article-body")?.textContent).toBe("Next article");
  });

  it("returns to the reader automatically when opening succeeds and keeps local content after a refusal", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const originalPage = vi.fn(async (_action: string): Promise<ReaderArticle | "interaction" | undefined> => undefined);
    Object.assign(window.reader, { originalPage });
    read.mockResolvedValueOnce({ kind: "article", article: { ...article, contentMode: "feed_excerpt",
      originalAction: "inline", contentHtml: "<p>Retained opening</p>" } });
    await render();
    const click = (selector: string) => act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
    await click(".reader-content-notice button");
    expect(originalPage.mock.calls.map(args => args[0])).toEqual(["open", "close"]);
    expect(originalPage).toHaveBeenCalledWith("open", card.id, expect.any(String), expect.any(Object));
    expect(container.querySelector(".inline-original")).toBeNull();
    expect(container.textContent).toContain("已保留本地内容");
    expect(container.querySelector(".reader-scroll")?.hasAttribute("hidden")).toBe(false);
    originalPage.mockResolvedValueOnce("interaction");
    await click(".reader-content-notice button");
    expect(container.querySelector(".inline-original")?.getAttribute("aria-hidden")).toBe("false");
    expect(container.querySelector(".reader-scroll")?.hasAttribute("hidden")).toBe(true);
    expect(container.querySelector(".inline-original .primary-action")).toBeNull();
    await click(".inline-original .action-button");
    expect(container.textContent).toContain("Retained opening");
    expect(container.querySelector(".reader-scroll")?.hasAttribute("hidden")).toBe(false);
    originalPage.mockResolvedValueOnce(article);
    await click(".reader-content-notice button");
    expect(originalPage.mock.calls.map(args => args[0])).toEqual(["open", "close", "open", "close", "open", "close"]);
    expect(container.textContent).toContain("Loaded article content");
    expect(container.querySelector(".inline-original")).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("upgrades a stored summary automatically without showing the original page", async () => {
    const originalPage = vi.fn();
    Object.assign(window.reader, {originalPage});
    let finish!: (result: unknown) => void;
    read.mockResolvedValueOnce({kind:"article", article:{...article, contentMode:"feed_summary",
      originalAction: "inline", contentHtml:"<p>Offline summary</p>"}})
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await render();
    expect(container.textContent).toContain("Offline summary");
    expect(container.querySelector<HTMLButtonElement>(".reader-content-notice button")?.disabled).toBe(true);
    await act(async () => finish({kind:"article",article}));
    expect(container.textContent).toContain("Loaded article content");
    expect(container.querySelector(".reader-content-notice")).toBeNull();
    expect(originalPage).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each(["feed_excerpt", "feed_summary"])("opens a previously refused %s from one card activation, including StrictMode", async contentMode => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const originalPage = vi.fn(async (action: string) => action === "open" ? article : undefined);
    Object.assign(window.reader, { originalPage });
    read.mockImplementation(async (_id, _request, mode) => mode === "open-excerpt" ? {kind:"open-original"} :
      { kind: "article", article: {...article, contentMode, savedAt:1, originalAction: "inline"} });
    await render(card, true);
    expect(read.mock.calls.filter(args => args[2] === "open-excerpt")).toHaveLength(1);
    expect(read.mock.calls.some(args => args[2] === "recover-excerpt")).toBe(false);
    expect(originalPage.mock.calls.map(args => args[0])).toEqual(["open", "close"]);
    expect(container.querySelector(".reader-content-notice")).toBeNull();
    expect(container.textContent).toContain("Loaded article content");
  });

  it("does not open the original on a passive restoration or a later metadata refresh", async () => {
    const originalPage = vi.fn();
    Object.assign(window.reader, {originalPage});
    read.mockResolvedValue({kind:"article",article:{...article,contentMode:"feed_excerpt",savedAt:1,originalAction: "inline"}});
    await render(card, false, () => false);
    await render({...card, read:true});
    expect(read).toHaveBeenCalledTimes(1);
    expect(originalPage).not.toHaveBeenCalled();
    expect(container.querySelector(".reader-content-notice")).not.toBeNull();
  });

  it("keeps the excerpt visible until a direct import succeeds, without showing web controls", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    let finish!: (article: ReaderArticle) => void;
    const originalPage = vi.fn(async (action: string) => action === "open" ? new Promise<ReaderArticle>(resolve => { finish = resolve; }) : undefined);
    Object.assign(window.reader, { originalPage });
    read.mockResolvedValueOnce({kind:"article", article:{...article, contentMode:"feed_excerpt", savedAt:1,
      originalAction: "inline", contentHtml:"<p>Retained excerpt</p>"}}).mockResolvedValueOnce({kind:"open-original"});
    await render();
    expect(container.querySelector(".reader-scroll")?.hasAttribute("hidden")).toBe(false);
    expect(container.querySelector(".article-body")?.textContent).toContain("Retained excerpt");
    expect(container.querySelector(".inline-original")?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector(".inline-original")?.hasAttribute("inert")).toBe(true);
    expect(container.querySelector<HTMLButtonElement>(".reader-content-notice button")?.disabled).toBe(true);
    await act(async () => finish(article));
    expect(container.querySelector(".inline-original")).toBeNull();
    expect(container.querySelector(".article-body")?.textContent).toContain("Loaded article content");
    expect(originalPage.mock.calls.map(args => args[0])).toEqual(["open","close"]);
  });

  it("closes the isolated page on selection change and ignores a late save", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    let finish!: (article: ReaderArticle) => void;
    const originalPage = vi.fn(async (action: string) => action === "open" ? new Promise<ReaderArticle>(resolve => { finish = resolve; }) : undefined);
    Object.assign(window.reader, { originalPage });
    read.mockResolvedValueOnce({ kind: "article", article: { ...article, contentMode: "feed_summary", originalAction: "inline" } })
      .mockResolvedValueOnce({kind: "open-original"})
      .mockResolvedValueOnce({ kind: "article", article: { ...article, entryId: "two", contentHtml: "<p>Second entry</p>" } });
    await render();
    await render({ ...card, id: "two" });
    expect(originalPage).toHaveBeenLastCalledWith("close", card.id, expect.any(String));
    await act(async () => finish(article));
    expect(container.textContent).toContain("Second entry");
    expect(container.textContent).not.toContain("Loaded article content");
  });

  it("labels a saved source summary without technical details or a refresh action", async () => {
    read.mockResolvedValue({ kind: "article", article: { ...article, contentMode: "source_summary", contentHtml: "<p>知乎动态摘要</p>" } });
    await render();
    const notice = container.querySelector(".reader-content-notice");
    expect(notice?.textContent).toContain("摘要");
    expect(notice?.textContent).not.toMatch(/Feed|拒绝|知乎/);
    expect(notice?.querySelector("button")).toBeNull();
  });

  it("cancels pending extraction when another entry replaces the view", async () => {
    read.mockImplementationOnce(() => new Promise(() => undefined));
    await render(); await render({ ...card, id: "two" });
    expect(cancelRead).toHaveBeenCalledTimes(1);
    expect(cancelRead).toHaveBeenCalledWith(read.mock.calls[0][1]);
  });
  it("cancels pending extraction when the reader unmounts", async () => {
    read.mockImplementationOnce(() => new Promise(() => undefined));
    await render(); await act(async () => root.render(null));
    expect(cancelRead).toHaveBeenCalledTimes(1);
  });
  it("keeps a replacement alive through StrictMode cleanup and a late old result", async () => {
    let first!: (value: unknown) => void, second!: (value: unknown) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => { first = resolve; })).mockImplementationOnce(() => new Promise((resolve) => { second = resolve; }));
    await render(card, true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(cancelRead).toHaveBeenCalledExactlyOnceWith(read.mock.calls[0][1]);
    expect(read.mock.calls[1][1]).not.toBe(read.mock.calls[0][1]);
    await act(async () => first({ kind: "article", article: { ...article, title: "stale" } }));
    expect(update).not.toHaveBeenCalled();
    await act(async () => second({ kind: "article", article }));
    expect(update).toHaveBeenCalledTimes(1);
    await act(async () => root.render(null));
    expect(cancelRead).toHaveBeenCalledTimes(1);
  });
  it("cancels a pending language read on entry change and ignores a late failure", async () => {
    read.mockResolvedValue({ kind: "article", article: { ...article, languageVariants: [
      { language: "en", label: "English", url: card.url }, { language: "zh", label: "中文", url: "https://example.com/zh" }
    ] } });
    let fail!: (reason: Error) => void;
    const language = vi.fn(() => new Promise<ReaderArticle>((_resolve, reject) => { fail = reject; }));
    window.reader.readEntryLanguageVariant = language;
    await render();
    await act(async () => Array.from(container.querySelectorAll<HTMLButtonElement>(".reader-language-switcher button")).find((button) => button.textContent === "中文")!.click());
    await render({ ...card, id: "two" });
    expect(cancelRead).toHaveBeenCalledExactlyOnceWith(language.mock.calls[0][2]);
    await act(async () => fail(new Error("stale language error")));
    expect(container.textContent).not.toContain("stale language error");
  });
  it("does not surface a rejected cancellation IPC as a new reader error", async () => {
    read.mockImplementationOnce(() => new Promise(() => undefined));
    cancelRead.mockRejectedValue(new Error("cancel bridge closing"));
    await render(); await render({ ...card, id: "two" });
    expect(container.textContent).not.toContain("cancel bridge closing");
  });
  it("does not show an error, restricted-view fallback, or reading state for a current cancelled read", async () => {
    read.mockResolvedValue({ kind: "cancelled" });
    await render();
    expect(container.querySelector(".reader-loading")).toBeNull();
    expect(container.querySelector(".reader-article")).toBeNull();
    expect(container.querySelector(".reader-failure")).toBeNull();
    expect(container.querySelector(".reader-embedded")).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });
  it.each(["failure", "embedded"])("leaves %s attempts unread", async (mode) => {
    if (mode === "failure") read.mockRejectedValue(new Error("offline"));
    else read.mockResolvedValue({ kind: "embedded" });
    await render();
    expect(container.querySelector(".reader-article")).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });
  it("marks once after committing content and respects a subsequent manual unread state", async () => {
    update.mockImplementation(async () => { expect(container.querySelector(".reader-article")).not.toBeNull(); return true; });
    await render();
    expect(update).toHaveBeenCalledExactlyOnceWith(card, "read", true);
    await render({ ...card, read: true });
    await render({ ...card, read: false });
    expect(update).toHaveBeenCalledTimes(1);
  });
  it("discards a delayed article after switching entries", async () => {
    let release!: (value: unknown) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await render();
    const next = { ...card, id: "two", title: "Two" };
    await render(next);
    await act(async () => release({ kind: "article", article: { ...article, title: "stale" } }));
    expect(update).toHaveBeenCalledExactlyOnceWith(next, "read", true);
    expect(container.textContent).not.toContain("stale");
  });
});

it("does not replace the current language or show an error when its read is cancelled", async () => {
  const variants = [
    { language: "en", label: "English", url: card.url },
    { language: "zh", label: "中文", url: "https://example.com/zh" }
  ];
  read.mockResolvedValue({ kind: "article", article: { ...article, languageVariants: variants } });
  const language = vi.fn(async () => ({ kind: "cancelled" }));
  window.reader.readEntryLanguageVariant = language;
  await render();
  const readsBeforeSwitch = update.mock.calls.length;
  await act(async () => Array.from(container.querySelectorAll<HTMLButtonElement>(".reader-language-switcher button")).find((button) => button.textContent === "中文")!.click());
  expect(container.textContent).toContain("Loaded article content");
  expect(container.querySelector(".reader-language-error")).toBeNull();
  expect(update).toHaveBeenCalledTimes(readsBeforeSwitch);
});


it("switches between same-URL bodies with only the selected language pressed", async () => {
  const versions = ["zh", "en"].map(language => ({ url: card.url, language, inlineLanguage: language, label: language === "zh" ? "中文" : "English" }));
  read.mockResolvedValue({ kind: "article", article: { ...article, activeLanguage: "zh", languageVariants: versions } });
  const language = vi.fn(async (_id, _url, _request, inlineLanguage) => ({ kind: "article" as const, article: { ...article, activeLanguage: inlineLanguage, languageVariants: versions, contentHtml: "<p>Switched translation</p>" } }));
  window.reader.readEntryLanguageVariant = language;
  await render();
  const buttons = () => [...container.querySelectorAll<HTMLButtonElement>(".reader-language-switcher button")];
  expect(buttons().map(button => button.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
  await act(async () => buttons()[1].click());
  expect(language).toHaveBeenCalledWith(card.id, card.url, expect.any(String), "en");
  expect(buttons().map(button => button.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
  expect(container.textContent).toContain("Switched translation");
  await act(async () => buttons()[0].click());
  expect(language).toHaveBeenLastCalledWith(card.id, card.url, expect.any(String), "zh");
});

it("shows a sole English alternative while hiding all other languages", async () => {
  read.mockResolvedValue({ kind: "article", article: { ...article, activeLanguage: "fr", languageVariants: [
    { url: card.url, language: "fr", label: "Français" },
    { url: "https://example.com/en", language: "en", label: "English" },
    { url: "https://example.com/ja", language: "ja", label: "日本語" }
  ] } });
  const language = vi.fn(async () => ({ kind: "article" as const, article: { ...article, url: "https://example.com/en", activeLanguage: "en" } }));
  window.reader.readEntryLanguageVariant = language;
  await render();
  const buttons = container.querySelectorAll<HTMLButtonElement>(".reader-language-switcher button");
  expect(buttons).toHaveLength(1); expect(buttons[0].textContent).toBe("English");
  await act(async () => buttons[0].click());
  expect(language).toHaveBeenCalledWith(card.id, "https://example.com/en", expect.any(String), undefined);
});

// 19cb351, ce8269f — both saved formats, with and without an original, including a split raw boundary.
it.each([false, true].flatMap(offline => [false, true].map(structured => ({ offline, structured }))))(
  "uses the active rewrite for AI (offline=$offline, structured=$structured)", async ({ offline, structured }) => {
  if (offline) read.mockRejectedValue(new Error("offline"));
  const text = "中文改写内容，与原文区分。";
  const content = { version: 1, provenance: "rewrite", children: [
    { type: "text", id: "N1", text: text.padEnd(MAX_AI_ARTICLE_RAW_TEXT_LENGTH - 1) },
    { type: "text", id: "N2", text: "🧪" }
  ] };
  const result = { ...(structured ? { content } : { markdown: text }), sourceTitle: "One", sourceUrl: card.url };
  Object.assign(window.reader, {
    getArticleRewrite: vi.fn().mockResolvedValue({entryId:card.id,status:"complete",result}),
    listAiProviders: vi.fn().mockResolvedValue([{id:"deepseek",label:"DeepSeek",configured:true,model:"test"}]),
    onAiStream: vi.fn(() => () => undefined),
    startAiStream: vi.fn().mockResolvedValue(undefined),
    cancelAiStream: vi.fn().mockResolvedValue(undefined)
  });
  Element.prototype.scrollTo = vi.fn();
  await render();
  await act(async () => container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1].click());
  expect(container.querySelector<HTMLButtonElement>('.ai-toggle')!.disabled).toBe(false);
  await act(async () => container.querySelector<HTMLButtonElement>('.ai-toggle')!.click());
  await act(async () => {
    const input=container.querySelector<HTMLTextAreaElement>('#ai-question')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!.call(input,"解释这篇文章");
    input.dispatchEvent(new Event("input",{bubbles:true}));
  });
  await act(async () => container.querySelector('form.ai-question')!.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true})));
  expect(window.reader.startAiStream).toHaveBeenCalledWith(expect.objectContaining({request:expect.objectContaining({article:expect.objectContaining({text})})}));
  await act(async () => container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[0].click());
  expect(container.querySelector('.reader-ai-panel')).toBeNull();
  expect(window.reader.cancelAiStream).toHaveBeenCalledTimes(1);
});

it("restores the selected local inline language after releasing a hidden original",async()=>{
 const variants=[{language:"en" as const,label:"English",url:card.url,inlineLanguage:"en"},{language:"zh" as const,label:"中文",url:card.url,inlineLanguage:"zh"}];
 read.mockResolvedValue({kind:"article",article:{...article,activeLanguage:"en",languageVariants:variants,contentHtml:"<p>Original English</p>"}});
 const language=vi.fn().mockResolvedValue({kind:"article",article:{...article,activeLanguage:"zh",languageVariants:variants,contentHtml:"<p>恢复的中文版本</p>"}});
 Object.assign(window.reader,{readEntryLanguageVariant:language,getArticleRewrite:vi.fn().mockResolvedValue({entryId:card.id,status:"complete",result:{sourceTitle:"Rewrite",sourceUrl:card.url,markdown:"已保存改写"}})});
 await render();
 await act(async()=>Array.from(container.querySelectorAll<HTMLButtonElement>(".reader-language-switcher button")).find(button=>button.textContent==="中文")!.click());
 await act(async()=>container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1].click());
 expect(container.textContent).toContain('已保存改写');
 await act(async()=>container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[0].click());
 expect(language).toHaveBeenCalledTimes(2);expect(language).toHaveBeenCalledWith(card.id,card.url,expect.any(String),'zh');expect(container.textContent).toContain('恢复的中文版本');
 expect(read).toHaveBeenCalledTimes(1);
});
it("returns to the base local snapshot rather than requesting its declared current-language page",async()=>{
 read.mockResolvedValue({kind:'article',article:{...article,activeLanguage:'en',languageVariants:[{language:'en',label:'English',url:card.url,inlineLanguage:'en'}]}});
 const language=vi.fn();Object.assign(window.reader,{readEntryLanguageVariant:language,getArticleRewrite:vi.fn().mockResolvedValue({entryId:card.id,status:'complete',result:{sourceTitle:'Rewrite',sourceUrl:card.url,markdown:'Chinese'}})});
 await render();await act(async()=>container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1].click());
 await act(async()=>container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[0].click());
 expect(read).toHaveBeenCalledTimes(2);expect(language).not.toHaveBeenCalled();expect(container.textContent).toContain('Loaded article content');
});
it("does not restore another entry's suspended body or selected language after entry change",async()=>{
 Object.assign(window.reader,{getArticleRewrite:vi.fn().mockResolvedValue({entryId:card.id,status:'complete',result:{sourceTitle:'Rewrite',sourceUrl:card.url,markdown:'Chinese'}})});
 await render();await act(async()=>container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1].click());
 read.mockResolvedValue({kind:'article',article:{...article,entryId:'two',title:'Two',contentHtml:'<p>Second article</p>'}});
 await render({...card,id:'two'});expect(read).toHaveBeenCalledTimes(2);expect(container.textContent).toContain('Second article');
});
