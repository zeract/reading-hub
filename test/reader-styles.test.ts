import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const styles = readFileSync(resolve(process.cwd(), "src/renderer/styles.css"), "utf8");

describe("reader display-equation layout", () => {
  it("confines horizontal scrolling to inline formulas measured as too wide", () => {
    expect(styles).toMatch(/\.article-body \[data-reader-inline-scroll\]\s*\{[^}]*display:\s*inline-block;[^}]*max-width:\s*100%;[^}]*overflow-x:\s*auto;/);
    expect(styles).not.toMatch(/\.article-body \.katex\s*\{[^}]*(?:overflow|display:)/);
  });

  it("owns equation tag layout outside KaTeX's private DOM", () => {
    expect(styles).toMatch(/\.article-body\s+\[data-reader-equation\]\s*>\s*\.reader-equation\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(0,1fr\)\s+auto;[^}]*min-width:\s*0/s);
    expect(styles).toMatch(/\.article-body\s+\.reader-equation__viewport\s*\{[^}]*min-width:\s*0;[^}]*overflow-x:\s*auto/s);
    expect(styles).toMatch(/\.article-body\s+\.reader-equation__content\s*\{[^}]*display:\s*flex;[^}]*width:\s*max-content;[^}]*min-width:\s*100%/s);
    expect(styles).toMatch(/\.article-body\s+\.reader-equation__tag\s*\{[^}]*align-self:\s*center;[^}]*white-space:\s*nowrap/s);
    expect(styles).toContain(".article-body [data-reader-equation] { display: block;");
    expect(styles).toContain(".article-body > mjx-container[display=\"true\"] { display: block;");
    expect(styles).not.toContain(".article-body [data-reader-equation], .article-body mjx-container[display=\"true\"]");
    expect(styles).toMatch(/\.reader-equation--mathjax\s+\.reader-equation__content\s*>\s*mjx-container\s*\{[^}]*overflow:\s*visible/s);
    expect(styles).toContain(".article-body .reader-equation--native-tags { display: block; }");
    expect(styles).not.toContain(".article-body .katex-display > .katex > .katex-html > .base");
    expect(styles).not.toContain(".article-body .katex-display > .katex > .katex-html > .tag");
  });

  it("constrains reader images and keeps the main scrolling regions intentional", () => {
    expect(styles).toContain(".article-body img { display: block; width: auto; height: auto; max-width: min(100%, 34em);");
    expect(styles).toContain(".article-body img[data-reader-zoomable=\"true\"] { cursor: zoom-in; }");
    expect(styles).toMatch(/\.reader-image-lightbox\s*\{[^}]*position:\s*fixed;[^}]*z-index:\s*30;[^}]*inset:\s*0/s);
    expect(styles).toContain(".modal-surface:not([open]) { display: none; }");
    expect(styles).toContain("max-height: calc(100vh - 32px);");
    expect(styles).toMatch(/\.reader-scroll\s*\{[^}]*min-height:\s*0;[^}]*overflow:\s*auto/s);
    expect(styles).toMatch(/\.source-list\s*\{[^}]*flex:\s*1\s+1\s+auto;[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;[^}]*overflow-x:\s*hidden/s);
    expect(styles).toMatch(/\.reader-scroll\s*\{[^}]*scrollbar-width:\s*thin;[^}]*scrollbar-color:\s*var\(--scroll-thumb\)\s+transparent/s);
    expect(styles).toContain(".reader-scroll::-webkit-scrollbar-thumb");
  });

  it("reclaims the macOS traffic-light inset while the native window is fullscreen", () => {
    expect(styles).toContain(".shell { --titlebar-leading-inset: 96px;");
    expect(styles).toContain(".shell--fullscreen { --titlebar-leading-inset: 16px; }");
    expect(styles).toContain("padding: 0 16px 0 var(--titlebar-leading-inset);");
    expect(styles).toMatch(/\.app-titlebar-actions\s*\{[^}]*height:\s*40px;[^}]*align-self:\s*start;[^}]*align-items:\s*center/s);
    expect(styles).toContain(".shell--fullscreen .app-titlebar-actions, .settings-shell--fullscreen .app-titlebar-actions { align-self: center; }");
    expect(styles).not.toContain("transform: translateY(-9px)");
    expect(styles).toMatch(/\.app-titlebar-button:hover:not\(:disabled\),\s*\.app-titlebar-button:active:not\(:disabled\),[^{]*\{[^}]*background:\s*var\(--accent-wash\)/s);
  });

  it("keeps selected-text actions and the local answer inside the reader without introducing a page scroll region", () => {
    expect(styles).toMatch(/\.reader-selection-toolbar\s*\{[^}]*position:\s*fixed;[^}]*z-index:\s*26/s);
    expect(styles).toMatch(/\.reader-selection-toolbar\s+input\s*\{[^}]*width:\s*min\(210px,45vw\)/s);
    expect(styles).toContain(".reader-selection-underlines span { position: fixed;");
    expect(styles).toContain(".selection-assistant-card { position: fixed;");
    expect(styles).toContain(".selection-assistant-answer { min-height: 72px;");
  });

  it("uses uniform toolbar surfaces and a filled icon for saved favorites", () => {
    expect(styles).toMatch(/\.app-titlebar-button,\s*\.reader-toolbar\s+\.toolbar-icon-button,\s*\.notice-close\s*\{[^}]*border-radius:\s*var\(--control-radius\);[^}]*background:\s*transparent/s);
    expect(styles).toMatch(/\.reader-toolbar\s+\.toolbar-icon-button\[aria-pressed="true"\]\s*\{[^}]*background:\s*var\(--accent-wash\);[^}]*color:\s*var\(--accent\)/s);
    expect(styles).toContain('.reader-toolbar .favorite-button.is-favorite svg { fill: currentColor; }');
  });

  it("serves the reader's Chinese face locally and prefers Palatino for Latin text", () => {
    expect(styles).toMatch(/--font-reading: Palatino,[^;]*"Noto Serif SC"[^;]*,serif;/);
    expect(styles).toMatch(/@font-face\s*\{[^}]*font-family: "Noto Serif SC";[^}]*url\("\.\/fonts\/NotoSerifSC\.ttf"\)[^}]*font-weight: 200 900;/);
    expect(styles).not.toMatch(/@import\b|url\(["']?https?:/i);
  });

  it("keeps the short missing-content note distinct from prose and lets its action wrap", () => {
    expect(styles).toMatch(/\.reader-content-notice\s*\{[^}]*flex-wrap:\s*wrap;[^}]*color:\s*var\(--muted\);[^}]*var\(--font-ui\)/s);
  });

  it("adapts the title and prose to the reading pane and uses the same width for offscreen estimates", () => {
    expect(styles).toMatch(/\.reader-scroll\s*\{[^}]*container-type: inline-size;/);
    expect(styles).toMatch(/@container \(max-width: 640px\)\s*\{\s*\.reader-article\s*\{[^}]*--reader-title-size:[^}]*--reader-base-size:/);
    expect(styles).toContain("width: var(--reader-column);");
    expect(styles).toContain("var(--reader-text-width) / var(--reader-column)");
  });

  it("keeps publisher language switching compact and bounded inside the reader toolbar", () => {
    expect(styles).toMatch(/\.reader-toolbar-settings\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;[^}]*justify-content:\s*center/s);
    expect(styles).toMatch(/\.reader-language-switcher\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;[^}]*overflow:\s*hidden/s);
    expect(styles).toMatch(/\.reader-language-switcher button\s*\{[^}]*max-width:\s*7\.5em;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap/s);
    expect(styles).toMatch(/\.reader-language-switcher button\.selected\s*\{[^}]*background:\s*var\(--selection-surface\);[^}]*color:\s*var\(--accent\)/s);
  });

  it("distinguishes system labels from reading text and selection from unread state", () => {
    expect(styles).toContain("--paper: #fafafa;");
    expect(styles).toContain("--accent: var(--ink);");
    expect(styles).toContain("--selection-surface: #ededed;");
    expect(styles).toContain('--font-ui: -apple-system,BlinkMacSystemFont,');
    expect(styles).toMatch(/\.entry-card\.selected,\s*\.entry-card\.selected:hover\s*\{[^}]*background:\s*var\(--selection-surface\);[^}]*color:\s*var\(--ink\)/s);
    expect(styles).toMatch(/\.source-filter\.selected\s*\{[^}]*background:\s*var\(--selection-surface\);[^}]*color:\s*var\(--accent\)/s);
    expect(styles).toMatch(/\.library-filter\.selected\s*\{[^}]*background:\s*var\(--selection-surface-strong\)/s);
    expect(styles).toContain(".reader-selection-underlines span { position: fixed; height: 1px; background: color-mix(in srgb,var(--accent) 65%,transparent);");
    expect(styles).toMatch(/\.selection-assistant-card\s*\{[^}]*border-radius:\s*var\(--card-radius\);[^}]*box-shadow:\s*0\s+16px\s+38px\s+var\(--shadow\)/s);
    expect(styles).toContain(".entry-card:not(.read)::before { background: var(--unread-dot); }");
    expect(styles).not.toContain(".entry-card.selected::before");
    expect(styles).toContain("font-variant-numeric: tabular-nums;");
    for (const role of ["panel", "section", "page"]) {
      expect(styles.split("--font-" + role + "-title:")[1]?.split(";")[0]).toContain("var(--font-ui)");
    }
    expect(styles).toContain("--ink: #111;");
    expect(styles).toContain("--paper-bright: #fff;");
    expect(styles).toContain("--control-radius: 4px;");
    for (const selector of [".entry-card h2", ".ai-message-content"]) {
      expect(styles.split(selector + " {")[1]?.split("}")[0]).toContain("var(--font-reading)");
    }
  });

  it("supports a reader-only view while keeping source rows intentionally compact", () => {
    expect(styles).toContain(".shell--reader-only { grid-template-columns: 0 0 minmax(0,1fr); }");
    expect(styles).toContain(".shell--reader-only > .sidebar, .shell--reader-only > .timeline { display: none; }");
    expect(styles).toMatch(/\.source-filter\s*\{[^}]*display:\s*flex;[^}]*min-height:\s*30px;[^}]*border-radius:\s*var\(--control-radius\)/s);
    expect(styles).toMatch(/\.source-title\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap/s);
    expect(styles).toMatch(/\.source-icon\s*\{[^}]*flex:\s*0\s+0\s+18px/s);
    expect(styles).toMatch(/\.source-icon--favicon\s*\{[^}]*border:\s*1px\s+solid/s);
    expect(styles).toMatch(/\.source-icon img\s*\{[^}]*object-fit:\s*contain/s);
    expect(styles).toMatch(/\.source-group-label svg\s*\{[^}]*width:\s*13px/s);
    expect(styles).toContain(".settings-shell { --titlebar-leading-inset: 96px;");
  });

  it("keeps the source collection directly beneath the reading filters with a compact local hierarchy", () => {
    expect(styles).toMatch(/\.sidebar\s*\{[^}]*gap:\s*10px/s);
    expect(styles).toMatch(/\.source-section\s*\{[^}]*flex:\s*1\s+1\s+auto;[^}]*flex-direction:\s*column;[^}]*gap:\s*1px/s);
    expect(styles).toMatch(/\.section-title\s*\{[^}]*margin:\s*1px\s+8px\s+4px;[^}]*font-size:\s*11px/s);
    expect(styles).toMatch(/\.source-group-heading\s*\{[^}]*font-size:\s*14px/s);
    expect(styles).toMatch(/\.library-filter\s*\{[^}]*font-size:\s*14px/s);
    expect(styles).toMatch(/\.source-title\s*\{[^}]*font-size:\s*14px/s);
    expect(styles).not.toContain("margin: 2px 7px -8px");
  });

  it("clips timeline titles and summaries to the card width and two lines", () => {
    expect(styles).toMatch(/\.entry-card h2\s*\{[^}]*max-width:\s*100%;[^}]*overflow:\s*hidden;[^}]*overflow-wrap:\s*anywhere;[^}]*-webkit-line-clamp:\s*2/s);
    expect(styles).toMatch(/\.summary\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*100%;[^}]*max-height:\s*calc\(1\.55em\s*\*\s*2\);[^}]*overflow:\s*hidden;[^}]*overflow-wrap:\s*anywhere;[^}]*-webkit-line-clamp:\s*2/s);
  });

  it("keeps secondary card actions available on hover, selection, keyboard focus, and touch", () => {
    expect(styles).toMatch(/\.entry-actions\s*\{[^}]*display:\s*flex;/s);
    expect(styles).toMatch(/@media\s*\(hover: hover\)\s*\{\s*\.entry-card:not\(\.selected\) \.entry-actions\s*\{[^}]*grid-area: 1 \/ 1;[^}]*visibility: hidden;/s);
    expect(styles).toContain(".entry-card:not(.selected):is(:hover,:focus-within) .entry-main:not(:active) ~ .entry-actions { visibility: visible; }");
    expect(styles).toContain(".entry-card:not(.selected):is(:hover,:focus-within) .entry-main:not(:active) .entry-source { visibility: hidden; }");
  });

  it("keeps the article index flat and the assistant visually subordinate to the reader", () => {
    expect(styles).toMatch(/\.entry-list\s*\{[^}]*padding:\s*0\s+8px/s);
    expect(styles).toMatch(/\.entry-card\s*\{[^}]*border-bottom:\s*1px\s+solid\s+var\(--line\);[^}]*border-radius:\s*0/s);
    expect(styles).toMatch(/\.entry-card\.selected,\s*\.entry-card\.selected:hover\s*\{[^}]*background:\s*var\(--selection-surface\);[^}]*color:\s*var\(--ink\);\s*\}/s);
    expect(styles).not.toContain("box-shadow: inset 2px 0 var(--accent)");
    expect(styles).toMatch(/\.ai-message\s*\{[^}]*border-bottom:\s*1px\s+solid\s+var\(--line\);[^}]*background:\s*transparent/s);
    expect(styles).toContain("--action-radius: var(--control-radius);");
  });
});
