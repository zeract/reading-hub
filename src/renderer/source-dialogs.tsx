import { facetIdentity, sameSubscriptionScope } from "../shared/subscription-scope";
import { TODAY_PREVIEW_SIZE, type SourceAttention } from "../shared/today";
import { saveSourceAttention, sourceAttention } from "./source-attention";
import { sourceCapabilities, sourceHealthLabel } from "../shared/source-capabilities";
import { type FormEvent, type KeyboardEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { ModalSurface } from "./modal-surface";
import { useAsyncAction } from "./use-async-action";
import type { PendingPreview } from "../shared/ipc";
import type {
  CalibrationResult,
  OpmlImportResult,
  Source,
  SourceCollectionSettings,
  Facet,
  SourceKind,
  SubscriptionDraft,
  SubscriptionScope
} from "../shared/types";

type AddSourceMethod = "public" | "zhihu" | "academic";
const SOURCE_METHODS: ReadonlyArray<{ id: AddSourceMethod; label: string; description: string }> = [
  { id: "public", label: "网页 / Feed", description: "RSS、公开文章列表页或分享链接" },
  { id: "zhihu", label: "知乎动态", description: "授权账号的关注页公开动态" },
  { id: "academic", label: "学术作者", description: "公开学术索引中的新论文" }
];

export function PreviewDialog({ pending, onCancel, onConfirm }: { pending: PendingPreview; onCancel: () => void; onConfirm: () => Promise<void> }) {
  const { probe } = pending;
  const { busy, error, run } = useAsyncAction();

  return <Dialog title="确认来源" onClose={onCancel} className="dialog--preview">
    <div className="preview-dialog__body">
      <p className="dialog-intro"><strong className="preview-source-title" title={probe.title}>{probe.title}</strong><br />{probe.kind === "rss" ? "已发现 Feed，将自动更新。" : probe.kind === "manual" ? "该链接将作为一次性卡片保存。" : probe.requiresReview ? "结构识别置信度较低，保存后需要校正规则。" : "已识别公开页面结构，将自动更新。"}</p>
      <div className="preview-list preview-list--source" role="list" aria-label="识别到的文章">
        {probe.preview.slice(0, 4).map((entry) => {
          const title = entry.title.trim() || "未命名文章";
          const summary = entry.summary?.trim() || entry.url;
          return <div key={entry.url} role="listitem"><strong title={title}>{title}</strong><span title={summary}>{summary}</span></div>;
        })}
      </div>
      {busy && <p className="source-settings-note" role="status">来源正在保存，关闭窗口不会中止操作。</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
    <div className="dialog-actions dialog-actions--fixed"><button type="button" onClick={onCancel}>{busy ? "关闭" : "取消"}</button><button type="button" className="primary" onClick={() => void run(onConfirm)} disabled={busy}>{busy ? "保存中…" : "保存来源"}</button></div>
  </Dialog>;
}

export function AddSourceDialog({ initialUrl, onClose, onPreview, onImportOpml, onZhihuStarted, onAcademicSaved }: {
  initialUrl?: string;
  onClose: () => void;
  onPreview: (preview: PendingPreview) => void;
  onImportOpml: () => Promise<OpmlImportResult>;
  onZhihuStarted: () => Promise<void>;
  onAcademicSaved: () => Promise<void>;
}) {
  const [method, setMethod] = useState<AddSourceMethod>("public");
  const [focusedMethod, setFocusedMethod] = useState<AddSourceMethod>("public");
  const [methodsExpanded, setMethodsExpanded] = useState(false);
  const tabList = useRef<HTMLDivElement>(null);
  const methodId = useId();
  const publicForm = useRef<HTMLFormElement>(null);

  // The sidebar submit is one explicit probe. Use the same validated form and
  // lifetime as manual entry, even across Strict Mode replay or tab changes.
  useEffect(() => {
    if (!initialUrl) return;
    let current = true;
    queueMicrotask(() => { if (current) publicForm.current?.requestSubmit(); });
    return () => { current = false; };
  }, [initialUrl]);

  function focusMethod(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = event.key === "ArrowLeft" ? (index + SOURCE_METHODS.length - 1) % SOURCE_METHODS.length
      : event.key === "ArrowRight" ? (index + 1) % SOURCE_METHODS.length
      : event.key === "Home" ? 0 : event.key === "End" ? SOURCE_METHODS.length - 1 : undefined;
    if (next === undefined) return;
    event.preventDefault();
    tabList.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  }

  return <Dialog title="添加来源" onClose={onClose}>
    <details open={methodsExpanded} onToggle={(event) => setMethodsExpanded(event.currentTarget.open)}><summary>连接账号或追踪作者</summary><div ref={tabList} className="source-method-tabs" role="tablist" aria-label="来源类型"
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusedMethod(method); }}>
      {SOURCE_METHODS.map((item, index) => <button key={item.id} type="button" role="tab" id={`${methodId}-tab-${item.id}`} aria-controls={`${methodId}-panel-${item.id}`}
        aria-selected={method === item.id} tabIndex={focusedMethod === item.id ? 0 : -1} className={method === item.id ? "selected" : ""}
        onFocus={() => setFocusedMethod(item.id)} onKeyDown={(event) => focusMethod(event, index)}
        onClick={() => { setMethod(item.id); setFocusedMethod(item.id); setMethodsExpanded(true); }}>{item.label}</button>)}
    </div>
    </details>
    {SOURCE_METHODS.map((item) => <div key={item.id} className="source-method-panel" role="tabpanel" id={`${methodId}-panel-${item.id}`} aria-labelledby={`${methodId}-tab-${item.id}`} hidden={method !== item.id} tabIndex={0}>
      {method === item.id && <>
        <p className="source-method-description">{item.description}</p>
        {item.id === "public" && <PublicSourcePane formRef={publicForm} initialUrl={initialUrl} onPreview={onPreview} onImportOpml={onImportOpml} />}
        {item.id === "zhihu" && <ZhihuSourcePane onStarted={onZhihuStarted} />}
        {item.id === "academic" && <AcademicSourcePane onSaved={onAcademicSaved} />}
      </>}
    </div>)}
  </Dialog>;
}

