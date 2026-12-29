import type { ArticleNode, TextNode } from "./article-document";

const letters: Record<string,string> = {
  alpha:"α", beta:"β", gamma:"γ", delta:"δ", epsilon:"ϵ", varepsilon:"ε", zeta:"ζ", eta:"η", theta:"θ", vartheta:"ϑ",
  iota:"ι", kappa:"κ", varkappa:"ϰ", lambda:"λ", mu:"μ", nu:"ν", xi:"ξ", omicron:"ο", pi:"π", varpi:"ϖ",
  rho:"ρ", varrho:"ϱ", sigma:"σ", varsigma:"ς", tau:"τ", upsilon:"υ", phi:"ϕ", varphi:"φ", chi:"χ", psi:"ψ", omega:"ω",
  Gamma:"Γ", Delta:"Δ", Theta:"Θ", Lambda:"Λ", Xi:"Ξ", Pi:"Π", Sigma:"Σ", Upsilon:"Υ", Phi:"Φ", Psi:"Ψ", Omega:"Ω"
};
export const standaloneGreek = new RegExp(
  "(?<![^\\s({[=+,;（，。；：])\\\\(?:" + Object.keys(letters).join("|") + ")(?!\\.[A-Za-z0-9])(?=$|[\\s()}\\],.:;!?，。：；！？（）])", "gu"
);

function previewCopy(node: ArticleNode, previous?: ArticleNode): boolean {
  if (node.type !== "element" || node.tag !== "span" || Object.keys(node.attrs).length ||
      previous?.type !== "asset" || previous.kind !== "math" || !previous.display ||
      previous.element.tag === "code" || !previous.tex?.includes("\\") ||
      !node.children.some(c => c.type === "text" && c.text.includes("\\"))) return false;

  // Old previews may themselves have been tokenized. Reconstruct only
  // literal text and complete formulas, never links, targets or other media.
  let copy = "";
  for (const child of node.children) {
    if (child.type === "text") copy += child.text;
    else if (child.type === "asset" && child.kind === "math" && child.tex && !child.tag &&
      !child.element.attrs["data-reader-target"] && !child.element.attrs["data-reader-ref"]) {
      copy += child.display ? child.tex : "$" + child.tex + "$";
    } else return false;
  }
  if (copy.trim() === previous.tex) return true;
  // The legacy environment tokenizer trimmed the two inner edges, and
  // sometimes retained only the body before the final line break.
  const [body, tail] = node.children;
  if (node.children.length !== 2 || body.type !== "asset" || !body.display || tail.type !== "text"
      || tail.text.trim() !== "\\\\") return false;
  const match = /^\\begin\{([a-zA-Z]+\*?)\}([\s\S]+)\\end\{\1\}\\\\$/.exec(previous.tex);
  return !!match && (body.tex === match[2].trim() ||
    body.tex === "\\begin{" + match[1] + "}" + match[2].trim() + "\\end{" + match[1] + "}");
}

/** Presentation only. Neither a saved document nor a rewrite fingerprint
 * should change when an old preview or an isolated Greek name is displayed. */
export function articleMathPresentation(nodes: ArticleNode[]): Map<ArticleNode,string> {
  const changes = new Map<ArticleNode,string>();
  let hasMath = false;
  let run: TextNode[] = [];
  function flush() {
    if (run.some(n => n.text.includes("\\"))) {
      const text = run.map(n => n.text).join("");
      let index = 0, offset = 0, cursor = 0, value = "";
      function finishNode() {
        if (cursor) changes.set(run[index], value + run[index].text.slice(cursor));
        offset += run[index++].text.length;
        value = "";
        cursor = 0;
      }
      for (const m of text.matchAll(standaloneGreek)) {
        while (offset + run[index].text.length <= m.index) finishNode();
        const node = run[index], start = m.index - offset;
        if (start + m[0].length > node.text.length) continue;
        value += node.text.slice(cursor, start) + letters[m[0].slice(1)];
        cursor = start + m[0].length;
      }
      finishNode();
    }
    run = [];
  }
  function visit(children: ArticleNode[]) {
    children.forEach((n, i) => {
      if (n.type === "text") { run.push(n); return; }
      if (n.type === "element" && /^(span|b|strong|em|i|small|mark|s|del)$/.test(n.tag)) {
        if (previewCopy(n, children[i - 1])) changes.set(n, "");
        else visit(n.children);
        return;
      }
      flush();
      if (n.type === "asset" && n.kind === "math") hasMath = true;
      if (n.type === "element" && !/^(pre|kbd|code|a|svg|math|mjx-container)$/.test(n.tag)) {
        visit(n.children);
        flush();
      }
    });
  }
  visit(nodes);
  flush();
  if (!hasMath) changes.clear();
  return changes;
}
