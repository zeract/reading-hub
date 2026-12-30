import { pathToFileURL } from "node:url";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { app, BrowserWindow } from "electron";
import katex from "katex";

const require = createRequire(import.meta.url);
const mathjax = require("mathjax");

console.log("Reading Hub visual audit: starting Electron layout checks");

const root = path.resolve(import.meta.dirname, "..");
// A running development app owns its normal Chromium profile. Visual checks are
// deterministic fixtures, so they neither need nor should contend for that
// profile's SingletonLock.
app.setPath("userData", path.join(tmpdir(), `reading-hub-visual-audit-${process.pid}`));
const css = (await readFile(path.join(root, "src/renderer/styles.css"), "utf8")).replaceAll("./fonts/", `${pathToFileURL(path.join(root, "src/renderer/fonts")).href}/`);
const fixturePath = path.join(await mkdtemp(path.join(tmpdir(), "reading-hub-visual-page-")), "index.html");
// The renderer loads KaTeX's own stylesheet before our reader overrides.
// Include both here and render formulas with KaTeX itself so geometry checks
// exercise the same DOM/CSS contract that users see.
const katexCss = (await readFile(path.join(root, "node_modules/katex/dist/katex.min.css"), "utf8")).replaceAll("url(fonts/", `url(${pathToFileURL(path.join(root, "node_modules/katex/dist/fonts")).href}/`);
const outputDirectory = process.env.READING_HUB_VISUAL_OUTPUT;
const { initialMainWindowSize } = require(path.join(root, "dist/main/main/main-window-lifecycle.js"));
const viewports = [
  { name: "compact", width: 1024, height: 768, zoom: 1 },
  { name: "small-display", ...initialMainWindowSize({ width: 1180, height: 800 }), zoom: 1 },
  { name: "medium", width: 1280, height: 800, zoom: 1 },
  { name: "default", ...initialMainWindowSize({ width: 1920, height: 960 }), zoom: 1 },
  { name: "wide-large-text", width: 1440, height: 900, zoom: 1.25 },
  { name: "ultra-wide", width: 1720, height: 960, zoom: 1 },
  // Reader preferences affect the article independently of Chromium zoom.
  { name: "reader-large", width: 1280, height: 800, zoom: 1, fontScale: 1.25 },
  { name: "reader-compact", width: 1720, height: 960, zoom: 1, preset: "compact" },
  { name: "reader-compact-large", width: 1024, height: 768, zoom: 1, preset: "compact", fontScale: 1.25 }
];

