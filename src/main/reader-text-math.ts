import { opensLastDollarPair } from "../shared/tex";
import { standaloneGreek } from "../shared/article-math";
import type { Cheerio, CheerioAPI } from "cheerio";
import type { Element, Text } from "domhandler";
import { mathAt } from "../shared/markdown-math";
import type { FormulaDocument } from "./reader-formulas";

type Part = { node: Text | Element; start: number; end: number };
type Emphasis = { node: Element; start: number; end: number };
type Expression = { start: number; end: number; tex: string; displayMode: boolean };
const transparent = new Set(["span", "b", "strong", "em", "i", "small", "mark", "s", "del"]);

// Markdown can turn two stars or two underscores *inside* explicit TeX into
// one emphasis element, even when its contents span multiple formulas. Only
// restore paired script boundaries. Ordinary formatting contributes text.
function restoreScripts($: CheerioAPI, text: string, pairs: Emphasis[], expressions: Expression[]): void {
  const inserts = new Map<Expression, Map<number, string>>();
  function owner(at: number) {
    let low = 0, high = expressions.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (expressions[mid].end <= at) low = mid + 1;
      else high = mid;
    }
    const item = expressions[low];
    if (item && item.start < at && text[item.start] === "$" && text[item.start + 1] !== "$") return item;
  }
  for (const { node, start, end } of pairs) {
    const left = owner(start), right = owner(end);
    if (!left || !right || start === end) continue;
    const star = node.name === "em" && /[_^]/.test(text[start - 1]) && /[_^]/.test(text[end - 1]);
    const subscript = node.name === "em" && /\\math(?:bb|cal|bf|rm|sf|it|scr|frak)\{[a-zA-Z]\}$/.test(text.slice(left.start, start)) && /[{\\]/.test(text[start])
      && /[a-zA-Z0-9}]/.test(text[end - 1]) && text[end] === "{";
    // A Markdown strike can consume two TeX ties. Without a separator,
    // an adjacent letter would become part of the preceding control word.
    const ties = node.name === "del" && left === right && [start, end].some(offset =>
      /\\[a-zA-Z]+$/.test(text.slice(left.start, offset)) && /[a-zA-Z]/.test(text[offset]));
    if (!star && !subscript && !ties) continue;
    for (const [expr, offset] of [[left, start], [right, end]] as const) {
      let group = inserts.get(expr);
      if (!group) inserts.set(expr, group = new Map());
      group.set(offset, star ? "*" : ties ? "~" : "_");
    }
    $(node).replaceWith($(node).contents());
  }
  for (const [expr, group] of inserts) {
    let tex = "", cursor = expr.start + 1;
    for (const offset of [...group.keys()].sort((a, b) => a - b)) {
      tex += text.slice(cursor, offset) + group.get(offset);
      cursor = offset;
    }
    expr.tex = (tex + text.slice(cursor, expr.end - 1)).trim();
  }
}

// Match outer delimiters once, in reading order, before an inner environment
// can acquire its own marker. Never turn a semantic carrier into TeX input.
function expressionsIn(text: string, markers: RegExp, imageDescription: boolean): Expression[] {
  const result: Expression[] = [];
  function scan(offset: number, limit: number) {
    const run = text.slice(offset, limit);
    // An HTML source wrap collapses to a space. Keep hard <br> breaks and
    // paragraph boundaries distinct from this HTML-only inline view.
    const inline = run.includes("$") ? run.replace(/\n/g, " ") : run;
    let unmatchedDollar = false;
    for (let i = 0; i < run.length;) {
      const match = mathAt(run[i] === "$" && run[i+1] !== "$" ? inline : run, i);
      if (!match) {
        if (run[i] === "$") unmatchedDollar = true;
        i += run.startsWith("$$", i) ? 2 : 1;
        continue;
      }
      if (run[i] === "$" && !match.displayMode && inline !== run) {
        // Preserve TeX line comments and original source offsets.
        const source = run.slice(i + 1, match.end - 1);
        if (source.includes("\n") && /\s$/.test(source) && opensLastDollarPair(run, match.end - 1)) {
          i++;
          continue;
        }
        match.tex = source.trim();
      }
      // A caption copied from literal image alt text can contain $ as
      // a character in the middle of a word. It cannot close a preceding
      // expression or open the next one in that description.
      if (imageDescription && !match.displayMode && run[i] === "$" && /\s/.test(match.tex) && !match.tex.includes("\\") &&
          (unmatchedDollar || match.tex.endsWith("{")) &&
          [i, match.end - 1].some(k => /[A-Za-z]/.test(run[k-1] || "") && /[A-Za-z]/.test(run[k+1] || ""))) {
        i = match.end;
        continue;
      }
      result.push({ ...match, start: offset + i, end: offset + match.end });
      i = match.end;
    }
  }
  let start = 0;
  for (const marker of text.matchAll(markers)) {
    scan(start, marker.index);
    start = marker.index + marker[0].length;
  }
  scan(start, text.length);
  return result;
}

