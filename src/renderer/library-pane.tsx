import { MetadataImage } from "./startup-media";
import type { EntryMutationPending } from "./use-entry-mutations";
import { TimelineEmptyState } from "./timeline-empty-state";
import { memo, useLayoutEffect, useRef, useMemo, useState, type ReactNode } from "react";
import {EntryWindow} from "./entry-window";
import type { Entry, LibraryCounts, Source } from "../shared/types";
import { TODAY_PREVIEW_SIZE } from "../shared/today";
import type { LibraryView } from "./library-view";
import type { TodayOverview } from "./today-overview";
import type { SourceGroup } from "./source-groups";
import { findSources, indexSources } from "./source-search";
import { sourceHealthLabel } from "../shared/source-capabilities";
import { AppIcon, SourceIcon, type AppIconName } from "./ui-icons";
import { isUnclaimedEscape } from "./keyboard-events";

function LibraryCount({ value, stale, title }: { value: number | ""; stale: boolean; title?: string }) {
  return <em title={stale ? "计数暂未更新，请重新载入。" : title} aria-label={stale ? "计数暂未更新" : undefined}>{stale ? "—" : value}</em>;
}

function LibraryFilter({ view, currentView, label, icon, onSelect, children }: {
  view: LibraryView; currentView?: LibraryView; label: string; icon: AppIconName; onSelect: (view: LibraryView) => void; children?: ReactNode;
}) {
  const selected = view === currentView;
  return <button type="button" className={`library-filter ${selected ? "selected" : ""}`} aria-current={selected ? "page" : undefined} onClick={() => onSelect(view)}>
    <span><AppIcon name={icon} />{label}</span>{children}
  </button>;
}

const SourceNavigationRow = memo(function SourceNavigationRow({ source, selected, hidden, localOnly, onSelect, onEdit }: {
  hidden: boolean; localOnly: boolean;
  source: Source; selected: boolean; onSelect: (sourceId: string) => void; onEdit: (source: Source) => void;
}) {
  return <div className="source-row" hidden={hidden} onContextMenu={(event) => { event.preventDefault(); onEdit(source); }} onKeyDown={(event) => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault(); onEdit(source);
    }
  }}>
    <button type="button" className={`source-filter ${selected ? "selected" : ""}`} aria-current={selected ? "page" : undefined} onClick={() => onSelect(source.id)} title={`${source.title} · ${sourceHealthLabel(source)}（右键配置）`} aria-label={`查看 ${source.title}；右键打开来源设置`}>
      <SourceIcon source={source} localOnly={localOnly} /><span className="source-title">{source.title}</span>{source.status !== "active" && <span className="source-health-indicator" aria-label={sourceHealthLabel(source)}>•</span>}
    </button>
  </div>;
});