/** Shared feedback for source discovery and accepted connection operations. */
function SourceActionFeedback({ status, error }: { status?: string; error?: string }) {
  if (!status && !error) return null;
  return <div className="source-action-feedback">
    {status && <p className="source-action-status" role="status">{status}</p>}
    {error && <p className="error source-action-error" role="alert" tabIndex={0}>{error}</p>}
  </div>;
}

function PublicSourcePane({ formRef, initialUrl, onPreview, onImportOpml }: {
  formRef: React.Ref<HTMLFormElement>; initialUrl?: string;
  onPreview: (preview: PendingPreview) => void; onImportOpml: () => Promise<OpmlImportResult>;
}) {
  const [url, setUrl] = useState(initialUrl ?? "");
  const [imported, setImported] = useState<string>();
  const { busy, error, run, invalidate, clearError } = useAsyncAction();
  const operation = useRef<"preview" | "import" | undefined>(undefined);

  function editUrl(value: string) {
    setUrl(value);
    if (operation.current === "preview") invalidate();
    else clearError();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!url.trim()) return;
    await run(async (isCurrent) => {
      operation.current = "preview";
      const result = await window.reader.previewSource(url.trim());
      if (isCurrent()) onPreview(result);
    });
  }
  async function importFile() {
    await run(async (isCurrent) => {
      operation.current = "import";
      setImported(undefined);
      const result = await onImportOpml();
      if (isCurrent() && !result.cancelled) setImported(`已导入 ${result.imported} 个 Feed${result.existing ? `；${result.existing} 个已存在` : ""}${result.skipped ? `；跳过 ${result.skipped} 个` : ""}。`);
    });
  }
  return <form ref={formRef} className="connector-form" onSubmit={(event) => void submit(event)}>
    <label htmlFor="source-url">网址</label>
    <input id="source-url" value={url} onChange={(event) => editUrl(event.target.value)} placeholder="https://… 或 http://…" type="url" required />
    <p className="dialog-intro">优先识别 RSS、Atom、JSON Feed；没有 Feed 时会从公开页面提取文章卡片。也可导入 OPML。明确添加的本机地址仅接受 RSS/Atom/JSON Feed，不能用于网页提取。</p>
    <SourceActionFeedback error={error} status={busy ? operation.current === "import" ? "正在选择或导入 OPML…" : "正在探测来源…" : error ? undefined : imported} />
    <div className="dialog-actions"><button type="button" onClick={() => void importFile()} disabled={busy}>{busy && operation.current === "import" ? "正在导入 OPML…" : "导入 OPML…"}</button><button className="primary" disabled={busy}>{busy && operation.current === "preview" ? "正在探测…" : "探测来源"}</button></div>
  </form>;
}

