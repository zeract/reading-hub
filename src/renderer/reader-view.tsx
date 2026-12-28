import { MetadataImage } from "./startup-media";
import { InlineOriginal } from "./inline-original";
import { isIncompleteReaderContent } from "../shared/types";
import {ArticleBody} from "./article-body";
import type {ArticleDocument} from "../shared/article-document";
import {readerPresentation} from "../shared/reader-presentation";
import { replaceReaderImageFailure } from "./reader-image-loader";
import { useArticleRewrite } from "./use-article-rewrite";
import { RewriteVersion, RewrittenArticle } from "./article-rewrite";
import { readerLanguageChoices } from "../shared/reader-languages";
import { useReaderVideos } from "./use-reader-videos";
import { type CSSProperties, type FormEvent, type KeyboardEvent, type SyntheticEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {retainReaderImage} from './reader-image-resource';
import type { AiArticleContext, AiProviderId, AiProviderSettings, AiSelectionContext, AiSelectionIntent, Entry, ReaderArticle, ReaderLanguageVariant, Source } from "../shared/types";
import { AppIcon } from "./ui-icons";
import { ModalSurface } from "./modal-surface";
import { DeferredAiMarkdownContent as AiMarkdownContent } from "./deferred-ai-markdown";
import { shouldSubmitAssistantQuestion } from "./assistant-input";
import { isUnclaimedEscape } from "./keyboard-events";
import { buildAiArticleContext, collectAiArticleText } from "./ai-request";
import {articleTextChunks} from "../shared/article-document";
import { newAiRequestId, useAiStreamSubscription, useAiTextStream } from "./ai-stream";
import { errorMessage } from "./errors";
import { useAiProviders } from "./use-ai-providers";
import { AiProviderFeedback } from "./ai-provider-feedback";
import { ReaderPreferenceStatus, useReaderPreferences } from "./reader-preferences-context";
import { useReaderRequest } from "./use-reader-request";
import { useReaderImages } from "./use-reader-images";
import { useReadingProgress } from "./use-reading-progress";
import { useReaderReferences } from "./use-reader-references";
import { normaliseSelectedArticleText, selectedTextLabel, selectionActionQuestion, selectionContext, selectionOverlay, type SelectionOverlay, type SelectionRect } from "./selection-actions";

type AssistantPanelState = "closed" | "minimized" | "open";
type ReaderImagePreview = { src: string; alt: string };
type AssistantSelectionRequest = { id: string; question: string; selection: AiSelectionContext };
type ReaderTextSelection = { text: string; overlay: SelectionOverlay; asking: boolean; request?: AssistantSelectionRequest };
type AiMessage = { id: string; text: string; error?: boolean; streaming?: boolean } & (
  { role: "user" } | { role: "assistant"; provider: Readonly<Pick<AiProviderSettings, "id" | "label">> }
);
type ActiveAiStream = { requestId: string; assistantMessageId: string };

// Content origin alone does not tell us that text is missing.
function originalControls(article: ReaderArticle | undefined, action: ReaderArticle["originalAction"]) {
  const mode = article?.contentMode;
  const notice = isIncompleteReaderContent(mode)
    ? mode === "feed_excerpt" ? "当前仅有节选。" : "当前仅有摘要。"
    : undefined;
  return { notice, canRead: !!article && (action === "refresh" || action === "inline"), inline: action === "inline" };
}

function toSelectionRect(rect: DOMRect): SelectionRect {
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
}

type AiReaderDocument = Pick<ReaderArticle, "title" | "url"> & { document?:ArticleDocument; contentHtml?: string; plainText?: string };

function toAiArticleContext(article: AiReaderDocument, sourceTitle?: string): AiArticleContext {
  const root = article.document ? undefined : new DOMParser().parseFromString(article.contentHtml || "", "text/html").body;
  // Both the side panel and selection helper call this shared path. Capping
  // here keeps their IPC payload within the same bounded contract that the
  // main process enforces before a provider or Codex CLI sees the article.
  return buildAiArticleContext({
    title: article.title,
    url: article.url,
    sourceTitle,
    plainText: article.plainText ?? collectAiArticleText(article.document ? articleTextChunks(article.document) : textNodeValues(root!))
  });
}

/**
 * Translation is deliberately context-free: it must not parse the article DOM
 * or send a title, link, source label, or article excerpt through IPC.
 */
function articlePayloadForAiRequest(article: AiReaderDocument, sourceTitle: string | undefined, selection?: AiSelectionContext): { article?: AiArticleContext } {
  if (selection?.intent === "translate") return {};
  return { article: toAiArticleContext(article, sourceTitle) };
}

function* textNodeValues(root: Node): Generator<string> {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    if (node.nodeValue) yield node.nodeValue;
    node = walker.nextNode();
  }
}

export function ReaderPlaceholder() {
  return <section className="reader-placeholder" aria-label="选择文章开始阅读">
    <div className="reader-placeholder-mark" aria-hidden="true"><AppIcon name="reading" /></div>
    <div><h2>选择一篇文章，开始阅读</h2><p>从左侧列表打开文章。<br />阅读进度与收藏会保留在本机。</p></div>
  </section>;
}