export function SourceSidebar({ sources, groups, libraryView, activeSourceId, libraryCounts, countsStale, collapsedGroups, onSelectLibrary, onSelectSource, onToggleGroup, onEditSource, onOpenSettings, onQuickPreview }: {
  sources: Source[];
  groups: SourceGroup[];
  libraryView: LibraryView;
  activeSourceId?: string;
  libraryCounts: LibraryCounts;
  countsStale: boolean;
  collapsedGroups: Record<string, boolean>;
  onSelectLibrary: (view: LibraryView) => void;
  onSelectSource: (sourceId?: string) => void;
  onToggleGroup: (groupId: string) => void;
  onEditSource: (source: Source) => void;
  onOpenSettings: () => void;
  onQuickPreview: (url: string) => void;
}) {
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const index = useMemo(() => indexSources(sources), [sources]);
  const matches = useMemo(() => findSources(index, query), [index, query]);
  function clearSearch() { setQuery(""); input.current?.focus(); }
  const navigation = { currentView: activeSourceId ? undefined : libraryView, onSelect: onSelectLibrary };
  return <aside className="sidebar">
    <nav className="library-nav" aria-label="阅读分类">
      <div className="section-title">阅读</div>
      <LibraryFilter {...navigation} view="all" label="全部内容" icon="folder" />
      <LibraryFilter {...navigation} view="today" label="今日" icon="today" />
      <LibraryFilter {...navigation} view="unread" label="未读" icon="unread" />
      <LibraryFilter {...navigation} view="favorite" label="收藏" icon="favorite"><LibraryCount value={libraryCounts.favorite} stale={countsStale} /></LibraryFilter>
    </nav>
    <section className="source-section" aria-labelledby="source-heading">
      <div className="section-title" id="source-heading">来源 <span aria-live="polite">{matches?.ids.size ?? index.length}</span></div>
      <form className="source-search" role="search" aria-label="查找来源" onSubmit={event => {
        event.preventDefault();
        if (matches?.previewUrl) {
          clearSearch();
          onQuickPreview(matches.previewUrl);
        } else if (matches?.ids.size === 1) {
          onSelectSource(matches.ids.values().next().value);
        }
      }}>
        <div className="source-search-field">
          <AppIcon name="search" />
          <input ref={input} type="search" autoComplete="off" spellCheck={false} placeholder="搜索来源或粘贴网址"
            aria-label="搜索来源或粘贴网址" value={query} onChange={event => setQuery(event.currentTarget.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && event.nativeEvent.isComposing) event.preventDefault();
              if (query && isUnclaimedEscape(event.nativeEvent)) { event.preventDefault(); clearSearch(); }
            }} />
          {query && <button className="source-search-clear" type="button" aria-label="清除来源搜索" onClick={clearSearch}>×</button>}
        </div>
        {matches?.previewUrl && <button type="submit" className="source-search-submit action-button">探测来源</button>}
      </form>
      <div className="source-list">
        {groups.map((group) => {
          const collapsed = Boolean(collapsedGroups[group.id]);
          // Keep loaded icons mounted while filtering. A search result inside
          // a closed folder uses its initial and cannot start a network load.
          return <section className="source-group" key={group.id} hidden={matches && !group.sources.some(source => matches.ids.has(source.id))}>
            {!matches && <button type="button" className="source-group-heading" onClick={() => onToggleGroup(group.id)} aria-expanded={!collapsed}>
              <span className="source-group-label"><AppIcon name={collapsed ? "chevron-right" : "chevron-down"} /><AppIcon name="folder" /><span title={group.title}>{group.title}</span></span><em>{group.sources.length}</em>
            </button>}
            {group.sources.map(source => {
              const matched = matches?.ids.has(source.id);
              if (collapsed && !matched) return null;
              return <SourceNavigationRow key={source.id} source={source} selected={activeSourceId === source.id}
                hidden={matched === false} localOnly={collapsed} onSelect={onSelectSource} onEdit={onEditSource} />;
            })}
          </section>;
        })}
        {matches && !matches.ids.size && !matches.previewUrl && <p className="empty-side" role="status">{matches.error || "未找到匹配的来源。"}</p>}
        {!matches && !index.length && <p className="empty-side">先添加一个公开 Feed 或网页。</p>}
      </div>
    </section>
    <footer className="sidebar-footer"><button type="button" className="sidebar-settings-button" onClick={onOpenSettings} aria-label="打开设置" title="设置"><AppIcon name="settings" /><span>设置</span></button></footer>
  </aside>;
}