function ZhihuSourcePane({ onStarted }: { onStarted: () => Promise<void> }) {
  const { busy, error, run } = useAsyncAction();
  async function submit() {
    await run(async () => {
      await window.reader.connectZhihuFollow();
      await onStarted();
    });
  }
  return <section className="source-method-pane">
    <p className="dialog-intro">将打开 Reading Hub 自己的知乎登录窗口。登录后会读取“关注”动态中的公开卡片，包括关注用户的创作及其公开互动；不会读取或复制 Chrome 的 Cookie。</p>
    <p className="dialog-intro">登录会话仅保存于本机。删除该来源会同时退出并清除该会话。</p>
    <p className="dialog-intro">已有的“知乎（本人官方数据）”来源不会自动改写；不再需要时可在左侧单独删除。</p>
    <SourceActionFeedback error={error} status={busy ? "正在连接知乎，请在登录窗口完成操作。" : undefined} />
    <div className="dialog-actions"><button type="button" className="primary" onClick={() => void submit()} disabled={busy}>打开知乎登录</button></div>
  </section>;
}

function AcademicSourcePane({ onSaved }: { onSaved: () => Promise<void> }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SubscriptionDraft[]>();
  const { busy, error, run, invalidate, clearError } = useAsyncAction();
  const operation = useRef<"search" | "subscribe" | undefined>(undefined);

  function editQuery(value: string) {
    setQuery(value); setResults(undefined);
    if (operation.current === "search") invalidate();
    else clearError();
  }

  async function search(event: FormEvent) {
    event.preventDefault();
    if (!query.trim()) return;
    await run(async (isCurrent) => {
      operation.current = "search";
      setResults(undefined);
      const found = await window.reader.searchAcademicAuthors(query.trim());
      if (isCurrent()) setResults(found);
    });
  }
  async function choose(draft: SubscriptionDraft) {
    await run(async () => {
      operation.current = "subscribe";
      await window.reader.subscribeAcademicAuthor(draft);
      await onSaved();
    });
  }
  return <section className="source-method-pane">
    <p className="dialog-intro">从 OpenAlex、Semantic Scholar 与可公开读取的 ORCID works 中聚合论文；卡片会保留实际来源。它不是 Google Scholar 页面同步，也不读取 Scholar 登录态或邮件。</p>
    <form className="connector-form" onSubmit={(event) => void search(event)}><label htmlFor="academic-query">作者姓名</label><div className="connector-search"><input id="academic-query" value={query} onChange={(event) => editQuery(event.target.value)} placeholder="例如 Geoffrey Hinton" /><button className="primary" disabled={busy}>{busy && operation.current === "search" ? "正在搜索…" : "搜索"}</button></div></form>
    <SourceActionFeedback error={error} status={busy
      ? operation.current === "subscribe" ? "正在添加作者，关闭窗口不会中止操作。" : "正在搜索作者…"
      : error || !results ? undefined : results.length ? `找到 ${results.length} 位候选作者，请核对姓名和来源后确认。` : "未找到匹配的作者，请尝试完整姓名或其他拼写。"} />
    {results && results.length > 0 && <div className="academic-results">{results.map((draft, index) => <button type="button" key={`${draft.targetId}-${index}`} onClick={() => void choose(draft)} disabled={busy}><strong>{draft.title}</strong><span>{draft.config?.orcid ? `ORCID ${String(draft.config.orcid)}` : "确认此作者"}</span></button>)}</div>}
  </section>;
}