// Only the matched slices are consumed. Keep surrounding formatting, links,
// reference targets and media nodes in place. No HTML is parsed as TeX.
function replaceExpressions($: CheerioAPI, parts: Part[], matches: Expression[], formulas: FormulaDocument): void {
  let current = 0;
  for (const { node, start, end } of parts) {
    if (current >= matches.length) break;
    if (matches[current].start >= end) continue;
    if (node.type !== "text") {
      $(node).remove(); // a line break inside the expression
      continue;
    }
    let value = "", cursor = start;
    while (matches[current]?.start < end) {
      const item = matches[current];
      if (item.start >= start) {
        value += node.data.slice(cursor - start, item.start - start);
        value += formulas.add(item.tex.replace(/\u00a0/g, " ").replace(/\r/g, "\n"), item.displayMode, "text");
      }
      cursor = item.end;
      if (cursor > end) break;
      current++;
    }
    node.data = value + node.data.slice(cursor - start);
  }
}

/** Tokenize a contiguous run of prose, never a whole serialized subtree. */
export function preserveTextMath($: CheerioAPI, root: Cheerio<Element>, formulas: FormulaDocument): void {
  const markers = formulas.tokenPattern();
  const runs: { parts: Part[]; matches: Expression[] }[] = [];
  let hasFormula = formulas.records.length > 0;
  let text = "", parts: Part[] = [], pairs: Emphasis[] = [];
  function flush() {
    if (/[$\\]/.test(text)) {
      const caption = text.includes("$") && $(parts[0].node).parent("figcaption");
      const imageDescription = !!caption && caption.length === 1 &&
        caption.siblings("img").attr("alt") === text.trim().replace(/\s+/g, " ");
      const matches = expressionsIn(text, markers, imageDescription);
      if (matches.length) {
        hasFormula = true;
        restoreScripts($, text, pairs, matches);
      }
      // Check boundaries on the original run. A formatting tag in a file
      // path or a longer command must not turn a prefix into a symbol.
      if (text.includes("\\") && !$(parts[0].node).parents("a").length) {
        let i = 0;
        const symbols: Expression[] = [];
        for (const m of text.matchAll(standaloneGreek)) {
          while (matches[i]?.end <= m.index) i++;
          if (matches[i]?.start <= m.index) continue;
          symbols.push({ start: m.index, end: m.index + m[0].length, tex: m[0], displayMode: false });
        }
        if (symbols.length) {
          for (const symbol of symbols) matches.push(symbol);
          matches.sort((a, b) => a.start - b.start);
        }
      }
      if (matches.length) runs.push({ parts, matches });
    }
    text = "";
    parts = [];
    pairs = [];
  }
  function walk(parent: Element) {
    for (const node of [...parent.children]) {
      const start = text.length;
      if (node.type === "text") {
        text += node.data;
        parts.push({ node, start, end: text.length });
      } else if (node.type === "tag") {
        if (node.name === "br") {
          text += "\r";
          parts.push({ node, start, end: text.length });
        } else if (transparent.has(node.name) && !Object.keys(node.attribs).length) {
          const run = parts;
          walk(node);
          if ((node.name === "em" || node.name === "del") && run === parts) pairs.push({ node, start, end: text.length });
        } else {
          flush();
          if (node.name !== "code" && node.name !== "pre" && node.name !== "kbd") {
            walk(node);
            flush();
          }
        }
      }
    }
  }
  const element = root.get(0);
  if (element) walk(element);
  flush();
  if (hasFormula) {
    for (const run of runs) replaceExpressions($, run.parts, run.matches, formulas);
  }
}
