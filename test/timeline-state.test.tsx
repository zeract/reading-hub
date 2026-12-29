// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Timeline, SourceSidebar } from "../src/renderer/library-pane";
import type { Entry, Source } from "../src/shared/types";

let root: Root;
let container: HTMLDivElement;
let props: ComponentProps<typeof Timeline>;
const entries = [
  { id: "first", title: "First", read: false, favorite: true },
  { id: "second", title: "Second", read: true, favorite: false }
].map((entry) => ({ ...entry, sourceId: "source", url: `https://example.com/${entry.id}`, canonicalUrl: `https://example.com/${entry.id}`, contentHash: entry.id, createdAt: 1 })) satisfies Entry[];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  props = { loadingEntries: false, loadFailed: false, onReload: vi.fn(), onAddSource: vi.fn(), libraryView: "all", entrySearch: "", entries,
    hasMoreEntries: true, loadingMoreEntries: false, sourceById: new Map(), busy: false,
    onClearNotice: vi.fn(), onEntrySearchChange: vi.fn(), onUpdateEntry: vi.fn(async () => true), isEntryUpdating: () => false,
    onOpenEntry: vi.fn(), onDismissEntry: vi.fn(async () => undefined), onLoadMore: vi.fn() };
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
async function render(update: Partial<typeof props> = {}) { await act(async () => root.render(<Timeline {...props} {...update} />)); }


// ccaafc0 — read and favorite are independent states.
it.each([false, true])("labels read transitions with favorite inversion %s", async (invert) => {
  const items = entries.map(entry => ({ ...entry, favorite: invert ? !entry.favorite : entry.favorite }));
  await render({ entries: items });
  const cards = [...container.querySelectorAll(".entry-card")];
  for (const [index, card] of cards.entries()) {
    const read = [...card.querySelectorAll<HTMLButtonElement>(".entry-actions button")].find((button) => button.textContent?.startsWith("标为"))!;
    const favorite = card.querySelector<HTMLButtonElement>('[aria-label="收藏"]')!;
    expect(read.textContent).toBe(items[index].read ? "标为未读" : "标为已读");
    expect(card.querySelector(".entry-main")?.nextElementSibling).toBe(favorite);
    expect(favorite.getAttribute("aria-pressed")).toBe(String(items[index].favorite));
    expect(favorite.title).toBe(items[index].favorite ? "取消收藏" : "收藏");
    await act(async () => { read.click(); favorite.click(); });
    expect(props.onUpdateEntry).toHaveBeenCalledWith(items[index], "read", !items[index].read);
    expect(props.onUpdateEntry).toHaveBeenCalledWith(items[index], "favorite", !items[index].favorite);
    expect(props.onOpenEntry).not.toHaveBeenCalled();
  }
});

it("disables only the pending card field while keeping reading available", async () => {
  await render({ isEntryUpdating: (id, field) => id === "first" && field === "favorite" });
  const favorites = [...container.querySelectorAll<HTMLButtonElement>('.entry-card > [aria-label="收藏"]')];
  expect(favorites.map((button) => button.disabled)).toEqual([true, false]);
  await act(async () => favorites[0].click());
  expect(props.onUpdateEntry).not.toHaveBeenCalled();
  const open = container.querySelector<HTMLButtonElement>(".entry-actions button")!;
  await act(async () => open.click());
  expect(props.onOpenEntry).toHaveBeenCalledWith(entries[0]);
});

it("blocks duplicate deletion while the card is busy and routes the committed action", async () => {
  await render({ busy: true });
  await act(async () => container.querySelector<HTMLButtonElement>(".delete-entry")!.click());
  expect(props.onDismissEntry).not.toHaveBeenCalled();
  await render();
  await act(async () => container.querySelector<HTMLButtonElement>(".delete-entry")!.click());
  expect(props.onDismissEntry).toHaveBeenCalledExactlyOnceWith(entries[0]);
  expect(container.querySelector(".restore-entry")).toBeNull();
});

it.each(["unread", "favorite"] as const)("counts only visible cards after a committed %s change", async (libraryView) => {
  await render({ libraryView });
  expect(container.querySelectorAll(".entry-card")).toHaveLength(1);
  expect(container.querySelector(".count")?.textContent).toBe("1+ 篇内容");
  expect(container.querySelector(".entry-load-more p")?.textContent).toBe("已显示 1 篇内容");
  await render({ libraryView, hasMoreEntries: false, entrySearch: "First" });
  expect(container.querySelector(".count")?.textContent).toBe("1 篇匹配");
});

