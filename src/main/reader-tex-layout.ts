import { normalizeTeXText } from "../shared/tex";
import { readTeXGroup } from "./reader-math-macros";

/** Adapt layout-only LaTeX to the local engines. Keep the actual TeX in
 * the document, annotations and rewrite assets. Never expand author macros. */
export function readerTeXInput(source: string): string {
  let tex = normalizeTeXText(source);
  if (/%|\\(?:verb|[egx]?def|(?:new|renew|provide)command|newcolumntype|label|tag|ref|eqref)\b/.test(tex)) return tex;

  // A boxed expression is already in math mode. Only the unnumbered,
  // complete single environment has an equivalent nested form.
  const box = /^\\boxed\s*\{\s*\\begin\{(align|gather)\*\}([\s\S]*)\\end\{\1\*\}\s*\}$/.exec(tex);
  if (box && !/\\(?:begin|end)\{(?:align|gather)\*\}/.test(box[2])) {
    const nested = box[1] + "ed";
    tex = "\\boxed{\\begin{" + nested + "}" + box[2] + "\\end{" + nested + "}}";
  }

  // The engines support native aligned columns, but not widthof-based
  // fixed widths. Change only a complete column specification, never cells.
  if (tex.includes("\\widthof")) {
    const start = /(?<!\\)\\begin\{array\}\s*(?=\{)/g;
    let result = "", cursor = 0;
    while (start.exec(tex)) {
      const columns = readTeXGroup(tex, start.lastIndex);
      if (!columns) break;
      result += tex.slice(cursor, start.lastIndex) + "{" + columns.content.replace(
        /(?<!\\)([LCR])\{\\widthof\{[^{}]*\}\}/g, (_, alignment: string) => alignment.toLowerCase()
      ) + "}";
      cursor = start.lastIndex = columns.next;
    }
    tex = result + tex.slice(cursor);
  }

  // Some escaped HTML carries an extra slash before a literal hash.
  // Do not touch row separators, alignment or TeX parameter numbers.
  if (tex.includes("\\\\#") && !/\\(?:begin|end)\b|&|\\\\(?!#)|#(?:#|\d)/.test(tex)) {
    tex = tex.replace(/(?<!\\)\\\\#(?=[A-Za-z])/g, "\\#");
  }
  return tex;
}