export function ReaderView({ entry, consumeOpen, source, onUpdateEntry, favoriteUpdating, readerOnly, onToggleReaderOnly, onOpenSettings }: {
  entry: Entry;
  consumeOpen?: (entryId: string) => boolean;
  source?: Source;
  onUpdateEntry: (entry: Entry, field: "read" | "favorite", value: boolean) => Promise<boolean>;
  favoriteUpdating: boolean;
  readerOnly: boolean;
  onToggleReaderOnly: () => void;
  onOpenSettings: () => void;
}) {
  const rewrite = useArticleRewrite(entry.id);
  const rewriteVisible = rewrite.visible;
  const [originalPage, setOriginalPage] = useState<{entryId: string; interactive: boolean}>();
  const opening = originalPage?.entryId === entry.id && !rewriteVisible;
  const browsing = opening && originalPage.interactive;
  useEffect(() => { setOriginalPage(undefined); }, [entry.id]);
  const [article, setArticle] = useState<ReaderArticle>();
  // Updating the permitted action alone must not remount the body, reset its
  // scroll position or cancel its media requests.
  const [originalAction, setOriginalAction] = useState<ReaderArticle["originalAction"]>();
  const showArticle = useCallback((next: ReaderArticle) => {
    const { originalAction, ...content } = readerPresentation(next);
    setOriginalAction(originalAction);
    setArticle(content);
  }, []);
  const originalVariant=useRef<ReaderLanguageVariant|undefined>(undefined);
  const suspendedOriginal=useRef<{entryId:string;variant?:ReaderLanguageVariant}|undefined>(undefined);
  const rewriteResult=rewrite.record?.result;
  const rewriteProfile=rewriteResult?.content?.renderProfile||article?.renderProfile||"standard";
  const rewritten=useMemo<ReaderArticle|undefined>(()=>rewriteResult?.content?{entryId:entry.id,title:rewriteResult.sourceTitle,url:rewriteResult.sourceUrl,renderProfile:rewriteProfile,document:rewriteResult.content,contentHtml:""}:undefined,[entry.id,rewriteResult,rewriteProfile]);
  const visibleArticle=rewriteVisible?rewritten:article;
  const aiArticle: AiReaderDocument | undefined = rewriteVisible
    ? rewriteResult && { title: rewriteResult.sourceTitle, url: rewriteResult.sourceUrl, document:rewriteResult.content, plainText:rewriteResult.content?undefined:rewriteResult.markdown || "" }
    : article;
  const [embedded, setEmbedded] = useState(false);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const { preferences } = useReaderPreferences();
  const [assistantState, setAssistantState] = useState<AssistantPanelState>("closed");
  const [imagePreview, setImagePreview] = useState<ReaderImagePreview>();
  const imagePreviewRelease=useRef<(()=>void)|undefined>(undefined);
  useEffect(()=>{if(!imagePreview){imagePreviewRelease.current?.();imagePreviewRelease.current=undefined;}},[imagePreview]);
  useEffect(()=>()=>imagePreviewRelease.current?.(),[]);
  const [textSelection, setTextSelection] = useState<ReaderTextSelection>();
  const selectionAnchor = useRef<{ range: Range; scrollTop: number } | undefined>(undefined);
  const onPositionRestored = useCallback((scrollTop: number) => {
    if (selectionAnchor.current) selectionAnchor.current.scrollTop = scrollTop;
  }, []);
  const [selectionQuestion, setSelectionQuestion] = useState("");
  const [preferredAiProviderId, setPreferredAiProviderId] = useState<AiProviderId>("codex-cli");
  const [languageSwitching, setLanguageSwitching] = useState<string>();
  const [languageSwitchError, setLanguageSwitchError] = useState<string>();
  const articleBodyElement = useRef<HTMLDivElement>(null);
  useReaderVideos(entry.id, visibleArticle, articleBodyElement);
  const visit = useReadingProgress(articleBodyElement, entry, !browsing && !rewriteVisible && !loading ? article : undefined,
    rewriteVisible ? rewriteResult : undefined, onPositionRestored);
  const readerWorkspaceElement = useRef<HTMLDivElement>(null);
  const { documentId, loadImage: loadReaderImage } = useReaderImages(entry.id, visibleArticle, readerWorkspaceElement);
  const references = useReaderReferences(articleBodyElement, visit, documentId);
  const beginArticleRequest = useReaderRequest(entry.id);
  const renderedEntryId = useRef(entry.id);
  const loadedEntryId = useRef<string | undefined>(undefined);
  const checkedExcerpt = useRef(false);
  const [checking, setChecking] = useState(false);
  const [refreshTarget, setRefreshTarget] = useState<string>();
  const refreshing = refreshTarget === documentId;
  const checkingOriginal = checking || opening || refreshing;
  const controls = originalControls(!rewriteVisible && article?.entryId === entry.id ? article : undefined, originalAction);
  const rereadDisabled = checkingOriginal || Boolean(languageSwitching) || references.active;
  // A user interacting with the excerpt keeps it. Never swap underneath
  // a selection, preview, language change or conversation.
  const readingLocal = Boolean(textSelection || imagePreview || languageSwitching || assistantState !== "closed" || references.active);
  useEffect(() => { if (readingLocal) setOriginalPage(undefined); }, [readingLocal]);
  const autoReadEntryId = useRef<string | undefined>(undefined);

  // The request hook invalidates old results during render, before effect
  // cleanup cancels IPC. Reading markers must change at that same boundary.
  if (renderedEntryId.current !== entry.id) {
    renderedEntryId.current = entry.id;
    loadedEntryId.current = undefined;
    autoReadEntryId.current = undefined;
    checkedExcerpt.current = false;
    originalVariant.current=undefined; suspendedOriginal.current=undefined;
  }

  const resetDocumentInteractions = useCallback(() => {
    window.getSelection()?.removeAllRanges();
    selectionAnchor.current = undefined;
    setAssistantState("closed");
    setImagePreview(undefined);
    setTextSelection(undefined);
    setSelectionQuestion("");
  }, []);

  const loadArticle = useCallback(async (variant?:ReaderLanguageVariant) => {
    const request = beginArticleRequest();
    resetDocumentInteractions();
    setLoading(true); setError(undefined); setLanguageSwitchError(undefined); setArticle(undefined); setEmbedded(false);
    try {
      const result = variant ? await window.reader.readEntryLanguageVariant(entry.id,variant.url,request.id,variant.inlineLanguage) : await window.reader.readEntry(entry.id, request.id, false);
      if (!request.isCurrent()) return;
      if (result.kind === "article") { loadedEntryId.current = entry.id; originalVariant.current=variant; showArticle(result.article); }
      else if (result.kind === "embedded") setEmbedded(true);
    } catch (reason) {
      if (request.isCurrent()) setError(errorMessage(reason));
    } finally {
      if (request.isCurrent()) setLoading(false);
      request.finish();
    }
  }, [entry.id, beginArticleRequest, resetDocumentInteractions, showArticle]);

  useEffect(() => { void loadArticle(); }, [loadArticle]);
  useEffect(()=>{
    if(rewriteVisible && article?.entryId===entry.id && (article.document || article.contentHtml)){
      suspendedOriginal.current={entryId:entry.id,variant:originalVariant.current};
      setArticle({...article,document:undefined,contentHtml:""});
    } else if(!rewriteVisible && suspendedOriginal.current){
      const saved=suspendedOriginal.current;suspendedOriginal.current=undefined;
      if(saved.entryId===entry.id)void loadArticle(saved.variant);
    }
  },[rewriteVisible,article,entry.id,loadArticle]);
  // Start only after the initial saved document has committed to the DOM.
  // Do not retry on version restoration or replace an active selection/chat.
  useEffect(() => {
    if (article?.entryId !== entry.id) return;
    if (!refreshing) {
      if (checkedExcerpt.current) return;
      checkedExcerpt.current = true;
      if (!consumeOpen?.(entry.id) || document.hidden || document.querySelector("dialog[open]")) return;
      const excerpt = article.contentMode === "feed_excerpt" && article.savedAt !== undefined;
      const summary = article.contentMode === "feed_summary" && controls.inline;
      if (originalAction === "external" || (!excerpt && !summary)) return;
    }
    if (browsing || rewriteVisible || readingLocal) return;
    const request = beginArticleRequest();
    setChecking(true);
    const intent = refreshing ? true : controls.inline ? "open-excerpt" : "recover-excerpt";
    void window.reader.readEntry(entry.id, request.id, intent).then(result => {
      if (!request.isCurrent()) return;
      if (result.kind === "article" && result.article.entryId === entry.id) {
        const next = result.article;
        if (article.savedAt !== undefined && article.savedAt === next.savedAt && article.contentMode === next.contentMode) {
          setOriginalAction(next.originalAction);
        } else showArticle(next);
      } else if (result.kind === "open-original" && controls.inline) {
        if (!document.hidden && !document.querySelector("dialog[open]")) setOriginalPage({ entryId: entry.id, interactive: false });
      } else if (result.kind === "unchanged") setOriginalAction(result.originalAction);
    }).catch(() => {
      if (request.isCurrent() && refreshing) setLanguageSwitchError("未能更新原页，已保留本地内容。");
    }).finally(() => {
      if (request.isCurrent()) {
        setChecking(false);
        if (refreshing) setRefreshTarget(undefined);
      }
      request.finish();
    });
    return () => {
      request.cancel();
      setChecking(false);
      if (refreshing) setRefreshTarget(undefined);
    };
  }, [article, entry.id, consumeOpen, beginArticleRequest, browsing, rewriteVisible, readingLocal, refreshing, controls.inline, originalAction, showArticle]);

  function rereadOriginal() {
    if (!controls.canRead || rereadDisabled) return;
    resetDocumentInteractions();
    setLanguageSwitchError(undefined);
    if (controls.inline) setOriginalPage({ entryId: entry.id, interactive: false });
    else setRefreshTarget(documentId);
  }

  // Only a successfully committed article counts as reading. Failed extraction
  // or merely launching a restricted original window leaves the card unread.
  useEffect(() => {
    if (!article || loadedEntryId.current !== entry.id || autoReadEntryId.current === entry.id) return;
    autoReadEntryId.current = entry.id;
    if (!entry.read) void onUpdateEntry(entry, "read", true);
  }, [article, entry, onUpdateEntry]);
  useEffect(() => {
    resetDocumentInteractions();
    setLanguageSwitching(undefined);
    setLanguageSwitchError(undefined);
  }, [entry.id, resetDocumentInteractions]);
  useEffect(() => {
    if (!textSelection) return;
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (isUnclaimedEscape(event) && !document.querySelector("dialog[open]")) {
        event.preventDefault();
        setTextSelection(undefined);
      }
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [textSelection]);
  const hasTextSelection = Boolean(textSelection);
  useEffect(() => {
    if (!hasTextSelection) { selectionAnchor.current = undefined; return; }
    const workspace = readerWorkspaceElement.current;
    if (!workspace) return;
    let animation: number | undefined;
    const reposition = () => {
      if (animation !== undefined) return;
      animation = window.requestAnimationFrame(() => {
        animation = undefined;
        const range = selectionAnchor.current?.range;
        if (!range || !workspace.isConnected || !workspace.contains(range.commonAncestorContainer)) return;
        const bounds = workspace.getBoundingClientRect();
        const frame = { left: Math.max(0, bounds.left), top: Math.max(0, bounds.top), right: Math.min(window.innerWidth, bounds.right), bottom: Math.min(window.innerHeight, bounds.bottom) };
        const overlay = selectionOverlay(Array.from(range.getClientRects()).map(toSelectionRect), frame);
        if (overlay) setTextSelection(current => current && JSON.stringify(current.overlay) !== JSON.stringify(overlay) ? { ...current, overlay } : current);
      });
    };
    // Retain a DOM range after native selection is cleared. Reflow must change
    // placement, not the request identity or the already generated answer.
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(reposition);
    observer?.observe(workspace);
    const scroll = workspace.querySelector(".reader-scroll");
    if (scroll) observer?.observe(scroll);
    if (articleBodyElement.current) observer?.observe(articleBodyElement.current);
    window.addEventListener("resize", reposition);
    reposition();
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", reposition);
      if (animation !== undefined) window.cancelAnimationFrame(animation);
    };
  }, [hasTextSelection, entry.id, rewriteVisible]);

  const displayed = article || entry;
  const date = displayed.publishedAt ? new Intl.DateTimeFormat("zh-CN", { dateStyle: "long" }).format(displayed.publishedAt) : undefined;
  function previewImage(image: HTMLImageElement) {
    const src = image.currentSrc || image.src;
    if (src) {imagePreviewRelease.current?.();imagePreviewRelease.current=retainReaderImage(src);setImagePreview({ src, alt: image.alt || "文章图片" });}
  }
  function handleContentClick(event: SyntheticEvent<HTMLElement>) {
    const target = event.target;
    const image = target instanceof HTMLImageElement
      ? target
      : target instanceof Element ? target.closest("img[data-reader-zoomable='true']") : null;
    if (image instanceof HTMLImageElement) {
      event.preventDefault();
      previewImage(image);
      return;
    }
    if (references.activate(target)) {
      event.preventDefault();
      setTextSelection(undefined);
      return;
    }
    const link = target instanceof Element ? target.closest("a[href]") as HTMLAnchorElement | null : null;
    if (!link) return;
    event.preventDefault();
    setTextSelection(undefined);
    void window.reader.openExternal(link.href);
  }
  function handleContentKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "Enter" && event.key !== " ") return;
    const target = event.target;
    const image = target instanceof HTMLImageElement
      ? target
      : target instanceof Element ? target.closest("img[data-reader-zoomable='true']") : null;
    if (image instanceof HTMLImageElement) {
      event.preventDefault();
      previewImage(image);
    } else if (target instanceof Element && target.closest("[data-reader-ref]")) {
      handleContentClick(event);
    }
  }
  function captureArticleSelection() {
    const root = rewriteVisible ? readerWorkspaceElement.current?.querySelector(".reader-rewritten .article-body") : articleBodyElement.current;
    const workspace = readerWorkspaceElement.current;
    const selection = window.getSelection();
    if (!root || !workspace || !selection || selection.isCollapsed || !selection.rangeCount) {
      setTextSelection(undefined);
      return;
    }
    const range = selection.getRangeAt(0);
    if (!root.contains(range.commonAncestorContainer)) {
      setTextSelection(undefined);
      return;
    }
    const text = normaliseSelectedArticleText(selection.toString());
    const frame = toSelectionRect(workspace.getBoundingClientRect());
    const overlay = selectionOverlay(Array.from(range.getClientRects()).map(toSelectionRect), frame);
    if (!text || !overlay) {
      setTextSelection(undefined);
      return;
    }
    // A text selection starts an in-context reading flow. Keep its anchor and
    // answer unobscured instead of competing with an already-open side panel.
    setAssistantState((state) => state === "open" ? "minimized" : state);
    setSelectionQuestion("");
    // Scroll events may be delivered after the mouseup at the new position.
    // Dismiss only for movement *after* selection, excluding layout restoration.
    selectionAnchor.current = { range: range.cloneRange(), scrollTop: root.closest(".reader-scroll")?.scrollTop ?? 0 };
    setTextSelection({ text, overlay, asking: false });
  }
  function askAboutSelection(intent: Exclude<AiSelectionIntent, "ask">) {
    if (!textSelection) return;
    const question = selectionActionQuestion(intent);
    if (!question) return;
    window.getSelection()?.removeAllRanges();
    setTextSelection((current) => current ? { ...current, asking: false, request: { id: newAiRequestId(), question, selection: selectionContext(current.text, intent) } } : current);
  }
  function revealSelectionQuestion() {
    setTextSelection((current) => current ? { ...current, asking: true, request: undefined } : current);
  }
  function submitSelectionQuestion(event: FormEvent) {
    event.preventDefault();
    if (!textSelection) return;
    const question = selectionActionQuestion("ask", selectionQuestion);
    if (!question) return;
    window.getSelection()?.removeAllRanges();
    setTextSelection((current) => current ? { ...current, asking: false, request: { id: newAiRequestId(), question, selection: selectionContext(current.text, "ask") } } : current);
    setSelectionQuestion("");
  }
  function clearTextSelection() {
    window.getSelection()?.removeAllRanges();
    setTextSelection(undefined);
    setSelectionQuestion("");
  }
  function handleContentError(event: SyntheticEvent<HTMLElement>) {
    const image = event.target instanceof HTMLImageElement ? event.target : undefined;
    if (!image) return;
    const originalUrl = image.currentSrc || image.src;
    if (!originalUrl || image.dataset.readerProxyTried === "1") {
      replaceBrokenImage(image);
      return;
    }
    image.dataset.readerProxyTried = "1";
    loadReaderImage(image, originalUrl, () => replaceBrokenImage(image));
  }
  function replaceBrokenImage(image: HTMLImageElement) {
    replaceReaderImageFailure(image,entry.url,image.dataset.imageFailure);
  }
  function openEmbedded() {
    void window.reader.openEmbeddedEntry(entry.id).catch((reason) => setError(errorMessage(reason)));
  }
  async function switchLanguage(variant: ReaderLanguageVariant) {
    const { url, inlineLanguage } = variant;
    if (!article || languageSwitching || (url === article.url && (!inlineLanguage || inlineLanguage === article.activeLanguage))) return;
    const request = beginArticleRequest();
    setLanguageSwitching(`${url}|${inlineLanguage || ""}`);
    setLanguageSwitchError(undefined);
    try {
      const next = await window.reader.readEntryLanguageVariant(entry.id, url, request.id, inlineLanguage);
      if (!request.isCurrent()) return;
      if (next.kind === "cancelled") return;
      window.getSelection()?.removeAllRanges();
      originalVariant.current=variant;
      showArticle(next.article);
      setEmbedded(false);
      resetDocumentInteractions();
    } catch (reason) {
      if (request.isCurrent()) setLanguageSwitchError(errorMessage(reason));
    } finally {
      if (request.isCurrent()) setLanguageSwitching(undefined);
      request.finish();
    }
  }

  const readerStyle = { "--reader-font-scale": String(preferences.fontScale) } as CSSProperties & Record<"--reader-font-scale", string>;
  const toggleAssistant = () => {
    if (!aiArticle) return;
    setAssistantState((state) => state === "open" ? "minimized" : "open");
  };
  const assistantVisible = assistantState === "open";
  const assistantMounted = assistantState !== "closed";
  const languageVariants = readerLanguageChoices(article?.languageVariants || [], article?.url || entry.url, article?.activeLanguage);
  const hasLanguageVariants = languageVariants.length > 1 || languageVariants.some(item => item.url !== article?.url || item.language !== article?.activeLanguage);

  return <section className={`reader-view reader--${visibleArticle?.renderProfile || "standard"}`} data-reader-preset={preferences.preset} style={readerStyle} aria-label="应用内阅读器">
    <div className="reader-heading">
    <header className="reader-toolbar">
      <RewriteVersion state={rewrite} onSelect={(visible)=>{
      if (visible === rewriteVisible) return;
      setOriginalPage(undefined);resetDocumentInteractions();rewrite.setVisible(visible);
    }}/>
      <div className="reader-toolbar-center">
        {hasLanguageVariants && <div className="reader-toolbar-settings">
          <div className="reader-language-switcher" role="group" aria-label="文章语言版本">
            {languageVariants.map((variant) => {
              const matchingLanguageCount = languageVariants.filter((candidate) => candidate.language === variant.language).length;
              const active = variant.inlineLanguage ? variant.url === article?.url && variant.inlineLanguage === article?.activeLanguage : variant.url === article?.url || (matchingLanguageCount === 1 && variant.language === article?.activeLanguage);
              return <button
                type="button"
                key={`${variant.url}|${variant.inlineLanguage || ""}`}
                className={active ? "selected" : ""}
                aria-pressed={active}
                disabled={active || Boolean(languageSwitching) || rewriteVisible}
                title={active ? `当前：${variant.label}` : `切换为${variant.label}`}
                onClick={() => void switchLanguage(variant)}
              >{languageSwitching === `${variant.url}|${variant.inlineLanguage || ""}` ? "…" : variant.label}</button>;
            })}
          </div>
        </div>}
        {languageSwitchError && <span className="reader-language-error" role="status" title={languageSwitchError}>{languageSwitchError}</span>}
      </div>
      <div className="reader-toolbar-actions">
        <button type="button" className={`toolbar-icon-button favorite-button${entry.favorite ? " is-favorite" : ""}`} aria-pressed={entry.favorite} aria-label={entry.favorite ? "取消收藏" : "收藏文章"} title={entry.favorite ? "取消收藏" : "收藏文章"} disabled={favoriteUpdating} onClick={() => void onUpdateEntry(entry, "favorite", !entry.favorite)}><AppIcon name="favorite"/></button>
        <button type="button" className="toolbar-icon-button ai-toggle" aria-pressed={assistantVisible} aria-label={assistantVisible ? "最小化 AI 学习" : "打开 AI 学习"} title={assistantVisible ? "最小化 AI 学习" : "打开 AI 学习"} disabled={!aiArticle || browsing} onClick={toggleAssistant}><AppIcon name="ai"/></button>
        <button type="button" className="toolbar-icon-button reader-focus-toggle" aria-pressed={readerOnly} aria-label={readerOnly ? "退出沉浸阅读" : "仅保留阅读栏"} title={readerOnly ? "退出沉浸阅读" : "仅保留阅读栏"} onClick={onToggleReaderOnly}><AppIcon name="expand"/></button>
        {controls.canRead && !controls.notice && <button type="button" className="toolbar-icon-button" aria-label="重新读取原页" title="重新读取原页"
          disabled={rereadDisabled} onClick={rereadOriginal}><AppIcon name="refresh"/></button>}
        <button type="button" className="toolbar-icon-button external-button" aria-label="在浏览器中打开原文" title="在浏览器中打开原文" onClick={() => void window.reader.openExternal(article?.url || entry.url)}><AppIcon name="external"/></button>
      </div>
    </header>
    <ReaderPreferenceStatus />
    </div>
    <div ref={readerWorkspaceElement} className={`reader-workspace ${assistantVisible && aiArticle ? "reader-workspace--assistant" : ""}`}>
      {opening && !readingLocal && <InlineOriginal key={entry.id} entryId={entry.id} url={entry.url}
        interactive={browsing}
        onInteraction={() => setOriginalPage({entryId: entry.id, interactive: true})}
        onClose={message => { setOriginalPage(undefined); setLanguageSwitchError(message); }}
        onSaved={original => {
          if (renderedEntryId.current !== original.entryId) return;
          setOriginalPage(undefined);
          showArticle(original);
        }}/>}
      <div className="reader-scroll" hidden={browsing} {...references.events} onScroll={textSelection ? event => {
        if (event.currentTarget.scrollTop !== selectionAnchor.current?.scrollTop) clearTextSelection();
      } : undefined}>
        {!rewriteVisible && loading && <div className="reader-loading" role="status"><span className="loading-mark" /><p>正在准备适合阅读的正文…</p></div>}
        {!rewriteVisible && !loading && embedded && <div className="reader-embedded"><h1>{entry.title}</h1><p>该站点不允许自动提取正文，原文已在 Reading Hub 的受限窗口中打开。该窗口不使用外部浏览器，也不会复用登录态。</p><button type="button" className="primary-action" onClick={() => void loadArticle()}>重新打开原文</button></div>}
        {!rewriteVisible && !loading && error && <div className="reader-failure"><h1>{entry.title}</h1><p>{error}</p><div><button type="button" className="primary-action" onClick={() => void loadArticle()}>重试</button><button type="button" onClick={openEmbedded}>在应用内打开原文</button></div></div>}
        <RewrittenArticle state={rewrite} bodyRef={articleBodyElement} bodyProps={{onErrorCapture:handleContentError,onClick:handleContentClick,onKeyDown:handleContentKeyDown,onKeyUp:captureArticleSelection,onMouseUp:captureArticleSelection}}/>
        {!rewriteVisible && !loading && article && <article key={documentId} className="reader-article" hidden={rewriteVisible} onErrorCapture={handleContentError}>
          <header>
            <p className="reader-byline">
              <span>{source?.title || "已保存内容"}</span>
              {(article.author || date) && <span>{article.author}{article.author && date ? " · " : ""}{date}</span>}
            </p>
            <h1>{article.title}</h1>
          </header>
          {controls.notice && <aside className="reader-content-notice" role="note">
            <span>{controls.notice}</span>
            {controls.canRead && <button type="button" className="action-button" aria-label="重新读取原页"
              disabled={rereadDisabled} onClick={rereadOriginal}>
              {checkingOriginal ? "正在读取原页…" : "重新读取原页"}
            </button>}
          </aside>}
          <div>
              {article.coverImageUrl && !article.document?.cover && <button type="button" className="reader-cover-button" onClick={(event) => {
                const image = event.currentTarget.querySelector("img");
                if (image) previewImage(image);
              }} aria-label="放大封面图片"><MetadataImage className="reader-cover" src={article.coverImageUrl} /></button>}
              <ArticleBody bodyRef={articleBodyElement} document={article.document} html={article.contentHtml} sourceUrl={article.url} onClick={handleContentClick} onKeyDown={handleContentKeyDown} onKeyUp={captureArticleSelection} onMouseUp={captureArticleSelection} />
          </div>
        </article>}
      </div>
      {references.controls}
      {textSelection && <div className="reader-selection-underlines" aria-hidden="true">{textSelection.overlay.underlines.map((underline, index) => <span key={`${underline.left}-${underline.top}-${index}`} style={{ left: underline.left, top: underline.top, width: underline.width }} />)}</div>}
      {textSelection && <section className="reader-selection-toolbar" role="toolbar" aria-label="所选文字操作" style={{ left: textSelection.overlay.toolbarLeft, top: textSelection.overlay.toolbarTop }}>
        {!textSelection.asking ? <>
          <button type="button" onClick={() => askAboutSelection("translate")}>翻译</button>
          <button type="button" onClick={() => askAboutSelection("explain")}>解释</button>
          <button type="button" onClick={revealSelectionQuestion}>提问</button>
          <button type="button" className="selection-cancel" onClick={clearTextSelection} aria-label="取消所选文字操作">×</button>
        </> : <form onSubmit={submitSelectionQuestion}>
          <input value={selectionQuestion} onChange={(event) => setSelectionQuestion(event.target.value)} placeholder="问所选文字…" maxLength={600} autoFocus />
          <button type="submit" disabled={!selectionQuestion.trim()}>发送</button>
          <button type="button" className="selection-cancel" onClick={clearTextSelection} aria-label="取消所选文字提问">×</button>
        </form>}
      </section>}
      {textSelection?.request && aiArticle && <SelectionAssistantCard
        request={textSelection.request}
        overlay={textSelection.overlay}
        article={aiArticle}
        sourceTitle={source?.title}
        preferredProviderId={preferredAiProviderId}
        onClose={clearTextSelection}
        onOpenSettings={() => { clearTextSelection(); onOpenSettings(); }}
      />}
      {assistantMounted && aiArticle && <ReaderAssistant
        article={aiArticle}
        sourceTitle={source?.title}
        providerId={preferredAiProviderId}
        onProviderChange={setPreferredAiProviderId}
        minimized={assistantState === "minimized"}
        onMinimize={() => setAssistantState("minimized")}
        onClose={() => setAssistantState("closed")}
        onOpenSettings={onOpenSettings}
      />}
      {assistantState === "minimized" && aiArticle && <button type="button" className="assistant-launcher" onClick={() => setAssistantState("open")} aria-label="恢复 AI 学习助手" title="恢复 AI 学习助手">✦</button>}
    </div>
    {imagePreview && <ImagePreview image={imagePreview} onClose={() => setImagePreview(undefined)} />}
  </section>;
}

