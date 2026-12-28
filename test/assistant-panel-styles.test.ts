import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { JSDOM } from "jsdom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AiMarkdownContent } from "../src/renderer/ai-markdown";

const styles = readFileSync(resolve(import.meta.dirname, "../src/renderer/styles.css"), "utf8");

describe("assistant panel minimization", () => {
  it("keeps a dedicated symbolic minimized launcher outside the responsive sidebar layout", () => {
    expect(styles).toContain(".reader-ai-panel.is-minimized { display: none; }");
    expect(styles).toContain(".assistant-launcher { position: absolute;");
    expect(styles).toContain("right: 20px; bottom: 20px;");
    expect(styles).toMatch(/\.assistant-launcher\s*\{[^}]*border-radius:\s*var\(--control-radius\)/);
    expect(styles).toContain(".assistant-header-actions { display: flex;");
  });

  it("keeps module recovery compact and uses the shared action controls", () => {
    expect(styles).toMatch(/\.ai-markdown-load-error\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;[^}]*align-items:\s*center;[^}]*gap:\s*8px;[^}]*font:\s*400 11px\/1\.5 var\(--font-ui\)/s);
    expect(styles).toMatch(/\.ai-markdown-load-error p\s*\{[^}]*min-width:\s*0;[^}]*margin:\s*0;[^}]*overflow-wrap:\s*anywhere/s);
    expect(styles).toMatch(/\.ai-message-content--plain\s*\{\s*white-space:\s*pre-wrap;/);
    expect(styles).toMatch(/\.ai-markdown-load-error\s*\{[^}]*color:\s*var\(--ink-soft\)/s);
    expect(styles).not.toMatch(/\.ai-markdown-load-error button\s*\{[^}]*(?:font:|border-radius:|background:)/s);
  });
});

describe("assistant answer typography", () => {
  it("separates the panel title and questions from answer prose and preserves provider names", () => {
    expect(styles).toMatch(/\.reader-ai-panel > header strong\s*\{[^}]*font:\s*var\(--font-panel-title\)/);
    expect(styles).toMatch(/\.ai-message\.user \.ai-message-content\s*\{[^}]*var\(--font-ui\)/);
    expect(styles).not.toMatch(/\.ai-message > strong\s*\{[^}]*text-transform:\s*uppercase/);
    expect(styles).toMatch(/\.ai-message-content\s*\{[^}]*font:\s*14\.5px\/1\.8 var\(--font-reading\)/);
  });

  it("bounds only the excerpt and keeps quotes, lists and code consistent in both answer surfaces", () => {
    const answer = renderToStaticMarkup(createElement(AiMarkdownContent, {
      text: "> 回答中的引用\n\n- 第一项\n- 第二项\n\n```ts\nconst n = 1\n```"
    }));
    const { window } = new JSDOM(`<style>${styles}</style>
      <aside class="reader-ai-panel"><div class="ai-messages"><div class="ai-message assistant">${answer}</div></div></aside>
      <aside class="selection-assistant-card"><blockquote>原文节选</blockquote><div class="selection-assistant-answer">${answer}</div></aside>`);
    try {
      const style = (selector: string) => window.getComputedStyle(window.document.querySelector(selector)!);
      const excerpt = style(".selection-assistant-card > blockquote");
      expect(excerpt.maxHeight).toBe("3lh");
      expect(excerpt.overflow).toBe("auto");
      for (const container of [".ai-messages", ".selection-assistant-answer"]) {
        expect(style(container).overflow).toBe("auto");
        expect(style(`${container} .ai-markdown-quote`).maxHeight).not.toBe(excerpt.maxHeight);
        expect(style(`${container} .ai-markdown-quote > p`).marginTop).toBe("0px");
        expect(style(`${container} li + li`).marginTop).toBe("0.35em");
        expect(style(`${container} pre`).overflow).toBe("auto");
      }
    } finally {
      window.close();
    }
  });
});