export function Timeline({ loadingEntries, loadFailed, onReload, onAddSource, activeSource, libraryView, entrySearch, entries, today, unreadTotal, hasMoreEntries, loadingMoreEntries, paginationError, sourceById, readingEntryId, notice, busy, onUndo, onEditSource, onClearNotice, onEntrySearchChange, onUpdateEntry, isEntryUpdating, onOpenEntry, onDismissEntry, onLoadMore }: {
  loadingEntries: boolean;
  loadFailed: boolean;
  onReload: () => void;
  onAddSource: () => void;
  activeSource?: Source;
  libraryView: LibraryView;
  entrySearch: string;
  entries: Entry[];
  today?: TodayOverview;
  unreadTotal?: number;
  hasMoreEntries: boolean;
  loadingMoreEntries: boolean;
  paginationError?: string;
  sourceById: Map<string, Source>;
  readingEntryId?: string;
  notice?: string;
  busy: boolean;
  onUndo?: () => void;
  onEditSource?: (source: Source) => void;
  onClearNotice: () => void;
  onEntrySearchChange: (search: string) => void;
  onUpdateEntry: (entry: Entry, field: "read" | "favorite", value: boolean) => Promise<boolean>;
  isEntryUpdating: EntryMutationPending;
  onOpenEntry: (entry: Entry) => void;
  onDismissEntry: (entry: Entry) => Promise<void>;
  onLoadMore: () => void;
}) {
  const searchInput = useRef<HTMLInputElement>(null);
  const timeline=useRef<HTMLElement>(null);
  const queryKey=JSON.stringify([activeSource?.id,libraryView,entrySearch]);
  useLayoutEffect(()=>{timeline.current?.scrollTo?.({top:0});},[queryKey]);
  function clearSearch() { onEntrySearchChange(""); searchInput.current?.focus(); }
  const visibleEntries = useMemo(()=>entries.filter((entry) => {
    if (libraryView === "unread") return !entry.read;
    if (libraryView === "favorite") return entry.favorite;
    return true;
  }),[entries,libraryView]);
  const ids=useMemo(()=>visibleEntries.map(entry=>entry.id),[visibleEntries]);
  const searching = Boolean(entrySearch.trim());
  const overview = libraryView === "today" && !activeSource && !searching ? today : undefined;
  // The host has already selected and ordered whole source previews. Keep
  // headers and controls inside article rows so keyboard positions stay exact.
  const grouped = Boolean(overview);
  const groupStarts = useMemo(() => {
    const starts = new Map<string, number>();
    if (grouped) visibleEntries.forEach(({ sourceId }, index) => {
      if (visibleEntries[index - 1]?.sourceId !== sourceId) starts.set(sourceId, index);
    });
    return starts;
  }, [grouped, visibleEntries]);
  const title = activeSource?.title || ({ all: "全部内容", today: "今日", unread: "未读文章", favorite: "收藏文章" } satisfies Record<LibraryView, string>)[libraryView];
  const visibleCount = visibleEntries.length;
  const exactCount = overview?.total ?? (libraryView === "unread" && !searching ? unreadTotal : undefined);
  const count = { value: exactCount ?? (hasMoreEntries ? `${visibleCount}+` : visibleCount), label: searching ? "篇匹配" : "篇内容" };

  function renderEntry(index: number) {
    const entry = visibleEntries[index];
    const source = sourceById.get(entry.sourceId);
    const start = groupStarts.get(entry.sourceId);
    const position = start === undefined ? undefined : index - start + 1;
    return <>
      {overview && position === 1 && source && <button type="button" className="today-source-heading"
        title={source.title} aria-label={`查看 ${source.title} 的全部内容`} onClick={() => overview.selectSource(source.id)}>
        <span>{source.title}</span><AppIcon name="chevron-right" />
      </button>}
      <EntryCard entry={entry} source={source} grouped={Boolean(overview && source)} selected={readingEntryId === entry.id}
        onRead={onUpdateEntry} isEntryUpdating={isEntryUpdating} onOpen={onOpenEntry} onDismiss={onDismissEntry} busy={busy} />
      {overview && position !== undefined && <TodayControls overview={overview} sourceId={entry.sourceId}
        name={source?.title ?? "该来源"} position={position} last={visibleEntries[index + 1]?.sourceId !== entry.sourceId} />}
    </>;
  }

  return <section ref={timeline} className="timeline" aria-label="文章列表">
    <header><h1 title={title}>{title}</h1><span className="count">{count.value} {count.label}</span></header>
    {<form className="entry-search" role="search" onSubmit={(event) => event.preventDefault()}>
      <AppIcon name="search" />
      <input
        ref={searchInput}
        type="search"
        value={entrySearch}
        maxLength={160}
        autoComplete="off"
        spellCheck={false}
        aria-label={`搜索 ${activeSource?.title || "当前列表"} 中的帖子`}
        placeholder={`搜索 ${activeSource?.title || "当前列表"} 中的帖子`}
        onChange={(event) => onEntrySearchChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (isUnclaimedEscape(event.nativeEvent)) {
            event.preventDefault();
            clearSearch();
          }
        }}
      />
      {entrySearch && <button type="button" className="entry-search-clear" onClick={clearSearch} aria-label="清除关键词">×</button>}
    </form>}
    {notice && <div className="notice">
      <p className="notice-message" role="status" tabIndex={0}>{notice}</p>
      <button type="button" className="notice-close" aria-label="关闭通知" title="关闭通知" onClick={onClearNotice}>×</button>
      {onUndo && <div className="notice-actions"><button type="button" className="action-button" disabled={busy} onClick={onUndo}>撤销删除</button></div>}
    </div>}
    <div className="entry-list">
      <EntryWindow key={queryKey} ids={ids} total={overview?.total} scrollRef={timeline} render={renderEntry} />
      {!visibleCount && <TimelineEmptyState loading={loadingEntries} failed={loadFailed} hasMore={hasMoreEntries} source={activeSource} hasSources={sourceById.size > 0} view={libraryView} search={entrySearch} onClearSearch={clearSearch} onRetry={onReload} onAddSource={onAddSource} onEditSource={onEditSource} />}
      {hasMoreEntries && <div className="entry-load-more">
        <p>已显示 {visibleCount} 篇内容</p>
        {paginationError && <p className="entry-pagination-error" role="alert" tabIndex={0}>暂时无法加载更多：{paginationError}</p>}
        <button type="button" onClick={onLoadMore} disabled={busy || loadingMoreEntries || loadingEntries}>{loadingMoreEntries ? "正在加载…" : paginationError ? "重试加载" : overview ? "加载更多来源" : "加载更多"}</button>
      </div>}
    </div>
  </section>;
}