export function CalibrationDialog({ source, onClose, onSaved }: { source: Source; onClose: () => void; onSaved: () => Promise<void> }) {
  const [result, setResult] = useState<CalibrationResult>();
  const [pending, setPending] = useState<"refresh" | "reload">();
  const { busy, error, run, invalidate } = useAsyncAction();
  const detect = useCallback(async () => {
    await run(async (isCurrent) => {
      setResult(undefined);
      setPending(undefined);
      const detected = await window.reader.calibrateSource(source.id);
      if (isCurrent()) setResult(detected);
    });
  }, [source.id, run]);
  useEffect(() => { void detect(); return invalidate; }, [detect, invalidate]);

  async function finish(isCurrent: () => boolean, stage: "refresh" | "reload") {
    if (stage === "refresh") {
      await window.reader.refreshSource(source.id);
      if (isCurrent()) setPending("reload");
    }
    await onSaved();
    if (isCurrent()) setPending(undefined);
  }

  async function apply(candidate: CalibrationResult["candidates"][number]) {
    if (pending) return;
    await run(async (isCurrent) => {
      await window.reader.updateRule(source.id, candidate.rule);
      // Rule confirmation resets collected origins. After it commits, retry
      // only the unfinished follow-up, never the destructive write itself.
      if (isCurrent()) setPending("refresh");
      await finish(isCurrent, "refresh");
    });
  }
  return <Dialog title={`自动校准「${source.title}」`} onClose={onClose}>
    <p className="dialog-intro">无需了解 CSS。请从下方候选中选择一组看起来像该网站文章列表的卡片；应用会保存规则、移除之前误识别的卡片，并立即验证。</p>
    {busy && !result && <p className="dialog-intro">正在分析网页结构…</p>}
    {result?.candidates.map((candidate, index) => <section className="calibration-candidate" key={`${candidate.label}-${index}`}><div><strong>{candidate.label}</strong><span>识别置信度 {Math.round(candidate.confidence * 100)}%</span></div><div className="preview-list">{candidate.preview.slice(0, 2).map((entry) => <div key={entry.url}><strong>{entry.title}</strong><span>{entry.summary || entry.url}</span></div>)}</div><button className="primary" onClick={() => void apply(candidate)} disabled={busy || Boolean(pending)}>这组内容是正确的</button></section>)}
    {result && !result.candidates.length && <p className="dialog-intro">{result.message}</p>}
    {pending && <p className="source-settings-note calibration-status" role="status">{pending === "refresh" ? "规则已保存，来源刷新尚未完成。" : "规则已保存且来源已刷新，列表更新尚未完成。"}{busy ? "正在处理…" : "可重试继续，或关闭窗口稍后刷新。"}</p>}
    {error && <p className="error calibration-error" role="alert" tabIndex={0}>{error}</p>}
    <div className="dialog-actions"><button type="button" onClick={onClose}>{pending || busy ? "关闭" : "取消"}</button><button type="button" onClick={() => void detect()} disabled={busy || Boolean(pending)}>重新自动检测</button>{pending && <button type="button" className="primary" disabled={busy} onClick={() => void run((isCurrent) => finish(isCurrent, pending))}>{pending === "refresh" ? "重试刷新" : "重试更新列表"}</button>}</div>
  </Dialog>;
}

const REFRESH_OPTIONS: Array<{ value: "default" | "30" | "60" | "120" | "240" | "720" | "1440"; label: string }> = [
  { value: "default", label: "自动（30–60 分钟）" },
  { value: "30", label: "约 30 分钟" },
  { value: "60", label: "约 1 小时" },
  { value: "120", label: "约 2 小时" },
  { value: "240", label: "约 4 小时" },
  { value: "720", label: "约 12 小时" },
  { value: "1440", label: "约每天一次" }
];