it("keeps the next-page action without claiming all matching content is absent", async () => {
  await render({ libraryView: "favorite", entries: [entries[1]] });
  expect(container.querySelector(".count")?.textContent).toBe("0+ 篇内容");
  expect(container.querySelector(".empty-state h2")?.textContent).toBe("还有内容尚未载入");
  expect(container.textContent).not.toContain("还没有收藏文章");
  await act(async () => container.querySelector<HTMLButtonElement>(".entry-load-more button")!.click());
  expect(props.onLoadMore).toHaveBeenCalledOnce();
});

it("disables pagination during a full refresh and re-enables it when ready", async () => {
  await render({ loadingEntries: true });
  const button = container.querySelector<HTMLButtonElement>(".entry-load-more button")!;
  expect(button.disabled).toBe(true);
  await act(async () => button.click()); expect(props.onLoadMore).not.toHaveBeenCalled();
  await render();
  await act(async () => button.click()); expect(props.onLoadMore).toHaveBeenCalledOnce();
});

it("keeps page retry feedback separate from the current undo notice", async () => {
  const undo = vi.fn();
  const paginationError = '<img src="invalid" onerror="alert(1)">';
  await render({ paginationError, notice: "已删除文章", onUndo: undo });
  const error = container.querySelector<HTMLElement>(".entry-pagination-error")!;
  expect(error.textContent).toBe(`暂时无法加载更多：${paginationError}`);
  expect(error.getAttribute("role")).toBe("alert");
  expect(error.tabIndex).toBe(0);
  expect(error.querySelector("img")).toBeNull();
  const retry = container.querySelector<HTMLButtonElement>(".entry-load-more button")!;
  expect(retry.textContent).toBe("重试加载");
  await act(async () => retry.click()); expect(props.onLoadMore).toHaveBeenCalledOnce();
  await act(async () => container.querySelector<HTMLButtonElement>(".notice-actions button")!.click());
  expect(undo).toHaveBeenCalledOnce();
  await render({ paginationError, loadingMoreEntries: true });
  expect(retry.disabled).toBe(true); expect(retry.textContent).toBe("正在加载…");
  await render();
  expect(container.querySelector(".entry-pagination-error")).toBeNull();
  expect(retry.textContent).toBe("加载更多");
});

it("keeps load failure ahead of the incomplete-page explanation", async () => {
  await render({ entries: [entries[1]], libraryView: "favorite", loadFailed: true });
  expect(container.querySelector(".count")?.textContent).toBe("0+ 篇内容");
  expect(container.querySelector(".empty-state h2")?.textContent).toBe("暂时无法载入内容");
  await act(async () => container.querySelector<HTMLButtonElement>(".empty-state button")!.click());
  expect(props.onReload).toHaveBeenCalledOnce();
});

it("shows the final empty-view explanation only when there is no next page", async () => {
  await render({ entries: [entries[1]], libraryView: "favorite", hasMoreEntries: false });
  expect(container.querySelector(".count")?.textContent).toBe("0 篇内容");
  expect(container.querySelector(".empty-state h2")?.textContent).toBe("还没有收藏文章");
  expect(container.querySelector(".entry-load-more")).toBeNull();
});

it("exposes notice text separately from clearly labelled actions", async () => {
  const notice = '<img src="invalid" onerror="alert(1)">\nA long diagnostic';
  const undo = vi.fn();
  await render({ notice, onUndo: undo });
  const message = container.querySelector<HTMLElement>(".notice-message")!;
  expect(message.textContent).toBe(notice);
  expect(message.getAttribute("role")).toBe("status");
  expect(message.tabIndex).toBe(0);
  expect(container.querySelector(".notice img")).toBeNull();
  await act(async () => container.querySelector<HTMLButtonElement>(".notice-actions button")!.click());
  expect(undo).toHaveBeenCalledOnce();
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="关闭通知"]')!.click());
  expect(props.onClearNotice).toHaveBeenCalledOnce();
});

it("keeps notice dismissal available while an undo is busy", async () => {
  const undo = vi.fn();
  await render({ notice: "Restoring", onUndo: undo, busy: true });
  const retry = container.querySelector<HTMLButtonElement>(".notice-actions button")!;
  const dismiss = container.querySelector<HTMLButtonElement>('[aria-label="关闭通知"]')!;
  expect(retry.disabled).toBe(true); expect(dismiss.disabled).toBe(false);
  await act(async () => { retry.click(); dismiss.click(); });
  expect(undo).not.toHaveBeenCalled(); expect(props.onClearNotice).toHaveBeenCalledOnce();
  await render({ notice: "Another message" });
  expect(container.querySelector(".notice-actions")).toBeNull();
});


