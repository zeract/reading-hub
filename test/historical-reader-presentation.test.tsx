// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { articleDocumentFromHtml } from "../src/main/article-document";
import { ReaderPreferencesProvider, useReaderPreferences } from "../src/renderer/reader-preferences-context";
import { READER_PREFERENCES_KEY } from "../src/renderer/reader-preferences";
import { ReaderView } from "../src/renderer/reader-view";
import { readerImageUrl, releaseReaderImage, retainReaderImage } from "../src/renderer/reader-image-resource";
import type { Entry, ReaderArticle } from "../src/shared/types";
import { blobUrls, imageResource } from "./reader-image-fixture";

let root: Root, host: HTMLDivElement;
let read: ReturnType<typeof vi.fn>, originalPage: ReturnType<typeof vi.fn>, load: ReturnType<typeof vi.fn>;
const url = "https://publisher.example/post";
const article = (id: string, body: string): ReaderArticle => ({
  entryId: id, title: id, url, renderProfile: "standard", contentHtml: "", document: articleDocumentFromHtml(body)
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  read = vi.fn();
  originalPage = vi.fn();
  load = vi.fn();
  vi.stubGlobal("reader", {
    readEntry: read, originalPage, loadArticleImage: load,
    cancelEntryRead: vi.fn(async () => {}), cancelArticleImage: vi.fn(async () => {})
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function display(id: string, activated: boolean, favorite = false) {
  const entry = {id, url, title: id, read: true, favorite} as Entry;
  await act(async () => root.render(
    <StrictMode><ReaderPreferencesProvider><ReaderView entry={entry} consumeOpen={() => activated}
      favoriteUpdating={false} onUpdateEntry={async () => true} readerOnly={false}
      onToggleReaderOnly={() => {}} onOpenSettings={() => {}} /></ReaderPreferencesProvider></StrictMode>
  ));
}

// b827b9d 81ee7e0 aaea96b
it("only navigates on an eligible activation, keeping the local body until a matching import succeeds", async () => {
  for (const contentMode of ["feed_excerpt", "feed_summary"] as const) {
    for (const activated of [true, false]) {
      for (const outcome of ["saved", "refused", "switched"]) {
        const id = [contentMode, activated, outcome].join("-");
        const local = {...article(id, "<p>Local</p>"), contentMode, savedAt: 1, originalAction: "inline"};
        const opened = Promise.withResolvers<ReaderArticle | undefined>();
        originalPage.mockClear().mockImplementation(async action => action === "open" ? opened.promise : undefined);
        read.mockImplementation(async (key, _, intent) => intent === "open-excerpt" ? {kind: "open-original"} :
          {kind: "article", article: key === id ? local : article(key, "<p>Next</p>")});
        await display(id, activated);
        await display(id, false, true);
        expect(originalPage.mock.calls.map(([action]) => action)).toEqual(activated ? ["open"] : []);
        expect(host.querySelector(".article-body")?.textContent).toBe("Local");
        expect(host.querySelector(".reader-content-notice")?.textContent).toContain(contentMode === "feed_excerpt" ? "节选" : "摘要");
        expect(host.querySelector(".reader-scroll[hidden]")).toBeNull();
        if (activated) expect(host.querySelector(".inline-original[inert]")).toBeTruthy();
        if (outcome === "switched") await display("next", false);
        await act(async () => opened.resolve(outcome === "refused" ? undefined : article(id, "<p>Imported</p>")));
        const expected = outcome === "switched" ? "Next" : activated && outcome === "saved" ? "Imported" : "Local";
        expect(host.querySelector(".article-body")?.textContent).toBe(expected);
        expect(host.querySelector(".inline-original")).toBeNull();
        expect(originalPage.mock.calls.map(([action]) => action)).toEqual(activated ? ["open", "close"] : []);
      }
    }
  }
});

// 6adeb99 4167904 344f3bc c3321d3
it("retains both repeated figures across layout replay and ignores superseded loads in any completion order", async () => {
  const urls = blobUrls();
  const image = (id: string) => `<img src="https://publisher.example/${id}.png">`;
  read.mockImplementation(async id => ({kind: "article", article: article(id, image(id) + "<p>Again</p>" + image(id))}));
  for (const reverse of [true, false]) {
    for (const lateFailure of [true, false]) {
      const id = [reverse, lateFailure].join("-");
      const defer = () => Promise.withResolvers<ReturnType<typeof imageResource>>();
      const requests: ReturnType<typeof defer>[] = [];
      load.mockClear().mockImplementation(() => {
        const request = defer();
        requests.push(request);
        return request.promise;
      });
      await display(id, false);
      await display(id + "-new", false);
      const ids = [id, id, id + "-new", id + "-new"];
      expect(load.mock.calls.map(([key, src]) => [key, src])).toEqual(ids.map(key => [key, `https://publisher.example/${key}.png`]));
      const figures = () => Array.from(host.querySelectorAll<HTMLImageElement>(".article-body img"));
      const before = figures();
      expect(before).toHaveLength(2);
      await display(id + "-new", false, true);
      for (const n of reverse ? [3, 2, 1, 0] : [0, 1, 2, 3]) {
        await act(async () => {
          if (n < 2 && lateFailure) requests[n].reject(new Error("old"));
          else requests[n].resolve(imageResource());
        });
      }
      expect(figures()[0]).toBe(before[0]);
      expect(figures()[1]).toBe(before[1]);
      expect(figures().every(image => image.src.startsWith("blob:"))).toBe(true);
      expect(urls.create.mock.calls.length - urls.revoke.mock.calls.length).toBe(2);
    }
  }
  await act(async () => root.render(null));
  expect(urls.revoke.mock.calls).toHaveLength(urls.create.mock.calls.length);
});

// 344f3bc
it("revokes a shared image once at the final release for every insertion position of the article release", () => {
  const {revoke} = blobUrls();
  for (let leases = 0; leases <= 5; leases++) {
    for (let position = 0; position <= leases; position++) {
      const src = readerImageUrl(imageResource());
      const releases = Array.from({length: leases}, () => {
        const close = retainReaderImage(src);
        return () => { close(); close(); };
      });
      releases.splice(position, 0, () => releaseReaderImage(src));
      revoke.mockClear();
      for (const [index, release] of releases.entries()) {
        release();
        expect(revoke.mock.calls).toEqual(index === leases ? [[src]] : []);
      }
    }
  }
});

// 19cb351 1d20dae 48c976c
it("keeps one keyboard-selected body and consistent toolbar state across version changes", async () => {
  const original = article("card", "<p>Original</p>");
  const generate = vi.fn();
  read.mockResolvedValue({kind: "article", article: original});
  Object.assign(window.reader, {
    generateArticleRewrite: generate,
    getArticleRewrite: async () => ({entryId: "card", status: "complete", result: {
      sourceTitle: "Fixture", sourceUrl: url, content: articleDocumentFromHtml("<p>中文</p>", "rewrite")
    }})
  });
  await display("card", false);
  const tabs = host.querySelectorAll<HTMLButtonElement>(".reader-version-tabs [role=tab]");
  let rewrite = false;
  for (const first of ["Home", "End"]) {
    for (const second of ["ArrowLeft", "ArrowRight", "Home", "End"]) {
      for (const key of [first, second]) {
        await act(async () => { tabs[Number(rewrite)].dispatchEvent(new KeyboardEvent("keydown", {key, bubbles: true})); });
        rewrite = key === "End" || (key !== "Home" && !rewrite);
        expect(document.activeElement).toBe(tabs[Number(rewrite)]);
        expect(host.querySelectorAll(".reader-version-tabs [aria-selected=true]")).toHaveLength(1);
        expect(host.querySelector(".article-body")?.textContent).toBe(rewrite ? "中文" : "Original");
        expect(host.querySelector(".reader-rewritten button, .reader-toolbar select, .reader-toolbar input")).toBeNull();
        expect(host.querySelector<HTMLButtonElement>(".reader-toolbar .ai-toggle")?.disabled).toBe(false);
      }
    }
  }
  expect(generate).not.toHaveBeenCalled();
});

// e24ee5d
it("preserves user changes across persistence failures and retries the latest preference", async () => {
  let state!: ReturnType<typeof useReaderPreferences>;
  function Consumer() { state = useReaderPreferences(); return null; }
  const storage = new Map<string, string>();
  const write = vi.fn((key: string, value: string) => storage.set(key, value));
  vi.spyOn(window, "localStorage", "get").mockReturnValue({getItem: (key: string) => storage.get(key), setItem: write} as unknown as Storage);
  await act(async () => root.render(<ReaderPreferencesProvider><Consumer /></ReaderPreferencesProvider>));
  let scale = 100;
  for (let mask = 0; mask < 16; ++mask) {
    for (let bit = 0; bit < 4; bit++) {
      const direction = mask & (1 << bit) ? 1 : -1;
      write.mockImplementation(() => { throw new Error("Unavailable"); });
      await act(async () => { state.adjustFont(direction * .05); state.setPreset(bit % 2 ? "reading" : "compact"); });
      scale = Math.max(85, Math.min(125, scale + direction * 5));
      expect(state.preferences.fontScale).toBe(scale / 100);
      expect(state.saveFailed).toBe(true);
      write.mockImplementation((key, value) => storage.set(key, value));
      await act(async () => state.retrySave());
      expect(state.saveFailed).toBe(false);
      expect(JSON.parse(storage.get(READER_PREFERENCES_KEY)!)).toEqual(state.preferences);
    }
  }
});