function TodayControls({ overview, sourceId, name, position, last }: {
  overview: TodayOverview; sourceId: string; name: string; position: number; last: boolean;
}) {
  const group = overview.groups.get(sourceId);
  const awaitingPage = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const row = awaitingPage.current;
    if (!row || group?.loading) return;
    awaitingPage.current = null;
    // The old pagination button leaves the DOM on success. Its next row is
    // pinned by EntryWindow while focused. Never take focus from another pane.
    if (!last && group?.expanded && !group.error && document.activeElement === document.body) {
      row.nextElementSibling?.querySelector<HTMLButtonElement>(".entry-main")?.focus({ preventScroll: true });
    }
  }, [last, group?.expanded, group?.error, group?.loading]);
  if (!group || group.total <= TODAY_PREVIEW_SIZE) return null;
  const toggle = !group.priority && position === TODAY_PREVIEW_SIZE;
  const showMore = last && group.expanded && group.hasMore && (!group.priority || !!group.error);
  if (!toggle && !showMore) return null;
  const label = group.expanded ? "收起" : `展开其余 ${group.total - TODAY_PREVIEW_SIZE} 篇`;
  // Keep the disclosure on the last preview item, even while fetching more.
  // This preserves focus and leaves the first new article next in Tab order.
  return <div className="today-controls">
    {toggle && <button type="button" className="action-button today-toggle" aria-expanded={group.expanded}
      aria-label={`${label}（${name}）`} onClick={() => overview.toggle(sourceId)}>
      {label}<AppIcon name="chevron-down" />
    </button>}
    {showMore && <>
      {group.error && <p role="alert" className="entry-pagination-error">暂时无法加载更多：{group.error}</p>}
      <button type="button" className="action-button today-more" aria-disabled={group.loading}
        onClick={event => {
          if (group.loading) return;
          if (event.currentTarget === document.activeElement) awaitingPage.current = event.currentTarget.closest<HTMLElement>(".entry-window-row");
          overview.loadMore(sourceId);
        }}>
        {group.loading ? "正在加载…" : group.error ? "重试加载" : position < group.total ? `加载更多（剩余 ${group.total - position} 篇）` : "加载更多"}
      </button>
    </>}
  </div>;
}

export function EntryCard({ entry, source, grouped, selected, onRead, isEntryUpdating, onOpen, onDismiss, busy }: { isEntryUpdating: EntryMutationPending; entry: Entry; source?: Source; grouped?: boolean; selected: boolean; onRead: (entry: Entry, field: "read" | "favorite", value: boolean) => Promise<boolean>; onOpen: (entry: Entry) => void; onDismiss: (entry: Entry) => Promise<void>; busy: boolean }) {
  const date = entry.publishedAt
    ? new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium" }).format(entry.publishedAt)
    : `收集于 ${new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium" }).format(entry.createdAt)}`;
  const providers = [...new Set((entry.origins || []).map((origin) => origin.providerLabel || origin.providerId).filter((id) => id !== source?.connectorId))];
  const sourceFacets = source
    ? entry.origins?.find((origin) => origin.sourceId === source.id)?.facets
    : entry.facets;
  const facets = (sourceFacets ?? entry.facets ?? []).slice(0, 3);
  const attribution = [grouped ? undefined : source?.title || "已保存内容", entry.author, providers.join(" / ")].filter(Boolean).join(" · ");
  return <article className={`entry-card ${entry.read ? "read" : ""}${selected ? " selected" : ""}`}>
    <button className="entry-main" type="button" onClick={() => onOpen(entry)} aria-label={`在应用内阅读：${entry.title}`}>
      <div className="entry-copy">
        <h2>{entry.title}</h2>
        {entry.summary && <p className="summary">{entry.summary}</p>}
        {facets.length > 0 && <p className="entry-facets" aria-label="文章分类">{facets.map((facet) => <span key={`${facet.scheme}\u0000${facet.key}`}>{facet.label}</span>)}</p>}
      </div>
      {entry.imageUrl && <MetadataImage src={entry.imageUrl} loading="lazy" />}
      <p className="entry-source"><span className="entry-attribution" title={attribution}>{attribution}</span>{" "}<span className="entry-date">{date}</span></p>
    </button>
    <button type="button" className="action-button entry-action-favorite" disabled={isEntryUpdating(entry.id, "favorite")} aria-label="收藏" aria-pressed={entry.favorite} title={entry.favorite ? "取消收藏" : "收藏"} onClick={() => void onRead(entry, "favorite", !entry.favorite)}>{entry.favorite ? "★" : "☆"}</button>
    <div className="entry-actions">
      <button type="button" className="action-button entry-action-secondary entry-action-open" aria-label="应用内阅读" title="应用内阅读" onClick={() => onOpen(entry)}>
        <AppIcon name="reading" /><span>应用内阅读</span>
      </button>
      <button type="button" className="action-button entry-action-secondary" disabled={isEntryUpdating(entry.id, "read")} onClick={() => void onRead(entry, "read", !entry.read)}>{entry.read ? "标为未读" : "标为已读"}</button>
      <button type="button" className="action-button entry-action-secondary delete-entry" onClick={() => void onDismiss(entry)} disabled={busy}>删除</button>
    </div>
  </article>;
}