it("marks only the favorite counter as stale and restores its confirmed value", async () => {
  const sidebar = { sources: [], groups: [], libraryView: "favorite" as const, libraryCounts: { unread: 4, favorite: 1, today: 0, newArrivals: 2 },
    collapsedGroups: {}, onSelectLibrary: vi.fn(), onSelectSource: vi.fn(), onToggleGroup: vi.fn(), onEditSource: vi.fn(), onOpenSettings: vi.fn() };
  await act(async () => root.render(<SourceSidebar {...sidebar} countsStale={false} />));
  expect([...container.querySelectorAll(".library-filter em")].map((item) => item.textContent)).toEqual(["1"]);
  await act(async () => root.render(<SourceSidebar {...sidebar} countsStale />));
  expect([...container.querySelectorAll(".library-filter em")].map((item) => item.textContent)).toEqual(["—"]);
  expect(container.querySelectorAll('[aria-label="计数暂未更新"]')).toHaveLength(1);
  await act(async () => root.render(<SourceSidebar {...sidebar} libraryCounts={{ ...sidebar.libraryCounts, favorite: 0 }} countsStale={false} />));
  expect([...container.querySelectorAll(".library-filter em")].map((item) => item.textContent)).toEqual(["0"]);
  expect(container.querySelector('[aria-label="计数暂未更新"]')).toBeNull();
});


// 2a5bfbc — only an unclaimed Escape outside composition clears the draft.
it.each(Array.from({ length: 8 }, (_, i) => ({
  key: i & 1 ? "Escape" : "ArrowLeft", isComposing: Boolean(i & 2), claimed: Boolean(i & 4)
})))("routes $key during composition=$isComposing, claimed=$claimed", async ({ key, isComposing, claimed }) => {
  await render({ entrySearch: "中文草稿" });
  const input = container.querySelector<HTMLInputElement>(".entry-search input")!;
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, isComposing });
  if (claimed) event.preventDefault();
  await act(async () => input.dispatchEvent(event));
  const clears = key === "Escape" && !claimed && !isComposing;
  expect(vi.mocked(props.onEntrySearchChange).mock.calls).toEqual(clears ? [[""]] : []);
  expect(event.defaultPrevented).toBe(claimed || clears);
  if (!clears) expect(input.value).toBe("中文草稿");
});

it("claims Escape when clearing search so a window-level dismiss handler cannot also act", async () => {
  await render({ entrySearch: "Fixture" });
  const input = container.querySelector<HTMLInputElement>(".entry-search input")!;
  const seen: boolean[] = [];
  const observe = (event: KeyboardEvent) => { seen.push(event.defaultPrevented); };
  window.addEventListener("keydown", observe);
  try {
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(props.onEntrySearchChange).toHaveBeenCalledExactlyOnceWith("");
    expect(document.activeElement).toBe(input);
    expect(seen).toEqual([true]);
  } finally { window.removeEventListener("keydown", observe); }
});

it("labels undated content with its first local collection date, not a later observation", async () => {
  const createdAt = new Date(2026, 8, 9, 12).getTime();
  await render({ entries: [{ ...entries[0], createdAt, observedAt: new Date(2026, 8, 10, 12).getTime() }] });
  const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium" }).format(createdAt);
  expect(container.querySelector(".entry-source")?.textContent).toContain(`收集于 ${date}`);
});

it("uses the confirmed unread total in the unread timeline, never for search results or other views", async () => {
  await render({ libraryView: "unread", unreadTotal: 127 });
  expect(container.querySelector(".count")?.textContent).toBe("127 篇内容");
  await render({ libraryView: "unread", entrySearch: "First", unreadTotal: 127 });
  expect(container.querySelector(".count")?.textContent).toBe("1+ 篇匹配");
  await render({ libraryView: "unread" });
  expect(container.querySelector(".count")?.textContent).toBe("1+ 篇内容");
  await render({ libraryView: "all", unreadTotal: 127 });
  expect(container.querySelector(".count")?.textContent).toBe("2+ 篇内容");
});