export function SourceSettingsDialog({ source, onClose, onSaved, onRefresh, onCalibrate, onDelete, onReconnectZhihu }: {
  source: Source;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onCalibrate: () => void;
  onDelete: () => Promise<void>;
  onReconnectZhihu: () => Promise<void>;
}) {
  const [title, setTitle] = useState(source.title);
  const [category, setCategory] = useState(source.category || "");
  const [initialAttention] = useState(() => sourceAttention(source.id));
  const [attention, setAttention] = useState(initialAttention);
  const kind = source.kind;
  const [pollingEnabled, setPollingEnabled] = useState(source.pollingEnabled);
  const [refresh, setRefresh] = useState<"default" | "30" | "60" | "120" | "240" | "720" | "1440">(source.refreshIntervalMinutes ? String(source.refreshIntervalMinutes) as "30" | "60" | "120" | "240" | "720" | "1440" : "default");
  // Compare against the form as opened. A newly published source can arrive
  // while this dialog is open without the user editing any of its fields.
  const [initialSettings] = useState(() => ({ title, category, pollingEnabled, refresh }));
  const [collection, setCollection] = useState<SourceCollectionSettings>();
  const [initialCollectionScope, setInitialCollectionScope] = useState<SubscriptionScope>();
  const refreshPending = useRef(false);
  const { busy, error, run } = useAsyncAction();
  const { busy: collectionLoading, error: collectionError, run: readCollection, invalidate: invalidateCollection } = useAsyncAction();
  const capabilities = sourceCapabilities(source);
  const manual = kind === "manual";

  const loadCollection = useCallback(() => readCollection(async (isCurrent) => {
    setCollection(undefined);
    setInitialCollectionScope(undefined);
    const settings = await window.reader.getSourceCollectionSettings(source.id);
    if (!isCurrent()) return;
    setCollection(settings);
    setInitialCollectionScope(settings.scope);
  }), [readCollection, source.id]);
  useEffect(() => {
    void loadCollection();
    return invalidateCollection;
  }, [loadCollection, invalidateCollection]);

  async function save(event: FormEvent) {
    event.preventDefault();
    await run(async (isCurrent) => {
      const attentionChanged = attention !== initialAttention;
      const metadataChanged = title !== initialSettings.title || category !== initialSettings.category ||
        pollingEnabled !== initialSettings.pollingEnabled || refresh !== initialSettings.refresh;
      // Changing the daily view alone must not touch the source revision,
      // subscription checkpoints or an in-flight poll.
      if (!attentionChanged || metadataChanged) await window.reader.updateSourceSettings(source.id, {
        title,
        category,
        kind,
        pollingEnabled: manual ? false : pollingEnabled,
        refreshIntervalMinutes: !manual && pollingEnabled && refresh !== "default" ? Number(refresh) : undefined
      });
      const scopeChanged = Boolean(collection && initialCollectionScope && !sameSubscriptionScope(collection.scope, initialCollectionScope));
      if (scopeChanged && collection) {
        const persisted = await window.reader.updateSourceCollectionScope(source.id, collection.scope);
        refreshPending.current = true;
        if (isCurrent()) {
          setCollection(persisted);
          setInitialCollectionScope(persisted.scope);
        }
      }
      // Scope persistence and its requested refresh are separate steps.
      // Keep the refresh pending on failure so retry does not silently skip
      // it just because the scope itself has already been saved.
      if (manual || !capabilities.canPoll || !pollingEnabled) refreshPending.current = false;
      if (refreshPending.current) await refreshSource();
      if (attentionChanged && isCurrent()) saveSourceAttention(source.id, attention);
      await onSaved();
    });
  }

  async function refreshSource() {
    await onRefresh();
    refreshPending.current = false;
  }

  async function inspectCollectionFacets() {
    await run(async (isCurrent) => {
      const facets = await window.reader.inspectSourceCollectionFacets(source.id);
      if (isCurrent()) setCollection((current) => current ? { ...current, facets } : current);
    });
  }

  function updateCollectionScope(update: (scope: SubscriptionScope) => SubscriptionScope) {
    setCollection((current) => current ? { ...current, scope: update(current.scope) } : current);
  }

  return <Dialog title={`配置「${source.title}」`} onClose={onClose} className="dialog--source-settings">
    <form className="source-settings-form" onSubmit={(event) => void save(event)}>
      <div className="source-settings-body">
        <label>来源名称<input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={120} required autoFocus disabled={busy} /></label>
        <label>关注程度<select value={attention} onChange={event => setAttention(event.target.value as SourceAttention)} disabled={busy}>
          <option value="priority">重点关注 · 今日全部展示</option>
          <option value="normal">普通关注 · 今日预览 {TODAY_PREVIEW_SIZE} 篇</option>
          <option value="occasional">偶尔浏览 · 不在今日展示</option>
        </select></label>
        <label>来源文件夹<input value={category} onChange={(event) => setCategory(event.target.value)} maxLength={60} placeholder="留空则自动归类" disabled={busy} /></label>
        <p className="source-settings-note">来源文件夹仅保存在本机，用于将来源整理为可折叠的分组；它不会过滤文章。</p>
        <p className="source-settings-note">信源类型：{sourceKindLabel(source.kind)}</p>
        <label className="source-settings-toggle"><input type="checkbox" checked={!manual && pollingEnabled} onChange={(event) => setPollingEnabled(event.target.checked)} disabled={manual || !capabilities.canPoll || busy} />自动刷新</label>
        <label>刷新时间<select value={refresh} onChange={(event) => setRefresh(event.target.value as typeof refresh)} disabled={manual || !pollingEnabled || busy}>{REFRESH_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
        {manual && <p className="source-settings-note">分享链接是一次性阅读卡片，不会自动轮询。</p>}
        <label>来源地址<input value={source.url} readOnly aria-readonly="true" /></label>
        {!collection && <fieldset className="source-collection-scope source-collection-load" aria-busy={collectionLoading}>
          <legend>文章收集范围</legend>
          {collectionError ? <>
            <p className="source-collection-error" role="alert" tabIndex={0}>无法读取收集范围。{collectionError}</p>
            <p className="source-settings-note">可重试读取；名称和文件夹仍可保存。</p>
            <button type="button" className="action-button" disabled={busy || collectionLoading} onClick={() => void loadCollection()}>重新读取范围</button>
          </> : <p className="source-settings-note" role="status">正在读取收集范围…</p>}
        </fieldset>}
        {collection && <CollectionScopeEditor
          settings={collection}
          savedScope={initialCollectionScope}
          disabled={busy}
          onInspect={() => void inspectCollectionFacets()}
          onChange={updateCollectionScope}
        />}
        <dl className="source-settings-details"><div><dt>当前状态</dt><dd>{sourceHealthLabel(source)}</dd></div><div><dt>实际连接器</dt><dd>{sourceConnectorLabel(source)}</dd></div></dl>
        {source.lastError && <p className="error">{source.lastError}</p>}
        <p className="source-settings-note">最近成功：{source.lastSuccessfulAt ? new Date(source.lastSuccessfulAt).toLocaleString("zh-CN") : "尚未检查"}；下次检查：{source.nextCheckAt && capabilities.canRefresh ? new Date(source.nextCheckAt).toLocaleString("zh-CN") : "未安排"}</p>
        <div className="source-settings-operations">{capabilities.canRefresh && <button type="button" onClick={() => void run(refreshSource)} disabled={busy}>立即刷新</button>}{capabilities.canCalibrate && <button type="button" onClick={() => void run(onCalibrate)} disabled={busy}>自动校准</button>}{capabilities.canReconnect && <button type="button" onClick={() => void run(onReconnectZhihu)} disabled={busy}>重新登录知乎</button>}<button type="button" className="danger" onClick={() => void run(onDelete)} disabled={busy} title="删除信源及其独有文章，包括收藏；共享文章保留">取消订阅</button></div>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {!busy && refreshPending.current && <p className="source-settings-note" role="status">收集范围已保存，刷新尚未完成。点击“保存配置”可重试。</p>}
      <div className="dialog-actions dialog-actions--fixed"><button type="button" onClick={onClose} disabled={busy}>取消</button><button className="primary" disabled={busy}>{busy ? "正在处理…" : "保存配置"}</button></div>
    </form>
  </Dialog>;
}

type CollectionFacetOption = Facet & { entryCount?: number; retained: boolean };

/** Saved and edited filters remain actionable after their last local article or
 * publisher catalog entry disappears. Catalog metadata takes precedence. */
function collectionFacetOptions(settings: SourceCollectionSettings, retainedFacets: readonly Facet[]): CollectionFacetOption[] {
  const options = new Map<string, CollectionFacetOption>();
  for (const facet of settings.facets) options.set(facetIdentity(facet), { ...facet, retained: false });
  for (const facet of [...retainedFacets, ...settings.scope.facetSelections]) {
    const id = facetIdentity(facet);
    if (!options.has(id)) options.set(id, { ...facet, retained: true });
  }
  return [...options.values()];
}

function CollectionScopeEditor({ settings, savedScope, disabled, onInspect, onChange }: {
  settings: SourceCollectionSettings;
  savedScope?: SubscriptionScope;
  disabled: boolean;
  onInspect: () => void;
  onChange: (update: (scope: SubscriptionScope) => SubscriptionScope) => void;
}) {
  // Choices touched during this edit stay reversible even if a later
  // discovery omits them. Only scope selections are sent when saving.
  const [touchedFacets, setTouchedFacets] = useState<Facet[]>([]);
  const canInspectFacets = settings.facetDiscoveryAvailable === true;
  const facets = collectionFacetOptions(settings, [...(savedScope?.facetSelections || []), ...touchedFacets]);
  if (!canInspectFacets && !facets.length) return null;
  const { scope } = settings;
  const selectedIds = new Set(scope.facetSelections.map(facetIdentity));

  function toggleFacet(facet: Facet) {
    setTouchedFacets((current) => current.some((item) => facetIdentity(item) === facetIdentity(facet))
      ? current : [...current, { scheme: facet.scheme, key: facet.key, label: facet.label }]);
    onChange((current) => {
      const id = facetIdentity(facet);
      const facetSelections = current.facetSelections.some((item) => facetIdentity(item) === id)
        ? current.facetSelections.filter((item) => facetIdentity(item) !== id)
        : [...current.facetSelections, { scheme: facet.scheme, key: facet.key, label: facet.label }];
      return {
        ...current,
        facetSelections,
        history: { mode: "none" }
      };
    });
  }

  return <fieldset className="source-collection-scope">
    <legend>文章收集范围</legend>
    <p className="source-settings-note">文章分类只采用 Feed 或公开归档中已声明的标签；不会根据标题猜测，也不会与“来源文件夹”混用。</p>
    <div className="source-collection-scope__heading">
      <strong>文章分类</strong>
      {canInspectFacets && <button type="button" className="action-button" onClick={onInspect} disabled={disabled}>读取可用分类</button>}
    </div>
    {facets.length > 0 ? <div className="facet-options" role="group" aria-label="文章分类">
      {facets.map((facet) => <label className="facet-option" key={facetIdentity(facet)}>
        <input type="checkbox" checked={selectedIds.has(facetIdentity(facet))} onChange={() => toggleFacet(facet)} disabled={disabled} />
        <span title={facet.label}>{facet.label}</span>{facet.entryCount !== undefined && facet.entryCount > 0 && <em>{facet.entryCount} 篇</em>}
      </label>)}
    </div> : <p className="source-settings-note">尚未发现可验证的文章分类。{canInspectFacets ? "可读取公开归档中的分类标签。" : "此来源将收集全部当前更新。"}</p>}
    <p className="source-settings-note">{scope.facetSelections.length ? `已选 ${scope.facetSelections.length} 个分类；之后只保留匹配的更新。` : "未选择分类：将保留当前 Feed 的全部更新。"}</p>
    {facets.some((facet) => facet.retained && selectedIds.has(facetIdentity(facet))) && <p className="source-settings-note">部分已选分类当前未出现在可用列表中，仍会参与筛选；取消勾选可移除。</p>}

  </fieldset>;
}

export function Dialog({ title, children, onClose, className }: { title: string; children: ReactNode; onClose: () => void; className?: string }) {
  return <ModalSurface className="modal-backdrop" title={title} onClose={onClose}><section className={`dialog${className ? ` ${className}` : ""}`}><header><h2>{title}</h2><button type="button" onClick={onClose} aria-label="关闭">×</button></header>{children}</section></ModalSurface>;
}

const SOURCE_KIND_LABELS = {
  rss: "RSS / Atom / JSON Feed",
  generic: "公开网页",
  manual: "分享链接",
  zhihu: "知乎官方数据",
  zhihu_follow: "知乎关注动态",
  academic: "学术作者更新"
} satisfies Record<SourceKind, string>;

function sourceKindLabel(kind: SourceKind): string {
  return SOURCE_KIND_LABELS[kind];
}

function sourceConnectorLabel(source: Source): string {
  const connectorId = source.connectorId;
  if (!connectorId) return sourceKindLabel(source.kind);
  return isSourceKind(connectorId) ? SOURCE_KIND_LABELS[connectorId] : `内置连接器：${connectorId}`;
}

function isSourceKind(value: string): value is SourceKind {
  return Object.hasOwn(SOURCE_KIND_LABELS, value);
}