function SelectionAssistantCard({ request, overlay, article, sourceTitle, preferredProviderId, onClose, onOpenSettings }: {
  request: AssistantSelectionRequest;
  overlay: SelectionOverlay;
  article: AiReaderDocument;
  sourceTitle?: string;
  preferredProviderId: AiProviderId;
  onClose: () => void;
  onOpenSettings: () => void;
}) {
  const { providers, status: providerState, error: providerError, reload: reloadProviders } = useAiProviders();
  const startedSelectionRequest = useRef<string | undefined>(undefined);
  const { text: answer, busy, error: streamError, reset, start } = useAiTextStream();
  const provider = useMemo(() => providers.find((item) => item.id === preferredProviderId && item.configured)
    || providers.find((item) => item.configured), [preferredProviderId, providers]);
  const cardStyle: CSSProperties = {
    left: overlay.cardLeft,
    top: overlay.cardTop,
    width: overlay.cardWidth,
    maxHeight: overlay.cardMaxHeight
  };

  useEffect(() => {
    if (startedSelectionRequest.current === request.id || providerState !== "ready") return;
    if (!provider) {
      startedSelectionRequest.current = request.id;
      reset();
      return;
    }
    startedSelectionRequest.current = request.id;
    const requestId = newAiRequestId();
    void start({
      requestId,
      request: {
        provider: provider.id,
        question: request.question,
        selection: request.selection,
        ...articlePayloadForAiRequest(article, sourceTitle, request.selection)
      }
    });
  }, [article.contentHtml, article.title, article.url, provider, providerState, request, reset, sourceTitle, start]);

  const excerpt = request.selection.text.length > 260 ? `${request.selection.text.slice(0, 260)}…` : request.selection.text;
  const unconfigured = providerState === "ready" && !provider;
  const error = unconfigured ? "尚未配置可用的 AI 服务，请先打开 AI 设置。" : streamError;
  return <aside className="selection-assistant-card" data-placement={overlay.placement} style={cardStyle} aria-label={`${selectedTextLabel(request.selection.intent)}结果`}>
    <header>
      <div><p>{selectedTextLabel(request.selection.intent)}</p><strong>{provider?.label || "AI 学习"}</strong></div>
      <button type="button" onClick={onClose} aria-label="关闭所选文字回答">×</button>
    </header>
    <blockquote>“{excerpt}”</blockquote>
    <div className="selection-assistant-answer" aria-live="polite" aria-busy={busy || providerState === "loading"}>
      <AiProviderFeedback status={providerState} error={providerError} onRetry={() => void reloadProviders()} />
      {busy && !answer && <p className="ai-streaming-status">{request.selection.intent === "translate" ? "正在翻译所选文字…" : "正在结合文章上下文生成…"}</p>}
      {answer && <AiMarkdownContent text={answer} />}
      {error && <p className="selection-assistant-error">{error}</p>}
    </div>
    {unconfigured && <button type="button" className="selection-assistant-settings" onClick={onOpenSettings}>打开 AI 设置</button>}
  </aside>;
}