function page(mathJaxSvg, { preset = "reading", fontScale = 1 }) {
  const largeImage = "data:image/svg+xml," + encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' width='1800' height='900'><rect width='100%' height='100%' fill='#d6cec0'/><text x='70' y='160' fill='#1b1b17' font-size='96'>Reading Hub visual fixture</text></svg>");
  const previewItems = Array.from({ length: 10 }, (_value, index) => `<div role="listitem"><strong>这是一个用于测试预览弹窗标题截断的非常长条目名称 ${index + 1}，不应造成横向滚动</strong><span>https://example.com/a-very-long-preview-entry-${index + 1}-that-must-stay-within-the-dialog-width</span></div>`).join("");
  const formula = (id, tex, tag) => `<span class="katex-display" data-reader-equation="true" id="${id}"><span class="reader-equation"><span class="reader-equation__viewport"><span class="reader-equation__content">${katex.renderToString(tex, { displayMode: false, throwOnError: true, strict: "ignore" })}</span></span>${tag ? `<span class="reader-equation__tag">(${tag})</span>` : ""}</span></span>`;
  const normalFormula = formula("formula-normal", String.raw`\begin{aligned}
    q_i &= \frac{x_i}{y_i}\\
    z_i &= q_i + 1
  \end{aligned}`, "13");
  // Exercise horizontal scrolling even at 16px in the widest reading column.
  const wideFormula = formula("formula-wide", String.raw`\begin{aligned}
    \operatorname{softmax}(W_4 x + b_4) + W_3\bigl(\operatorname{SiTU}(W_1x;\beta_1)\odot\operatorname{softcap}(W_2x;\beta_2)\bigr)
      &+ \sum_{i=1}^{n}\frac{\alpha_i\,\underbrace{x_i}_{\text{long scientific expression}}}{\sqrt{1+\lambda_i^2}}\\
      &+ \frac{\prod_{j=1}^{m}(a_j+b_j+c_j+d_j+e_j+f_j+g_j+h_j)}{\sum_{k=1}^{m}(u_k+v_k+w_k)}
  \end{aligned}`, "14");
  const mathJaxFormula = `<span class="katex-display" data-reader-equation="true" id="formula-mathjax"><span class="reader-equation reader-equation--mathjax"><span class="reader-equation__viewport"><span class="reader-equation__content">${mathJaxSvg}</span></span><span class="reader-equation__tag">(15)</span></span></span>`;
  // Keep the taxonomy editor in the visual fixture as well. Its controls are
  // intentionally hidden but still laid out, so the audit catches grid,
  // scrolling and 125%-zoom regressions without obscuring the reader fixture.
  const collectionScopeFixture = `<section class="dialog" id="collection-dialog" style="visibility:hidden;position:fixed;left:16px;top:16px"><form class="source-settings-form"><fieldset class="source-collection-scope" id="collection-scope"><legend>文章收集范围</legend><p class="source-settings-note">文章分类只采用 Feed 或公开归档中已声明的标签；不会根据标题猜测。</p><div class="source-collection-scope__heading"><strong>文章分类</strong><button type="button">读取可用分类</button></div><div class="facet-options" id="collection-facet-options"><label class="facet-option"><input type="checkbox" checked><span>Machine Learning and long scientific systems label</span><em>1,200 篇</em></label><label class="facet-option"><input type="checkbox"><span>系统与性能优化</span><em>682 篇</em></label><label class="facet-option"><input type="checkbox"><span>AI 工程</span><em>435 篇</em></label><label class="facet-option"><input type="checkbox"><span>分布式训练</span><em>221 篇</em></label><label class="facet-option"><input type="checkbox"><span>数据科学</span><em>128 篇</em></label><label class="facet-option"><input type="checkbox"><span>Rust</span><em>83 篇</em></label><label class="facet-option"><input type="checkbox"><span>GPU</span><em>71 篇</em></label><label class="facet-option"><input type="checkbox"><span>其它长分类名称</span><em>50 篇</em></label></div><div class="history-options" id="collection-history-options"><strong>历史文章</strong><label><input type="radio" name="history" checked>只收集当前 Feed（默认）</label><label><input type="radio" name="history">按所选分类补充公开历史</label><label><input type="radio" name="history">补充全部公开历史（不筛选分类）</label><label class="history-limit">最多导入<select><option>100 篇</option></select></label></div></fieldset></form></section>`;
  const entryFixture = `
    <article class="entry-card selected read">
      <button class="entry-main">
        <div class="entry-copy">
          <h2>这是一个在窄窗口和大字号下仍必须限制为两行显示的非常长的文章标题测试样例</h2>
          <p class="summary">这是用于验证文章摘要在时间线卡片内会随可用列宽安全截断的长文本。它不能越过卡片边界，也不能无限增高，应在两行之后明确以省略效果收束，保持列表浏览时的视觉节奏和可读性。</p>
        </div>
        <img src="${largeImage}" alt="" />
        <p class="entry-source"><span class="entry-attribution">用于检查截断的超长来源名称 · 合成作者与版权归属信息</span> <span class="entry-date">收集于 2026年11月18日</span></p>
      </button>
      <button class="action-button entry-action-favorite" aria-label="收藏" aria-pressed="false">☆</button>
    </article>
    <article class="entry-card">
      <button class="entry-main">
        <div class="entry-copy"><h2>另一篇待读文章</h2></div>
        <p class="entry-source"><span class="entry-attribution">测试来源</span> <span class="entry-date">昨天</span></p>
      </button>
      <button class="action-button entry-action-favorite" aria-label="收藏" aria-pressed="true">★</button>
    </article>`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>${katexCss}\n${css}</style></head><body>
    <main class="shell" id="shell"><header class="app-titlebar" id="app-titlebar"><div class="app-titlebar-actions"><button class="app-titlebar-button" aria-label="收起来源"><svg viewBox="0 0 24 24"><rect x="3.5" y="4" width="17" height="16" rx="2"/><path d="M9 4v16M12.5 9h4"/></svg></button><button class="app-titlebar-button" aria-label="刷新"><svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0 1.1 4M20 5v6h-6"/></svg></button><button class="app-titlebar-button app-titlebar-add" aria-label="添加来源"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></button></div></header><aside class="sidebar" id="source-sidebar"><nav class="library-nav" id="library-nav"><div class="section-title" id="library-heading">阅读</div><button class="library-filter selected"><span><svg viewBox="0 0 24 24"><path d="M12 3v18M3 12h18"/></svg>今日</span></button><button class="library-filter"><span><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/></svg>未读</span></button><button class="library-filter"><span><svg viewBox="0 0 24 24"><path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1-5.4-2.8-5.4 2.8 1-6.1-4.4-4.3 6.1-.9Z"/></svg>收藏</span><em>6</em></button></nav><section class="source-section"><div class="section-title" id="source-heading">来源 <span>12</span></div><div class="source-list"><section class="source-group"><button class="source-group-heading"><span class="source-group-label"><svg viewBox="0 0 24 24"><path d="m7 9 5 5 5-5"/></svg><svg class="folder-icon" viewBox="0 0 24 24"><path d="M3.5 7.5h6l1.7 2H20.5v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/></svg><span>网页与订阅</span></span><em>2</em></button><button class="source-filter selected"><span class="source-icon"><span class="source-icon-initial">测</span></span><span class="source-title">测试来源名称应仅显示一行</span></button></section></div></section><footer class="sidebar-footer"><button class="sidebar-settings-button"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/></svg><span>设置</span></button></footer></aside><section class="timeline" id="entry-timeline"><header><h1>一个特别长的测试来源名称</h1><span class="count">12 篇内容</span></header><form class="entry-search" id="entry-search" role="search"><svg viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="5.75"/><path d="m15 15 4.25 4.25"/></svg><input type="search" value="a long keyword query that should stay inside the source timeline" aria-label="搜索测试来源中的帖子"><button type="button" class="entry-search-clear" aria-label="清除关键词">×</button></form><div class="entry-list">${entryFixture}</div></section>
    <section class="reader-view reader--scientific" data-reader-preset="${preset}" style="--reader-font-scale: ${fontScale}">
      <header class="reader-toolbar"><div class="reader-version-tabs" role="tablist" aria-label="阅读版本"><button role="tab" aria-selected="true">原文</button><button role="tab" aria-selected="false">中文改写</button></div><div class="reader-toolbar-center"><div class="reader-toolbar-settings"><div class="reader-language-switcher" id="reader-language-switcher"><button>English</button><button class="selected">中文</button></div></div></div><div class="reader-toolbar-actions"><button class="toolbar-icon-button favorite-button is-favorite">★</button><button class="toolbar-icon-button ai-toggle">✦</button><button class="toolbar-icon-button reader-focus-toggle" aria-pressed="false">⛶</button><button class="toolbar-icon-button external-button">↗</button></div></header>
      <div class="reader-workspace reader-workspace--assistant"><div class="reader-scroll"><article class="reader-article"><header><p class="reader-byline"><span>视觉回归夹具</span><span>作者 · 2026-12-28</span></p><h1>中文长标题与数学公式布局</h1></header><aside class="reader-content-notice" id="feed-summary-notice">当前仅有摘要。</aside><div class="article-body">
        <p lang="zh-CN">正文（示例<span id="prose-punctuation">），</span>用于检查文字、图片、表格和公式编号在不同窗口与字号下不会错误重叠或撑破阅读列。</p>
        ${normalFormula}
        ${wideFormula}
        ${mathJaxFormula}
        <div class="reader-video"><video controls preload="none"></video><button class="action-button">加载视频</button><span class="reader-video-status">视频无法加载，请在原文中观看。</span><a href="https://example.com">在原文中观看视频</a></div>
        <figure id="embedded-chart-fallback"><p>Tokenizer benchmark charts</p><figcaption><a href="https://example.com/article">在原文中查看</a></figcaption></figure>
        <img id="fixture-image" src="${largeImage}" alt="large fixture" />
        <table><thead><tr><th>来源</th><th>状态</th></tr></thead><tbody><tr><td>OpenAlex</td><td>正常</td></tr></tbody></table>
        <table id="wide-reader-table"><tbody><tr>${"<td>数据列</td>".repeat(10)}</tr></tbody></table>
        <pre id="wide-reader-code"><code>${"read_next_block(); ".repeat(12)}</code></pre>
      </div></article></div><div class="reader-selection-underlines" aria-hidden="true"><span id="selection-underline" style="left: 58vw; top: 302px; width: 124px"></span></div><section class="reader-selection-toolbar" id="selection-toolbar" style="left: 58vw; top: 308px"><button>翻译</button><button>解释</button><button>提问</button><button>×</button></section><aside class="selection-assistant-card" id="selection-card" data-placement="below" style="left: 56vw; top: 356px; width: min(330px,calc(100vw - 32px)); max-height: 250px"><header><div><p>解释所选文字</p><strong>本机 Codex</strong></div><button>×</button></header><blockquote>“${"这段选中的文章文字会保留在就地回答旁边。".repeat(7)}”</blockquote><div class="selection-assistant-answer"><div class="ai-message-content ai-markdown"><p class="ai-markdown-paragraph">这是一个和正文紧邻的流式回答卡片，长内容将在卡片内滚动。</p><pre class="ai-code-block" id="selection-card-code"><code>selection_answer_must_not_expand_the_reading_workspace_0123456789</code></pre></div></div></aside><aside class="reader-ai-panel" id="assistant-panel"><header><div><strong>AI 学习助手</strong><p>提问时才会发送文章摘录。</p></div><div class="assistant-header-actions"><button class="panel-icon-button">−</button><button class="panel-icon-button">×</button></div></header><div class="ai-messages"><div class="ai-message" id="assistant-markdown"><strong>AI</strong><div class="ai-message-content ai-markdown"><h2 class="ai-markdown-heading">推导摘要</h2><p class="ai-markdown-paragraph">这是一段 <strong>Markdown</strong> 回答。</p><ul class="ai-markdown-list"><li>列表项</li><li><code class="ai-inline-code">inline_code</code></li></ul><pre class="ai-code-block" id="assistant-code"><code>very_long_identifier_that_must_scroll_instead_of_overflowing_the_assistant_sidebar_0123456789</code></pre><div class="ai-table-wrap"><table><thead><tr><th>方法</th><th>复杂度</th></tr></thead><tbody><tr><td>线性</td><td>O(n)</td></tr></tbody></table></div>
        ${'<p class="ai-markdown-paragraph">先计算每次读取的起始偏移，再逐块比较可以取得的数据长度。即使回答分成多段，也应当能在侧栏内读完。</p>'.repeat(12)}
      </div></div></div><form class="ai-question"><label>向文章提问</label><textarea>这个公式表达什么？</textarea><button class="primary">发送问题</button></form></aside></div>
    </section></main><dialog class="modal-surface modal-backdrop" style="visibility:hidden" aria-hidden="true"><section class="dialog dialog--preview" id="preview-dialog"><header><h2>确认来源</h2><button>×</button></header><div class="preview-dialog__body" id="preview-dialog-body"><p class="dialog-intro"><strong class="preview-source-title">一个特别长的来源名称，用于验证预览弹窗不会因为名称而出现横向滚动</strong></p><div class="preview-list preview-list--source" role="list">${previewItems}</div></div><div class="dialog-actions dialog-actions--fixed" id="preview-dialog-actions"><button>取消</button><button class="primary">保存来源</button></div></section></dialog>${collectionScopeFixture}<dialog class="modal-surface reader-image-lightbox" id="image-lightbox"><section class="reader-image-lightbox__frame"><button class="reader-image-lightbox__close">×</button><img id="lightbox-image" src="${largeImage}" alt="large fixture preview" /></section></dialog><div style="position:fixed;visibility:hidden;pointer-events:none" aria-hidden="true"><div class="settings-actions" id="settings-control-fixture"><button>取消</button><button class="primary">保存设置</button><button class="danger">移除</button></div></div></body></html>`;
}

function overlaps(a, b) {
  // Chromium can report adjacent glyph boxes with a few hundredths of a pixel
  // of overlap at non-integer zoom. Treat only a visually meaningful overlap
  // as a collision, while keeping the test sensitive to real stacking.
  const width = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const height = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return width > 0.5 && height > 0.5;
}

async function auditViewport(window, viewport, mathJaxSvg) {
  window.setSize(viewport.width, viewport.height);
  window.webContents.setZoomFactor(viewport.zoom);
  await writeFile(fixturePath, page(mathJaxSvg, viewport));
  await window.loadFile(fixturePath);
  await window.webContents.executeJavaScript(`document.fonts.load('17px "Noto Serif SC"', "中文阅读").then(async fonts => {
    if (fonts.length !== 1 || fonts[0].status !== "loaded" || fonts[0].weight !== "200 900") throw new Error("Bundled variable Chinese font did not load");
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  })`);
  const geometry = await window.webContents.executeJavaScript(`(() => { try { return (${() => {
    const rect = (selector) => {
      const element = document.querySelector(selector);
      const value = element?.getBoundingClientRect();
      return value ? { left: value.left, right: value.right, top: value.top, bottom: value.bottom, width: value.width, height: value.height } : undefined;
    };
    const formula = (id) => {
      const root = document.querySelector(id);
      const tag = root?.querySelector('.reader-equation__tag');
      const bases = [...(root?.querySelectorAll('.reader-equation__content > .katex, .reader-equation__content > mjx-container') || [])].map((base) => {
        const value = base.getBoundingClientRect();
        return { left: value.left, right: value.right, top: value.top, bottom: value.bottom };
      });
      const rootRect = root?.getBoundingClientRect();
      const tagRect = tag?.getBoundingClientRect();
      const viewport = root?.querySelector('.reader-equation__viewport');
      const viewportRect = viewport?.getBoundingClientRect();
      // A deliberately wide formula may extend beyond its local scrollport.
      // Collision checks must use the visible part of that formula, not its
      // unconstrained layout box, otherwise a correctly clipped formula looks
      // as though it overlaps its fixed equation number.
      const visibleBases = viewportRect ? bases.map((base) => ({
        left: Math.max(base.left, viewportRect.left),
        right: Math.min(base.right, viewportRect.right),
        top: Math.max(base.top, viewportRect.top),
        bottom: Math.min(base.bottom, viewportRect.bottom)
      })).filter((base) => base.right > base.left && base.bottom > base.top) : bases;
      const baseRect = visibleBases[0];
      return rootRect && tagRect && viewportRect && baseRect && viewport instanceof HTMLElement ? {
        root: { left: rootRect.left, right: rootRect.right, width: rootRect.width },
        viewport: {
          left: viewportRect.left,
          right: viewportRect.right,
          top: viewportRect.top,
          bottom: viewportRect.bottom,
          width: viewportRect.width,
          scrollWidth: viewport.scrollWidth,
          clientWidth: viewport.clientWidth
        },
        tag: { left: tagRect.left, right: tagRect.right, top: tagRect.top, bottom: tagRect.bottom },
        base: { left: baseRect.left, right: baseRect.right, top: baseRect.top, bottom: baseRect.bottom },
        bases,
        visibleBases
      } : undefined;
    };
    const image = document.querySelector('#fixture-image');
    const article = document.querySelector('.reader-article');
    const embeddedChart = document.querySelector('#embedded-chart-fallback');
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      normal: formula('#formula-normal'),
      wide: formula('#formula-wide'),
      mathJax: formula('#formula-mathjax'),
      image: image && article ? { width: image.getBoundingClientRect().width, height: image.getBoundingClientRect().height, articleWidth: article.getBoundingClientRect().width } : undefined,
      embeddedChart: embeddedChart && article ? {
        width: embeddedChart.getBoundingClientRect().width,
        articleWidth: article.getBoundingClientRect().width,
        labelHeight: embeddedChart.querySelector('p')?.getBoundingClientRect().height,
        linkHeight: embeddedChart.querySelector('a')?.getBoundingClientRect().height
      } : undefined,
      feedSummaryNotice: (() => {
        const notice = document.querySelector('#feed-summary-notice');
        const article = document.querySelector('.reader-article');
        const noticeRect = notice?.getBoundingClientRect();
        const articleRect = article?.getBoundingClientRect();
        return noticeRect && articleRect ? { left: noticeRect.left, right: noticeRect.right, width: noticeRect.width, articleWidth: articleRect.width, height: noticeRect.height } : undefined;
      })(),
      typography: (() => {
        const title = document.querySelector('.reader-article > header > h1');
        const body = document.querySelector('.article-body');
        const scroll = document.querySelector('.reader-scroll');
        const shortRow = body?.querySelector('table tr');
        const table = document.querySelector('#wide-reader-table');
        const code = document.querySelector('#wide-reader-code');
        return title && body && scroll && article ? {
          availableWidth: scroll.clientWidth,
          overflow: scroll.scrollWidth > scroll.clientWidth + 1,
          articleWidth: article.getBoundingClientRect().width,
          punctuationWidth: body.querySelector('#prose-punctuation').getBoundingClientRect().width,
          shortRowWidth: shortRow?.getBoundingClientRect().width,
          tableScroll: table.scrollWidth > table.clientWidth,
          codeScroll: code.scrollWidth > code.clientWidth,
          codeBackground: getComputedStyle(code).backgroundColor,
          background: getComputedStyle(document.querySelector('.reader-view')).backgroundColor,
          color: getComputedStyle(body).color,
          titleFontSize: Number.parseFloat(getComputedStyle(title).fontSize),
          titleLineHeight: Number.parseFloat(getComputedStyle(title).lineHeight),
          bodyFontSize: Number.parseFloat(getComputedStyle(body).fontSize),
          bodyLineHeight: Number.parseFloat(getComputedStyle(body).lineHeight),
          // 01d5392 — cover every supported 5% step at each window size.
          scales: (() => {
            const style = document.querySelector('.reader-view').style;
            const initial = style.getPropertyValue('--reader-font-scale');
            try {
              return Array.from({length: 9}, (_, i) => {
                const factor = (85 + 5 * i) / 100;
                style.setProperty('--reader-font-scale', String(factor));
                return { factor, title: parseFloat(getComputedStyle(title).fontSize), body: parseFloat(getComputedStyle(body).fontSize) };
              });
            } finally { style.setProperty('--reader-font-scale', initial); }
          })()
        } : undefined;
      })(),
      timelineSummary: (() => {
        const summary = document.querySelector('.entry-card.selected .summary');
        const copy = document.querySelector('.entry-card.selected .entry-copy');
        const summaryRect = summary?.getBoundingClientRect();
        const copyRect = copy?.getBoundingClientRect();
        return summary && summaryRect && copyRect ? {
          left: summaryRect.left,
          right: summaryRect.right,
          height: summaryRect.height,
          lineHeight: Number.parseFloat(getComputedStyle(summary).lineHeight),
          scrollHeight: summary.scrollHeight,
          clientHeight: summary.clientHeight,
          copyRight: copyRect.right
        } : undefined;
      })(),
      entryMetadata: (() => {
        const card = document.querySelector('.entry-card.selected');
        const main = card?.querySelector('.entry-main')?.getBoundingClientRect();
        const summary = card?.querySelector('.summary')?.getBoundingClientRect();
        const attribution = card?.querySelector('.entry-attribution');
        const byline = card?.querySelector('.entry-source')?.getBoundingClientRect();
        const date = card?.querySelector('.entry-date')?.getBoundingClientRect();
        const source = attribution?.getBoundingClientRect();
        const star = card?.querySelector('.entry-action-favorite')?.getBoundingClientRect();
        return Boolean(main && summary && byline && attribution && source && date && star
          && attribution.scrollWidth > attribution.clientWidth && attribution.clientWidth >= 40
          && (source.right <= date.left || source.bottom <= date.top) && byline.top >= summary.bottom
          && star.width === 34 && star.height === 34 && star.right <= main.right + 1
          && date.right < star.left && Math.abs(byline.top + byline.height / 2 - star.top - star.height / 2) < 1);
      })(),
      timelineSearch: (() => {
        const timeline = document.querySelector('#entry-timeline');
        const root = document.querySelector('#entry-search');
        const input = root?.querySelector('input');
        const clear = root?.querySelector('.entry-search-clear');
        const timelineRect = timeline?.getBoundingClientRect();
        const rootRect = root?.getBoundingClientRect();
        const inputRect = input?.getBoundingClientRect();
        const clearRect = clear?.getBoundingClientRect();
        return timelineRect && root instanceof HTMLElement && rootRect && inputRect && clearRect ? {
          timeline: { left: timelineRect.left, right: timelineRect.right },
          root: { left: rootRect.left, right: rootRect.right, width: rootRect.width, scrollWidth: root.scrollWidth, clientWidth: root.clientWidth },
          input: { left: inputRect.left, right: inputRect.right },
          clear: { left: clearRect.left, right: clearRect.right }
        } : undefined;
      })(),
      lightbox: (() => {
        const root = document.querySelector('#image-lightbox');
        const image = document.querySelector('#lightbox-image');
        if (!(root instanceof HTMLDialogElement) || !(image instanceof HTMLImageElement)) return undefined;
        root.showModal();
        const rootRect = root.getBoundingClientRect();
        const imageRect = image.getBoundingClientRect();
        root.close();
        return {
          root: { left: rootRect.left, right: rootRect.right, top: rootRect.top, bottom: rootRect.bottom },
          image: { width: imageRect.width, height: imageRect.height }
        };
      })(),
      assistant: (() => {
        const panel = document.querySelector('#assistant-panel');
        const workspace = document.querySelector('.reader-workspace');
        const scroll = document.querySelector('.reader-scroll');
        const panelRect = panel?.getBoundingClientRect();
        const workspaceRect = workspace?.getBoundingClientRect();
        const scrollRect = scroll?.getBoundingClientRect();
        const markdown = document.querySelector('#assistant-markdown')?.getBoundingClientRect();
        const messages = panel?.querySelector('.ai-messages');
        const code = document.querySelector('#assistant-code');
        return panelRect && workspaceRect && scrollRect && markdown ? {
          scrolls: messages && messages.scrollHeight > messages.clientHeight && messages.scrollWidth <= messages.clientWidth && getComputedStyle(messages).overflowY === 'auto',
          panel: { left: panelRect.left, right: panelRect.right, top: panelRect.top, bottom: panelRect.bottom }, workspace: { left: workspaceRect.left, right: workspaceRect.right, top: workspaceRect.top, bottom: workspaceRect.bottom }, scroll: { left: scrollRect.left, right: scrollRect.right }, markdown: { left: markdown.left, right: markdown.right }, code: code ? { scrollWidth: code.scrollWidth, clientWidth: code.clientWidth } : undefined } : undefined;
      })(),
      toolbar: (() => {
        const toolbar = document.querySelector('.reader-toolbar')?.getBoundingClientRect();
        const controls = [...document.querySelectorAll('.reader-toolbar button')].map((button) => button.getBoundingClientRect());
        return toolbar ? { left: toolbar.left, right: toolbar.right, controls: controls.map((control) => ({ left: control.left, right: control.right, top: control.top, bottom: control.bottom })) } : undefined;
      })(),
      languageSwitcher: (() => {
        const root = document.querySelector('#reader-language-switcher');
        const toolbar = document.querySelector('.reader-toolbar');
        const rootRect = root?.getBoundingClientRect();
        const toolbarRect = toolbar?.getBoundingClientRect();
        const controls = root ? [...root.querySelectorAll('button')].map((button) => button.getBoundingClientRect()) : [];
        return rootRect && toolbarRect ? {
          root: { left: rootRect.left, right: rootRect.right, top: rootRect.top, bottom: rootRect.bottom, width: rootRect.width },
          toolbar: { left: toolbarRect.left, right: toolbarRect.right, top: toolbarRect.top, bottom: toolbarRect.bottom },
          controls: controls.map((control) => ({ left: control.left, right: control.right, top: control.top, bottom: control.bottom }))
        } : undefined;
      })(),
      previewDialog: (() => {
        const dialog = document.querySelector('#preview-dialog');
        const modal = dialog?.closest('dialog');
        modal?.showModal();
        const body = document.querySelector('#preview-dialog-body');
        const actions = document.querySelector('#preview-dialog-actions');
        const title = document.querySelector('.preview-source-title');
        const dialogRect = dialog?.getBoundingClientRect();
        const bodyRect = body?.getBoundingClientRect();
        const actionsRect = actions?.getBoundingClientRect();
        const titleRect = title?.getBoundingClientRect();
        const result = dialog instanceof HTMLElement && body instanceof HTMLElement && actionsRect && dialogRect && bodyRect && titleRect ? {
          dialog: { left: dialogRect.left, right: dialogRect.right, top: dialogRect.top, bottom: dialogRect.bottom },
          body: { left: bodyRect.left, right: bodyRect.right, top: bodyRect.top, bottom: bodyRect.bottom, scrollWidth: body.scrollWidth, clientWidth: body.clientWidth, scrollHeight: body.scrollHeight, clientHeight: body.clientHeight },
          actions: { left: actionsRect.left, right: actionsRect.right, top: actionsRect.top, bottom: actionsRect.bottom },
          title: { left: titleRect.left, right: titleRect.right }
        } : undefined;
        modal?.close();
        return result;
      })(),
      selectionToolbar: (() => {
        const root = document.querySelector('#selection-toolbar');
        const rootRect = root?.getBoundingClientRect();
        const controls = root ? [...root.querySelectorAll('button')].map((control) => control.getBoundingClientRect()) : [];
        return rootRect ? { left: rootRect.left, right: rootRect.right, top: rootRect.top, bottom: rootRect.bottom, controls: controls.map((control) => ({ left: control.left, right: control.right, top: control.top, bottom: control.bottom })) } : undefined;
      })(),
      selectionAnswer: (() => {
        const root = document.querySelector('#selection-card');
        const excerpt = root?.querySelector(':scope > blockquote');
        const answer = document.querySelector('.selection-assistant-answer');
        const code = document.querySelector('#selection-card-code');
        const underline = document.querySelector('#selection-underline');
        const rootRect = root?.getBoundingClientRect();
        const answerRect = answer?.getBoundingClientRect();
        const underlineRect = underline?.getBoundingClientRect();
        return rootRect && answerRect && underlineRect ? {
          card: { left: rootRect.left, right: rootRect.right, top: rootRect.top, bottom: rootRect.bottom },
          excerptScrollable: excerpt && excerpt.scrollHeight > excerpt.clientHeight && excerpt.clientHeight <= 3 * parseFloat(getComputedStyle(excerpt).lineHeight) + 1 && getComputedStyle(excerpt).overflowY === 'auto',
          answer: { left: answerRect.left, right: answerRect.right, top: answerRect.top, bottom: answerRect.bottom, scrollHeight: answer?.scrollHeight, clientHeight: answer?.clientHeight },
          code: code ? { scrollWidth: code.scrollWidth, clientWidth: code.clientWidth } : undefined,
          underline: { left: underlineRect.left, right: underlineRect.right, top: underlineRect.top, bottom: underlineRect.bottom }
        } : undefined;
      })(),
      sidebars: (() => {
        const shell = document.querySelector('#shell');
        const sidebar = document.querySelector('#source-sidebar');
        const timeline = document.querySelector('#entry-timeline');
        const reader = document.querySelector('.reader-view');
        const measureText = () => {
          const { fontFamily, fontSize, lineHeight } = getComputedStyle(document.querySelector('.article-body'));
          return [fontFamily, fontSize, lineHeight].join(' ');
        };
        const initialText = measureText();
        const initialSidebar = sidebar?.getBoundingClientRect();
        const initialTimeline = timeline?.getBoundingClientRect();
        const initialReader = reader?.getBoundingClientRect();
        shell?.classList.add('shell--sidebar-collapsed');
        const collapsedSidebar = sidebar?.getBoundingClientRect();
        const collapsedReader = reader?.getBoundingClientRect();
        const collapsedArticle = article?.getBoundingClientRect();
        const collapsedText = measureText();
        shell?.classList.remove('shell--sidebar-collapsed');
        shell?.classList.add('shell--reader-only');
        const readerOnlySidebar = sidebar?.getBoundingClientRect();
        const readerOnlyTimeline = timeline?.getBoundingClientRect();
        const readerOnlyReader = reader?.getBoundingClientRect();
        const readerOnlyText = measureText();
        shell?.classList.remove('shell--reader-only');
        return initialSidebar && initialTimeline && initialReader && collapsedSidebar && collapsedReader && readerOnlySidebar && readerOnlyTimeline && readerOnlyReader ? {
          initialSidebarWidth: initialSidebar.width,
          initialTimelineWidth: initialTimeline.width,
          initialReaderWidth: initialReader.width,
          collapsedSidebarWidth: collapsedSidebar.width,
          collapsedReaderWidth: collapsedReader.width,
          collapsedArticleWidth: collapsedArticle?.width,
          sameTypography: initialText === collapsedText && initialText === readerOnlyText,
          readerOnlySidebarWidth: readerOnlySidebar.width,
          readerOnlyTimelineWidth: readerOnlyTimeline.width,
          readerOnlyReaderWidth: readerOnlyReader.width
        } : undefined;
      })(),
      titlebar: (() => {
        const titlebar = document.querySelector('#app-titlebar')?.getBoundingClientRect();
        const controls = [...document.querySelectorAll('.app-titlebar-button')].map((button) => button.getBoundingClientRect());
        return titlebar ? { left: titlebar.left, right: titlebar.right, height: titlebar.height, controls: controls.map((control) => ({ left: control.left, right: control.right, top: control.top, bottom: control.bottom })) } : undefined;
      })(),
      fullscreenTitlebar: (() => {
        const shell = document.querySelector('#shell');
        shell?.classList.add('shell--fullscreen');
        const controls = [...document.querySelectorAll('.app-titlebar-button')].map((button) => button.getBoundingClientRect());
        shell?.classList.remove('shell--fullscreen');
        return { controls: controls.map((control) => ({ left: control.left, right: control.right, top: control.top, bottom: control.bottom })) };
      })(),
      // d535a17 ca550cd — long labels must leave the status indicator
      // and notice controls reachable, even for single unbroken words.
      longLabels: (() => {
        const row = document.querySelector('.source-filter');
        const title = row.querySelector('.source-title');
        const headings = [
          [document.querySelector('.source-group-label > span'), document.querySelector('.source-group-heading em')],
          [document.querySelector('.timeline > header h1'), document.querySelector('.timeline > header .count')]
        ];
        const originals = [title, ...headings.map(([label]) => label)].map(el => [el, el.textContent]);
        const status = document.createElement('span');
        status.className = 'source-health-indicator';
        status.textContent = '•';
        row.append(status);
        const notice = document.createElement('div');
        notice.className = 'notice';
        notice.innerHTML = '<p class="notice-message" role="status" tabindex="0"></p><button class="notice-close">×</button><div class="notice-actions"><button class="action-button">撤销删除</button></div>';
        document.querySelector('.timeline').append(notice);
        try {
          const message = notice.querySelector('.notice-message');
          return ['来源', 'long_name_', '🔎'].every(token => {
            message.textContent = token.repeat(512);
            for (const [label] of originals) label.textContent = message.textContent;
            message.scrollTop = message.scrollHeight;
            const bounds = notice.getBoundingClientRect();
            const close = notice.querySelector('.notice-close').getBoundingClientRect();
            const undo = notice.querySelector('.action-button').getBoundingClientRect();
            const dot = status.getBoundingClientRect();
            return title.scrollWidth > title.clientWidth && title.getBoundingClientRect().right <= dot.left
              && dot.width > 0 && dot.right <= row.getBoundingClientRect().right
              && headings.every(([label, count]) => label.scrollWidth > label.clientWidth && label.clientWidth > 0
                && label.getBoundingClientRect().right <= count.getBoundingClientRect().left
                && count.getBoundingClientRect().right <= count.parentElement.getBoundingClientRect().right + 1)
              && message.scrollHeight > message.clientHeight && message.scrollWidth <= message.clientWidth + 1
              && message.scrollTop > 0 && Math.abs(message.scrollHeight - message.clientHeight - message.scrollTop) <= 1
              && message.getBoundingClientRect().right <= close.left && close.right <= bounds.right
              && message.getBoundingClientRect().bottom <= undo.top && undo.bottom <= bounds.bottom;
          });
        } finally {
          for (const [label, text] of originals) label.textContent = text;
          status.remove(); notice.remove();
        }
      })(),
      sourceList: (() => {
        const row = document.querySelector('.source-filter')?.getBoundingClientRect();
        const sourceTitle = document.querySelector('.source-title');
        const title = sourceTitle?.getBoundingClientRect();
        const icon = document.querySelector('.source-icon')?.getBoundingClientRect();
        const folder = document.querySelector('.folder-icon')?.getBoundingClientRect();
        const sourceHeading = document.querySelector('.source-group-heading');
        const libraryHeading = document.querySelector('#library-heading')?.getBoundingClientRect();
        const libraryNav = document.querySelector('#library-nav')?.getBoundingClientRect();
        const sourceSectionHeading = document.querySelector('#source-heading')?.getBoundingClientRect();
        const libraryFilterElement = document.querySelector('.library-filter.selected');
        const libraryFilter = libraryFilterElement?.getBoundingClientRect();
        return row && title && icon && folder && sourceTitle && sourceHeading && libraryHeading && libraryNav && sourceSectionHeading && libraryFilterElement && libraryFilter ? {
          rowHeight: row.height,
          titleHeight: title.height,
          icon: { width: icon.width, height: icon.height },
          folder: { width: folder.width, height: folder.height },
          sourceFontSize: Number.parseFloat(getComputedStyle(sourceTitle).fontSize),
          groupFontSize: Number.parseFloat(getComputedStyle(sourceHeading).fontSize),
          libraryFontSize: Number.parseFloat(getComputedStyle(libraryFilterElement).fontSize),
          libraryHeadingBottom: libraryHeading.bottom,
          libraryFilterTop: libraryFilter.top,
          libraryNavBottom: libraryNav.bottom,
          sourceHeadingTop: sourceSectionHeading.top
        } : undefined;
      })(),
      collectionScope: (() => {
        const dialog = document.querySelector('#collection-dialog')?.getBoundingClientRect();
        const scope = document.querySelector('#collection-scope')?.getBoundingClientRect();
        const facets = document.querySelector('#collection-facet-options');
        const history = document.querySelector('#collection-history-options')?.getBoundingClientRect();
        const controls = [...document.querySelectorAll('#collection-scope input, #collection-scope select, #collection-scope button')]
          .map((control) => control.getBoundingClientRect());
        return dialog && scope && facets && history ? {
          dialog: { left: dialog.left, right: dialog.right, top: dialog.top, bottom: dialog.bottom },
          scope: { left: scope.left, right: scope.right, top: scope.top, bottom: scope.bottom },
          facets: {
            left: facets.getBoundingClientRect().left,
            right: facets.getBoundingClientRect().right,
            scrollWidth: facets.scrollWidth,
            clientWidth: facets.clientWidth,
            scrollHeight: facets.scrollHeight,
            clientHeight: facets.clientHeight
          },
          history: { left: history.left, right: history.right, top: history.top, bottom: history.bottom },
          controls: controls.map((control) => ({ left: control.left, right: control.right, top: control.top, bottom: control.bottom }))
        } : undefined;
      })(),
      controls: (() => {
        const inspect = (selector) => {
          const element = document.querySelector(selector);
          if (!element) return undefined;
          const style = getComputedStyle(element);
          return { font: style.fontFamily, size: style.fontSize, weight: style.fontWeight, radius: style.borderRadius, background: style.backgroundColor, minHeight: parseFloat(style.minHeight) };
        };
        return {
          primary: ['.ai-question .primary', '.dialog-actions .primary', '#settings-control-fixture .primary'].map(inspect),
          ui: ['.library-filter', '.source-title', '.timeline h1', '.summary', '.entry-date', '.dialog h2', '.reader-ai-panel > header strong', '.reader-version-tabs button'].map(inspect),
          reading: ['.entry-card h2', '#assistant-markdown .ai-message-content', '#selection-card .ai-message-content'].map(inspect),
          tabular: getComputedStyle(document.querySelector('.entry-date')).fontVariantNumeric,
          assistantCode: inspect('#assistant-markdown .ai-code-block'),
          article: inspect('.article-body'),
          inlineStrong: (() => { const style = getComputedStyle(document.querySelector('#assistant-markdown .ai-markdown-paragraph strong')); return { display: style.display, transform: style.textTransform, size: style.fontSize }; })()
        };
      })(),
      theme: (() => {
        const root = getComputedStyle(document.documentElement);
        const underline = document.querySelector('#selection-underline');
        const card = document.querySelector('#selection-card');
        const selectedEntry = document.querySelector('.entry-card.selected');
        const plainEntry = document.querySelector('.entry-card:not(.selected)');
        const selectedSource = document.querySelector('.source-filter.selected');
        const selectedFilter = getComputedStyle(document.querySelector('.library-filter.selected'));
        const titlebarButton = document.querySelector('.app-titlebar-button');
        const readerButton = document.querySelector('.reader-toolbar .toolbar-icon-button');
        const assistantMessage = document.querySelector('.ai-message:not(.user)');
        return {
          accent: root.getPropertyValue('--accent').trim(),
          readDot: getComputedStyle(selectedEntry, '::before').backgroundColor,
          unreadDot: getComputedStyle(plainEntry, '::before').backgroundColor,
          idleTools: [titlebarButton, readerButton].every(button => {
            const style = getComputedStyle(button);
            return style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.borderTopColor === 'rgba(0, 0, 0, 0)';
          }),
          filterInk: selectedFilter.color,
          filterBackground: selectedFilter.backgroundColor,
          surfaces: ['.sidebar', '.timeline', '.reader-toolbar', '.dialog'].map(selector => getComputedStyle(document.querySelector(selector)).backgroundColor),
          underline: underline ? getComputedStyle(underline).backgroundColor : undefined,
          cardShadow: card ? getComputedStyle(card).boxShadow : undefined,
          selectedEntry: selectedEntry ? getComputedStyle(selectedEntry).backgroundColor : undefined,
          selectedEntryShadow: selectedEntry ? getComputedStyle(selectedEntry).boxShadow : undefined,
          plainEntryRadius: plainEntry ? getComputedStyle(plainEntry).borderRadius : undefined,
          selectedSource: selectedSource ? getComputedStyle(selectedSource).backgroundColor : undefined,
          titlebarButtonRadius: titlebarButton ? getComputedStyle(titlebarButton).borderRadius : undefined,
          readerButtonRadius: readerButton ? getComputedStyle(readerButton).borderRadius : undefined,
          assistantMessageBackground: assistantMessage ? getComputedStyle(assistantMessage).backgroundColor : undefined
        };
      })()
    };
  }})() } catch (error) { return { visualAuditError: String(error), visualAuditStack: error instanceof Error ? error.stack : undefined }; } })()`);
  if (geometry.visualAuditError) throw new Error(`视觉夹具脚本异常：${geometry.visualAuditError}\n${geometry.visualAuditStack || ""}`);
  const failures = [];
  const videoLayout = await window.webContents.executeJavaScript(`(() => { const v = document.querySelector('.reader-video video'); const block = v?.closest('.reader-video'); const body = v?.closest('.article-body'); if (!v || !block || !body) return false; const r=v.getBoundingClientRect(), b=body.getBoundingClientRect(); return r.width <= b.width + 1 && r.height <= innerHeight * .6 + 1 && block.scrollWidth <= block.clientWidth + 1; })()`);
  if (!videoLayout) failures.push("视频播放器或失败提示撑破正文列");
  for (const name of ["normal", "wide", "mathJax"]) {
    const formula = geometry[name];
    if (!formula) failures.push(`${name}: 公式夹具缺失`);
    else if (formula.visibleBases.some((base) => overlaps(formula.tag, base))) failures.push(`${name}: 公式编号与主体重叠`);
    else if (formula.tag.left < Math.max(...formula.visibleBases.map((base) => base.right)) + 4) failures.push(`${name}: 公式编号未保留最小间距`);
    else if (name === "normal" && (formula.viewport.scrollWidth > formula.viewport.clientWidth + 1 || formula.tag.left < formula.root.left - 1 || formula.tag.right > formula.root.right + 1)) {
      failures.push("normal: 非超宽公式的编号被裁切或错误地落入横向滚动区");
    }
    else if (formula.visibleBases.some((base, index) => formula.visibleBases.slice(index + 1).some((other) => overlaps(base, other)))) {
      failures.push(`${name}: 公式分段主体互相重叠`);
    }
  }
  if (geometry.pageOverflow) failures.push("页面出现非预期横向滚动");
  if (!geometry.wide || geometry.wide.viewport.scrollWidth <= geometry.wide.viewport.clientWidth) failures.push("超宽公式没有落入自身可滚动容器");
  if (!geometry.mathJax || geometry.mathJax.viewport.scrollWidth <= geometry.mathJax.viewport.clientWidth) failures.push("科学空间 MathJax/SVG 公式没有落入自身可滚动容器");
  if (!geometry.image || geometry.image.width > geometry.image.articleWidth + 1 || geometry.image.height > Math.min(360, viewport.height * 0.45) + 2) failures.push("图片尺寸没有受正文列约束");
  if (!geometry.embeddedChart || geometry.embeddedChart.width > geometry.embeddedChart.articleWidth + 1 || !geometry.embeddedChart.labelHeight || !geometry.embeddedChart.linkHeight) failures.push("嵌入图表的安全回退没有保持在正文列内");
  if (!geometry.feedSummaryNotice || geometry.feedSummaryNotice.left < -1 || geometry.feedSummaryNotice.right > geometry.feedSummaryNotice.articleWidth + geometry.feedSummaryNotice.left + 1 || geometry.feedSummaryNotice.width > geometry.feedSummaryNotice.articleWidth + 1 || geometry.feedSummaryNotice.height < 20) failures.push("订阅摘要提示没有受正文列约束");
  const type = geometry.typography;
  const narrow = type?.availableWidth <= 640;
  const compact = viewport.preset === "compact";
  const scale = viewport.fontScale ?? 1;
  const bodySize = (compact ? (narrow ? 15 : 16) : (narrow ? 15.5 : 17)) * scale;
  const titleSize = (narrow ? 23.2 : 31.2) * scale * (compact ? .9 : 1);
  const leading = compact ? 1.7 : (narrow ? 1.78 : 1.85);
  const matchesPixels = (value, expected) => Math.abs(value - expected) <= .05;
  if (!type || type.overflow || Math.abs(type.articleWidth - Math.min(732, type.availableWidth - (narrow ? 35.2 : 48))) > 1) failures.push("阅读列宽度或边距异常");
  if (viewport.name === "default" && (!matchesPixels(geometry.sidebars?.collapsedArticleWidth, 732)
    || !matchesPixels(type?.articleWidth, 732))) failures.push("默认尺寸下双栏或三栏未给正文留足 732px");
  if (viewport.name === "default" && !geometry.sidebars?.sameTypography) failures.push("默认尺寸下切换阅读布局改变了字体、字号或行高");
  if (!matchesPixels(type?.punctuationWidth, 2 * bodySize)) failures.push("相邻全角标点未保留两个字宽");
  if (!type || type.background !== "rgb(255, 255, 255)" || type.color !== "rgb(17, 17, 17)") failures.push("阅读器底色或正文颜色异常");
  if (!type?.tableScroll || (!narrow && !(type.shortRowWidth >= type.articleWidth - 2))) failures.push("常规表格未铺满宽栏或宽表格无法独立滚动");
  if (!type?.codeScroll || type.codeBackground !== "rgb(247, 247, 247)") failures.push("超宽代码未在浅色代码块内独立滚动");
  if (!type || !matchesPixels(type.titleFontSize, titleSize) || !matchesPixels(type.titleLineHeight, titleSize * 1.38)
    || !matchesPixels(type.bodyFontSize, bodySize) || !matchesPixels(type.bodyLineHeight, bodySize * leading)) failures.push("阅读器标题或正文字号、行高与当前栏宽和偏好不符");
  for (const sample of type?.scales ?? []) {
    if (!matchesPixels(sample.title, titleSize * sample.factor / scale) || !matchesPixels(sample.body, bodySize * sample.factor / scale)) {
      failures.push(`标题和正文未同步缩放到 ${Math.round(sample.factor * 100)}%`);
    }
  }
  if (!geometry.timelineSummary || geometry.timelineSummary.right > geometry.timelineSummary.copyRight + 1 || Math.abs(geometry.timelineSummary.height - 2 * geometry.timelineSummary.lineHeight) > 1 || geometry.timelineSummary.scrollHeight <= geometry.timelineSummary.clientHeight) {
    failures.push("时间线摘要没有在卡片宽度内截断为两行");
  }
  if (!geometry.entryMetadata) failures.push("文章目录的长来源信息挤压日期或脱离摘要下方");
  if (!geometry.timelineSearch
    || geometry.timelineSearch.root.left < geometry.timelineSearch.timeline.left - 1
    || geometry.timelineSearch.root.right > geometry.timelineSearch.timeline.right + 1
    || geometry.timelineSearch.root.scrollWidth > geometry.timelineSearch.root.clientWidth + 1
    || geometry.timelineSearch.input.left < geometry.timelineSearch.root.left - 1
    || geometry.timelineSearch.input.right > geometry.timelineSearch.root.right + 1
    || geometry.timelineSearch.clear.left < geometry.timelineSearch.root.left - 1
    || geometry.timelineSearch.clear.right > geometry.timelineSearch.root.right + 1) {
    failures.push("来源关键词搜索框在当前窗口或字号下溢出");
  }
  if (!geometry.lightbox || !geometry.viewport || geometry.lightbox.root.left > 1 || geometry.lightbox.root.top > 1 || geometry.lightbox.root.right < geometry.viewport.width - 1 || geometry.lightbox.root.bottom < geometry.viewport.height - 1 || geometry.lightbox.image.width > geometry.viewport.width || geometry.lightbox.image.height > geometry.viewport.height) {
    failures.push("图片放大预览没有受视口约束");
  }
  if (!geometry.assistant || geometry.assistant.panel.left < geometry.assistant.workspace.left - 1 || geometry.assistant.panel.right > geometry.assistant.workspace.right + 1 || geometry.assistant.panel.top < geometry.assistant.workspace.top - 1 || geometry.assistant.panel.bottom > geometry.assistant.workspace.bottom + 1) {
    failures.push("AI 学习面板超出阅读器工作区");
  }
  if (!geometry.assistant?.scrolls || !geometry.assistant.markdown || geometry.assistant.markdown.left < geometry.assistant.panel.left - 1 || geometry.assistant.markdown.right > geometry.assistant.panel.right + 1 || !geometry.assistant.code || geometry.assistant.code.scrollWidth <= geometry.assistant.code.clientWidth) {
    failures.push("AI Markdown 回答在侧栏中没有受宽度约束或长代码没有独立滚动");
  }
  if (!geometry.toolbar || geometry.toolbar.controls.some((control) => control.left < geometry.toolbar.left - 1 || control.right > geometry.toolbar.right + 1)) {
    failures.push("阅读器工具栏按钮溢出");
  }
  if (!geometry.languageSwitcher || geometry.languageSwitcher.root.left < geometry.languageSwitcher.toolbar.left - 1 || geometry.languageSwitcher.root.right > geometry.languageSwitcher.toolbar.right + 1 || geometry.languageSwitcher.root.top < geometry.languageSwitcher.toolbar.top - 1 || geometry.languageSwitcher.root.bottom > geometry.languageSwitcher.toolbar.bottom + 1 || geometry.languageSwitcher.controls.some((control) => control.left < geometry.languageSwitcher.root.left - 1 || control.right > geometry.languageSwitcher.root.right + 1 || control.top < geometry.languageSwitcher.root.top - 1 || control.bottom > geometry.languageSwitcher.root.bottom + 1)) {
    failures.push("文章语言切换控件在工具栏内溢出");
  }
  if (!geometry.previewDialog || geometry.previewDialog.dialog.left < -1 || geometry.previewDialog.dialog.right > geometry.viewport.width + 1 || geometry.previewDialog.body.scrollWidth > geometry.previewDialog.body.clientWidth + 1 || geometry.previewDialog.title.left < geometry.previewDialog.body.left - 1 || geometry.previewDialog.title.right > geometry.previewDialog.body.right + 1 || geometry.previewDialog.actions.top < geometry.previewDialog.body.bottom - 1 || geometry.previewDialog.actions.bottom > geometry.previewDialog.dialog.bottom + 1 || geometry.previewDialog.body.scrollHeight <= geometry.previewDialog.body.clientHeight) {
    failures.push("来源预览弹窗出现横向滚动或固定操作区布局异常");
  }
  if (!geometry.collectionScope || !geometry.viewport
    || geometry.collectionScope.dialog.left < -1 || geometry.collectionScope.dialog.right > geometry.viewport.width + 1
    || geometry.collectionScope.scope.left < geometry.collectionScope.dialog.left - 1 || geometry.collectionScope.scope.right > geometry.collectionScope.dialog.right + 1
    || geometry.collectionScope.facets.scrollWidth > geometry.collectionScope.facets.clientWidth + 1
    || geometry.collectionScope.facets.left < geometry.collectionScope.scope.left - 1 || geometry.collectionScope.facets.right > geometry.collectionScope.scope.right + 1
    || geometry.collectionScope.history.left < geometry.collectionScope.scope.left - 1 || geometry.collectionScope.history.right > geometry.collectionScope.scope.right + 1
    || geometry.collectionScope.controls.some((control) => control.left < geometry.collectionScope.scope.left - 1 || control.right > geometry.collectionScope.scope.right + 1 || control.top < geometry.collectionScope.scope.top - 4 || control.bottom > geometry.collectionScope.scope.bottom + 1)) {
    failures.push("来源分类与历史范围控件在当前窗口或字号下溢出");
  }
  if (!geometry.selectionToolbar || !geometry.viewport || geometry.selectionToolbar.left < 0 || geometry.selectionToolbar.right > geometry.viewport.width || geometry.selectionToolbar.top < 0 || geometry.selectionToolbar.bottom > geometry.viewport.height || geometry.selectionToolbar.controls.some((control) => control.left < geometry.selectionToolbar.left - 1 || control.right > geometry.selectionToolbar.right + 1)) {
    failures.push("划词操作工具栏在当前窗口或字号下溢出");
  }
  if (!geometry.selectionAnswer?.excerptScrollable || !geometry.viewport || geometry.selectionAnswer.card.left < 0 || geometry.selectionAnswer.card.right > geometry.viewport.width || geometry.selectionAnswer.card.top < 0 || geometry.selectionAnswer.card.bottom > geometry.viewport.height || geometry.selectionAnswer.answer.left < geometry.selectionAnswer.card.left - 1 || geometry.selectionAnswer.answer.right > geometry.selectionAnswer.card.right + 1 || !geometry.selectionAnswer.code || geometry.selectionAnswer.code.scrollWidth <= geometry.selectionAnswer.code.clientWidth || geometry.selectionAnswer.underline.width <= 0 || !geometry.selectionToolbar || geometry.selectionAnswer.card.top < geometry.selectionToolbar.bottom - 1) {
    failures.push("划词就地回答卡片、下划线或长内容滚动异常");
  }
  if (!geometry.sidebars || geometry.sidebars.initialSidebarWidth < 183 || geometry.sidebars.initialSidebarWidth > 227 || geometry.sidebars.collapsedSidebarWidth > 1.25 || geometry.sidebars.collapsedReaderWidth < geometry.sidebars.initialReaderWidth + geometry.sidebars.initialSidebarWidth - 2 || geometry.sidebars.readerOnlySidebarWidth > 1.25 || geometry.sidebars.readerOnlyTimelineWidth > 1.25 || geometry.sidebars.readerOnlyReaderWidth < geometry.sidebars.initialReaderWidth + geometry.sidebars.initialSidebarWidth + geometry.sidebars.initialTimelineWidth - 2) {
    failures.push("来源侧边栏无法在阅读时正确收起或恢复正文宽度");
  }
  if (!geometry.titlebar || geometry.titlebar.height < 40 || geometry.titlebar.controls.some((control) => control.left < geometry.titlebar.left - 1 || control.right > geometry.titlebar.right + 1 || control.top < 0 || control.bottom > geometry.titlebar.height + 1)) {
    failures.push("应用顶部导航没有保持在标题栏内");
  }
  // 93114a8 — every titlebar action has the same target and vertical center.
  for (const [bar, inset, center] of [[geometry.titlebar, 96, 20], [geometry.fullscreenTitlebar, 16, geometry.titlebar?.height / 2]]) {
    if (!bar?.controls.length || Math.abs(bar.controls[0].left - inset) > 1 || bar.controls.some(control =>
      Math.abs((control.top + control.bottom) / 2 - center) > 1 ||
      !matchesPixels(control.right - control.left, 34) || !matchesPixels(control.bottom - control.top, 34))) {
      failures.push(`标题栏按钮尺寸或对齐异常（左边距 ${inset}px）`);
    }
  }
  if (!geometry.sourceList || geometry.sourceList.rowHeight > 40 || geometry.sourceList.titleHeight > 21 || Math.abs(geometry.sourceList.icon.width - 18) > 1 || Math.abs(geometry.sourceList.folder.width - 13) > 1 || Math.abs(geometry.sourceList.sourceFontSize - geometry.sourceList.groupFontSize) > .1 || Math.abs(geometry.sourceList.libraryFontSize - geometry.sourceList.groupFontSize) > .1 || geometry.sourceList.libraryHeadingBottom > geometry.sourceList.libraryFilterTop + 1 || geometry.sourceList.sourceHeadingTop - geometry.sourceList.libraryNavBottom > 14) failures.push("来源列表的图标、字号层级或阅读分类间距异常");
  if (!geometry.longLabels) failures.push("长来源名称或长通知遮挡状态、关闭或撤销控件");
  const theme = geometry.theme;
  const white = "rgb(255, 255, 255)";
  if (!theme || theme.accent !== "#111" || theme.readDot !== "rgba(0, 0, 0, 0)" || theme.unreadDot !== "rgb(17, 17, 17)" || !theme.underline?.includes("0.0666667 0.0666667 0.0666667")
    || !theme.cardShadow?.includes("rgba(0, 0, 0, 0.12)") || theme.selectedEntry !== "rgb(237, 237, 237)" || theme.selectedSource !== theme.selectedEntry
    || theme.filterInk !== "rgb(17, 17, 17)" || theme.filterBackground !== "rgb(230, 230, 230)"
    || theme.surfaces.some((color, i) => color !== (i === 0 ? "rgb(250, 250, 250)" : white))) {
    failures.push("浅色界面、导航选中状态、划词状态或浮层层级未保持一致");
  }
  if (!theme?.idleTools || theme.plainEntryRadius !== "0px" || theme.selectedEntryShadow !== "none" || theme.titlebarButtonRadius !== "4px" || theme.readerButtonRadius !== theme.titlebarButtonRadius || theme.assistantMessageBackground !== "rgba(0, 0, 0, 0)") {
    failures.push("文章目录、工具栏或 AI 回答的表面样式不一致");
  }
  const primaryControls = geometry.controls?.primary || [];
  if (primaryControls.length !== 3 || primaryControls.some((control) => !control || control.minHeight < 32)
    || ['font', 'size', 'weight', 'radius', 'background'].some((property) => new Set(primaryControls.map((control) => control?.[property])).size !== 1)
    || geometry.controls.ui.some((text) => !text || text.font !== primaryControls[0].font)
    || geometry.controls.tabular !== 'tabular-nums'
    || geometry.controls.reading.slice(1).some((text) => text?.size !== '14.5px')
    || geometry.controls.reading.some((text) => !text || text.font !== geometry.controls.article?.font)
    || geometry.controls.assistantCode?.background !== type?.codeBackground
    || primaryControls[0].radius !== theme?.titlebarButtonRadius || primaryControls[0].background !== "rgb(17, 17, 17)"
    || geometry.controls.article?.font === primaryControls[0]?.font) failures.push("跨面板按钮与界面字体不统一，或正文字体角色丢失");
  if (geometry.controls?.inlineStrong?.display !== 'inline' || geometry.controls.inlineStrong.transform !== 'none') failures.push("AI 正文加粗被角色标签样式污染");
  const shouldDockAssistant = geometry.viewport && geometry.viewport.width >= 1380;
  if (shouldDockAssistant && geometry.assistant && geometry.assistant.panel.left < geometry.assistant.scroll.right - 1) {
    failures.push("超宽窗口中的 AI 学习面板覆盖了正文滚动区，而非停靠在右侧");
  }
  if (outputDirectory) {
    await mkdir(outputDirectory, { recursive: true });
    await writeFile(path.join(outputDirectory, `${viewport.name}.png`), await window.webContents.capturePage().then((image) => image.toPNG()));
  }
  return { viewport, geometry, failures };
}

async function createMathJaxFixture() {
  await mathjax.init({
    loader: { load: ["input/tex", "output/svg"] },
    tex: { packages: { "[+]": ["base", "ams", "newcommand"] } }
  });
  // This is MathJax's real SVG container shape, not a hand-written surrogate.
  // It intentionally exceeds the narrow article column so the audit verifies
  // that only the app-owned outer wrapper scrolls while its tag stays clear.
  const node = await mathjax.tex2svgPromise(String.raw`\begin{aligned}
    \frac{\prod_{j=1}^{m}(a_j+b_j+c_j+d_j+e_j+f_j+g_j+h_j+i_j+k_j+l_j)}{\sum_{k=1}^{m}(u_k+v_k+w_k+r_k+s_k+t_k)}
    &+ \underbrace{\operatorname{ScientificSpaces}(x_1,x_2,x_3,x_4,x_5,x_6,x_7,x_8)}_{\text{wide MathJax SVG formula}} \\
    &+ \sum_{i=1}^{n}\frac{\alpha_i\,\beta_i\,\gamma_i\,\delta_i}{\sqrt{1+\lambda_i^2+\mu_i^2}}
  \end{aligned}`, { display: true });
  return mathjax.startup.adaptor.outerHTML(node);
}

async function auditNativeEquationLayout() {
  const { ScientificMathRenderer } = require(path.join(root, "dist/main/main/mathjax-renderer.js"));
  const { extractReaderArticleAsync } = require(path.join(root, "dist/main/main/reader-extraction.js"));
  const { withArticleDocument } = require(path.join(root, "dist/main/main/article-document.js"));
  const { ScientificArticleVisualAuditor } = require(path.join(root, "dist/main/main/scientific-visual-audit.js"));
  const { load } = require("cheerio");
  const math = new ScientificMathRenderer();
  await math.ready();
  const source = String.raw`<article><p>${"Formula numbering and references remain consistent. ".repeat(12)}</p>
    <p>\begin{equation}x=1\label{first}\end{equation}</p>
    <p>\begin{align}S(q,i)&=H(q)+\partial_i H(q)-q\cdot\nabla H(q)\label{a}\\[5pt]
      &=H(q)+(e_i-q)\cdot\nabla H(q)\label{b}\end{align}</p><p>References $\eqref{a}$ and $\eqref{b}$.</p></article>`;
  const extracted = await extractReaderArticleAsync(source, "https://kexue.fm/archives/11854", { id: "native-fixture", title: "Native equations" }, math);
  if (extracted?.article.formulaDiagnostics?.rendered !== 4 || extracted.article.formulaDiagnostics.fallback) throw new Error("Native equation fixture did not render completely");
  const article = withArticleDocument(extracted.article);
  const auditor = new ScientificArticleVisualAuditor(root);
  try {
    const failures = await auditor.inspect(article);
    if (failures.length) throw new Error(failures.join("\n"));
    // Positive geometry alone is insufficient: prove the checker catches
    // the original percentage-SVG/viewBox loss after the structure roundtrip.
    const broken = load(article.contentHtml);
    broken(".reader-equation--native-tags mjx-container > svg").removeAttr("viewBox").attr("width", "100%");
    const negative = await auditor.inspect({ ...article, contentHtml: broken.html() });
    if (!negative.some(message => message.includes("编号与主体重叠"))) throw new Error("Native SVG collision negative control was not detected");
    console.log("Native SVG equations: three viewports passed; collision negative control detected");
  } finally {
    await auditor.close();
  }
}

await app.whenReady();
const mathJaxSvg = await createMathJaxFixture();
const window = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: { contextIsolation: true, sandbox: true } });
let auditFailed = false;
try {
  const report = [];
  for (const viewport of viewports) report.push(await auditViewport(window, viewport, mathJaxSvg));
  console.log(JSON.stringify(report, null, 2));
  const failed = report.flatMap((item) => item.failures.map((failure) => `${item.viewport.name}: ${failure}`));
  if (failed.length) throw new Error(failed.join("\n"));
  await auditNativeEquationLayout();
} catch (error) {
  auditFailed = true;
  console.error("Reading Hub visual audit failed:", error);
} finally {
  if (!window.isDestroyed()) window.destroy();
  // `app.quit()` can discard `process.exitCode` during Electron shutdown. Use
  // the explicit exit status so CI and local quality gates fail reliably.
  app.exit(auditFailed ? 1 : 0);
}
