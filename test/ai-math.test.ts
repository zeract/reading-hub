import { load } from "cheerio";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AiMarkdownContent } from "../src/renderer/ai-markdown";
import { renderAiTeX } from "../src/renderer/ai-math";

const answer = (text: string) => load(renderToStaticMarkup(createElement(AiMarkdownContent, { text })));

// 5dda081, eb3f05b — exercise the parser used by learning answers, including
// literal Markdown code, incomplete prices and adjacent punctuation.
it("renders each delimited formula exactly once without consuming code or prose", () => {
  for (const [open, close, mode] of [["$", "$", "inline"], ["\\(", "\\)", "inline"], ["$$", "$$", "display"], ["\\[", "\\]", "display"]]) {
    for (const tex of ["t", "(4,16,16)", "q_i = e^{z_i}", "L(p, q) = \\sum_i p_i S(q, i)"]) {
      const literal = open + tex + close;
      const $ = answer("使用 `" + literal + "` 作为代码，再看 " + literal + "。");
      expect($("code").text()).toBe(literal);
      expect($(".katex")).toHaveLength(1);
      expect($(".ai-math-" + mode + " annotation").text()).toBe(tex);
      $(".ai-math-" + mode).remove();
      expect($(".ai-markdown").text()).toBe("使用 " + literal + " 作为代码，再看 。");
    }
  }
});

it("keeps unmatched prices as text and adjacent formulas in authored order", () => {
  const text = "价格是 $5，暂不计算。";
  expect(answer(text)(".ai-markdown").text()).toBe(text);
  const $ = answer("第 $t$ 个 query 的 VAE 压缩率为 $(4,16,16)$。");
  expect($(".ai-math-inline annotation").map((_, n) => $(n).text()).get()).toEqual(["t", "(4,16,16)"]);
  const mixed = answer("设 $q_i = e^{z_i}$，并且\n\\[L(p, q) = \\sum_i p_i S(q, i)\\]");
  expect(mixed(".ai-math-inline annotation").text()).toBe("q_i = e^{z_i}");
  expect(mixed(".ai-math-display annotation").text()).toBe("L(p, q) = \\sum_i p_i S(q, i)");
});

it.each([
  "\\begin{align}\\text{MoE:}&\\quad d \\to D \\to d \\\\ \\text{LatentMoE:}&\\quad d/2 \\to D \\to d/2\\end{align}",
  "\\[ P{\\max}=\\min\\left(P{\\text{peak}},\\; I\\times B_{\\text{mem}}\\right) \\]"
])("renders a standalone model equation as one display block", tex => {
  const $ = answer(tex);
  expect($(".katex-display")).toHaveLength(1);
  expect($(".ai-math-fallback, .katex-error")).toHaveLength(0);
});

it("keeps multiple explicit equation tags and does not discard unresolved references",()=>{
 const tex=String.raw`\begin{align}x&=1\tag{7}\\y&=2\tag{8}\end{align}`;
 const result=renderAiTeX(tex,true);expect(result.html).toContain('katex');expect(load(result.html!)(".tag").text()).toContain('(7)(8)');
 expect(renderAiTeX(String.raw`\eqref{7}`,false).html).toContain('7');
});