function ImagePreview({ image, onClose }: { image: ReaderImagePreview; onClose: () => void }) {
  return <ModalSurface className="reader-image-lightbox" title={image.alt} onClose={onClose} dismissOnBackdrop>
    <section className="reader-image-lightbox__frame">
      <button type="button" className="reader-image-lightbox__close" onClick={onClose} aria-label="关闭图片预览">×</button>
      <img src={image.src} alt={image.alt} />
    </section>
  </ModalSurface>;
}

function ReaderAssistant({ article, sourceTitle, providerId, onProviderChange, minimized, onMinimize, onClose, onOpenSettings }: {
  article: AiReaderDocument;
  sourceTitle?: string;
  providerId: AiProviderId;
  onProviderChange: (providerId: AiProviderId) => void;
  minimized: boolean;
  onMinimize: () => void;
  onClose: () => void;
  onOpenSettings: () => void;
}) {
  const { providers, status: providerState, error: providerError, reload: reloadProviders } = useAiProviders();
  const [question, setQuestion] = useState("");
  const [messages, setMessages] = useState<AiMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const activeStream = useRef<ActiveAiStream | undefined>(undefined);
  const messagesElement = useRef<HTMLDivElement>(null);

  const selected = providers.find((provider) => provider.id === providerId);
  useEffect(() => {
    const active = providers.find((provider) => provider.id === providerId) || providers[0];
    if (active && active.id !== providerId) onProviderChange(active.id);
  }, [providers, providerId, onProviderChange]);
  const { fail: failStream } = useAiStreamSubscription((event) => {
    const active = activeStream.current;
    if (!active || active.requestId !== event.requestId) return;
    if (event.type === "delta") {
      setMessages((current) => current.map((message) => message.id === active.assistantMessageId
        ? { ...message, text: `${message.text}${event.text}` }
        : message));
      return;
    }
    activeStream.current = undefined;
    setBusy(false);
    if (event.type === "complete") {
      setMessages((current) => current.map((message) => message.id === active.assistantMessageId
        ? { ...message, text: event.answer.text, streaming: false }
        : message));
      return;
    }
    setMessages((current) => current.map((message) => message.id === active.assistantMessageId
      ? { ...message, text: message.text ? `${message.text}\n\n生成中断：${event.message}` : event.message, error: true, streaming: false }
      : message));
  }, () => activeStream.current?.requestId);
  useEffect(() => () => {
    const active = activeStream.current;
    activeStream.current = undefined;
    if (active) void window.reader.cancelAiStream(active.requestId).catch(() => undefined);
  }, []);
  useEffect(() => {
    const element = messagesElement.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [messages]);

  function switchProvider(nextId: AiProviderId) {
    onProviderChange(nextId);
    setError(undefined);
  }

  async function startQuestion(textValue: string, selection?: AiSelectionContext) {
    const text = textValue.trim();
    if (!text || activeStream.current || providerState !== "ready" || !selected) return;
    if (!selected?.configured) {
      setError(selected?.requiresApiKey ? "请先在设置中配置 API Key。" : "未检测到本机 Codex CLI。请安装并登录后重试。");
      onOpenSettings();
      return;
    }
    const provider = { id: selected.id, label: selected.label };
    setQuestion(""); setBusy(true); setError(undefined);
    const requestId = newAiRequestId();
    const assistantMessageId = newAiRequestId();
    activeStream.current = { requestId, assistantMessageId };
    const displayText = selection
      ? `${selectedTextLabel(selection.intent)}\n\n“${selection.text}”\n\n${text}`
      : text;
    setMessages((current) => [...current, { id: newAiRequestId(), role: "user", text: displayText }, { id: assistantMessageId, role: "assistant", provider, text: "", streaming: true }]);
    try {
      await window.reader.startAiStream({
        requestId,
        request: {
          provider: provider.id,
          question: text,
          selection,
          ...articlePayloadForAiRequest(article, sourceTitle, selection)
        }
      });
    } catch (reason) {
      failStream(requestId, errorMessage(reason));
    }
  }

  async function ask(event: FormEvent) {
    event.preventDefault();
    await startQuestion(question);
  }

  function submitOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!shouldSubmitAssistantQuestion(event.key, event.shiftKey, event.nativeEvent.isComposing)) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  }

  return <aside className={`reader-ai-panel${minimized ? " is-minimized" : ""}`} aria-label="AI 学习助手" aria-hidden={minimized}>
    <header><div><strong>AI 学习助手</strong><p>提问时才会发送当前文章的文本摘录。</p></div><div className="assistant-header-actions"><button type="button" className="panel-icon-button" onClick={onMinimize} aria-label="最小化 AI 学习助手" title="最小化">−</button><button type="button" className="panel-icon-button" onClick={onClose} aria-label="关闭 AI 学习助手" title="关闭">×</button></div></header>
    <div className="ai-provider-row"><label htmlFor="ai-provider">服务</label><select id="ai-provider" value={providerId} onChange={(event) => switchProvider(event.target.value as AiProviderId)} disabled={busy || providerState !== "ready"}>{providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.label}</option>)}</select><button type="button" className="action-button" onClick={onOpenSettings} disabled={busy}>设置</button></div>
    <AiProviderFeedback status={providerState} error={providerError} onRetry={() => void reloadProviders()} />
    {selected?.availabilityMessage && <p className="ai-provider-note">{selected.availabilityMessage}</p>}
    {error && <p className="error ai-error">{error}</p>}
    <div className="ai-messages" aria-live="polite" aria-busy={busy} ref={messagesElement}>{!messages.length && <p className="ai-empty">可以让 AI 解释概念、公式推导、例子或文章中的论证。回答不会保存到数据库。</p>}{messages.map((message) => <div key={message.id} className={`ai-message ${message.role}${message.error ? " error" : ""}${message.streaming ? " is-streaming" : ""}`}><strong>{message.role === "user" ? "你" : message.provider.label}</strong>{message.streaming && !message.text ? <p className="ai-streaming-status">正在生成…</p> : <AiMarkdownContent text={message.text} showRecovery={message.role === "assistant"} />}</div>)}</div>
    <form className="ai-question" onSubmit={(event) => void ask(event)}><label htmlFor="ai-question">向文章提问（Enter 发送，Shift+Enter 换行）</label><textarea id="ai-question" value={question} onChange={(event) => setQuestion(event.target.value)} onKeyDown={submitOnEnter} placeholder="例如：请用直觉解释这个公式的含义" disabled={busy} /><button className="primary" disabled={busy || providerState !== "ready" || !selected || !question.trim()}>{busy ? "回答中…" : "发送问题"}</button></form>
  </aside>;
}