function todayFixture() {
  const a: Source = { id: "A", title: "Feed A", kind: "rss", url: "https://example.com/a", status: "active",
    pollingEnabled: true, consecutiveEmpty: 0, failureCount: 0, createdAt: 1, updatedAt: 1 };
  const b: Source = { ...a, id: "B", title: "Feed B", url: "https://example.com/b", kind: "generic" };
  const sourceById = new Map([[a.id, a], [b.id, b]]);
  const cards = Array.from({ length: 8 }, (_, i) => ({ ...entries[0], id: "a" + i, sourceId: a.id, author: "Author" }));
  const other = { ...entries[1], sourceId: b.id };
  const today: NonNullable<typeof props.today> = {
    total: 9,
    groups: new Map([
      ["A", { total: 8, expanded: false, hasMore: false, loading: false }],
      ["B", { total: 1, expanded: false, hasMore: false, loading: false }]
    ]),
    selectSource: vi.fn(), toggle: vi.fn(), loadMore: vi.fn()
  };
  const view = (count: number) => ({ today, entries: [...cards.slice(0, count), other], sourceById,
    libraryView: "today" as const, hasMoreEntries: false });
  return { today, view, a };
}

it("routes compact source headings separately from cards and preserves focus at the five-item disclosure", async () => {
  const { today, view } = todayFixture();
  await render(view(5));
  expect(container.querySelector(".count")?.textContent).toBe("9 篇内容");
  expect(container.querySelectorAll(".entry-card")).toHaveLength(6);
  const headings = [...container.querySelectorAll<HTMLButtonElement>(".today-source-heading")];
  expect(headings.map(button => button.textContent)).toEqual(["Feed A", "Feed B"]);
  expect(container.querySelector(".entry-attribution")?.textContent).toBe("Author");
  await act(async () => headings[1].click());
  expect(today.selectSource).toHaveBeenCalledExactlyOnceWith("B");
  expect(props.onOpenEntry).not.toHaveBeenCalled();
  const toggle = container.querySelector<HTMLButtonElement>(".today-toggle")!;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.textContent).toBe("展开其余 3 篇");
  expect(toggle.closest("[data-entry-id]")?.getAttribute("data-entry-id")).toBe("a4");
  await act(async () => { toggle.focus(); toggle.click(); });
  expect(today.toggle).toHaveBeenCalledExactlyOnceWith("A");
  today.groups.set("A", { total: 8, expanded: true, hasMore: true, loading: true });
  await render(view(5));
  expect(document.activeElement).toBe(toggle);
  const loading = container.querySelector<HTMLButtonElement>(".today-more")!;
  expect(loading.getAttribute("aria-disabled")).toBe("true");
  await act(async () => loading.click());
  expect(today.loadMore).not.toHaveBeenCalled();
  today.groups.set("A", { total: 8, expanded: true, hasMore: false, loading: false });
  await render(view(8));
  expect(document.activeElement).toBe(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(toggle.textContent).toBe("收起");
  expect(container.querySelectorAll(".entry-card")).toHaveLength(9);
  expect(container.querySelector(".today-more")).toBeNull();
  await act(async () => toggle.click());
  today.groups.set("A", { total: 8, expanded: false, hasMore: false, loading: false });
  await render(view(5));
  expect(document.activeElement).toBe(toggle);
  expect(container.querySelectorAll(".entry-card")).toHaveLength(6);
});

it("routes retry within the right source and focuses the newly appended item after pagination", async () => {
  const { today, view } = todayFixture();
  today.groups.set("A", { total: 8, expanded: true, hasMore: true, loading: false, error: "<script>bad()</script>" });
  await render({ ...view(6), hasMoreEntries: true });
  expect(container.querySelector(".entry-load-more button")?.textContent).toBe("加载更多来源");
  expect(container.querySelector(".today-controls [role=alert]")?.textContent).toContain("<script>");
  expect(container.querySelector(".today-controls script")).toBeNull();
  const retry = container.querySelector<HTMLButtonElement>(".today-more")!;
  expect(retry.textContent).toBe("重试加载");
  await act(async () => { retry.focus(); retry.click(); });
  expect(today.loadMore).toHaveBeenCalledExactlyOnceWith("A");
  expect(props.onLoadMore).not.toHaveBeenCalled();
  today.groups.set("A", { total: 8, expanded: true, hasMore: true, loading: true });
  await render(view(6));
  expect(document.activeElement).toBe(retry);
  today.groups.set("A", { total: 8, expanded: true, hasMore: false, loading: false });
  await render(view(8));
  expect(document.activeElement).toBe(container.querySelector('[data-entry-id="a6"] .entry-main'));
});

it("leaves source, search, unread and global chronological lists flat", async () => {
  const { view, a } = todayFixture();
  const base = view(8);
  for (const query of [{ activeSource: a }, { entrySearch: "First" }, { libraryView: "all" as const },
    { libraryView: "unread" as const }, { libraryView: "favorite" as const }]) {
    await render({ ...base, ...query });
    expect(container.querySelector(".today-source-heading, .today-toggle")).toBeNull();
    expect(container.querySelector(".entry-attribution")?.textContent).toBe("Feed A · Author");
  }
});
