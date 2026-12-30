import { inlineDollarMathAt, isEscapedDelimiter } from "./tex";

type MathMatch = { tex: string; displayMode: boolean; end: number };

export function mathAt(input: string, index: number): MathMatch | undefined {
  if (input[index] !== "$" && input[index] !== "\\") return;
  if (input[index] === "\\" && !["(", "[", "b"].includes(input[index+1])) return;
  if (isEscapedDelimiter(input, index)) return;
  if (input.startsWith("$$", index)) return delimitedMath(input, index, "$$", "$$", true);
  if (input.startsWith("\\[", index)) return delimitedMath(input, index, "\\[", "\\]", true);
  if (input.startsWith("\\(", index)) return delimitedMath(input, index, "\\(", "\\)", false);
  if (input.startsWith("\\begin{", index)) return environmentMath(input, index);
  if (input[index] === "$") return inlineDollarMath(input, index);
  return undefined;
}

/** An explicit math field can hold bare TeX or one complete delimited
 * expression. Environments are TeX themselves and keep their authored mode. */
export function mathCarrierSource(tex: string, displayMode: boolean): Pick<MathMatch, "tex" | "displayMode"> {
  const match = mathAt(tex, 0);
  if (!match || match.end !== tex.length || match.tex === tex) return { tex, displayMode };
  return { tex: match.tex, displayMode: displayMode || match.displayMode };
}

function delimitedMath(input: string, index: number, open: string, close: string, displayMode: boolean): MathMatch | undefined {
  let end = input.indexOf(close, index + open.length);
  while (end >= 0 && isEscapedDelimiter(input, end)) end = input.indexOf(close, end + 1);
  if (end < 0) return undefined;
  const tex = input.slice(index + open.length, end).trim();
  return tex ? { tex, displayMode, end: end + close.length } : undefined;
}

function environmentMath(input: string, index: number): MathMatch | undefined {
  const start = input.slice(index).match(/^\\begin\{(align\*?|aligned|eqnarray\*?|split|equation\*?|gather\*?|gathered|multline\*?|cases|array|smallmatrix|matrix|pmatrix|bmatrix|vmatrix|Vmatrix)\}/);
  if (!start) return undefined;
  const environment = start[1];
  const boundary = /\\(begin|end)\{([A-Za-z]+\*?)\}/g;
  boundary.lastIndex = index + start[0].length;
  let depth = 1;
  for (let next; (next = boundary.exec(input));) {
    if (next[2] !== environment || isEscapedDelimiter(input, next.index)) continue;
    depth += next[1] === "begin" ? 1 : -1;
    if (!depth) return { tex: input.slice(index, boundary.lastIndex), displayMode: true, end: boundary.lastIndex };
  }
  return undefined;
}

function inlineDollarMath(input: string, index: number): MathMatch | undefined {
  const match = inlineDollarMathAt(input, index);
  return match ? { ...match, displayMode: false } : undefined;
}
