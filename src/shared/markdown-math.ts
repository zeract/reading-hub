import { inlineDollarMathAt, isEscapedDelimiter } from "./tex";

export type AiMathSegment =
  | { type: "text"; value: string }
  | { type: "math"; tex: string; displayMode: boolean };

type MathMatch = { tex: string; displayMode: boolean; end: number };

/**
 * Split a model response into plain text and a deliberately small, predictable
 * subset of TeX delimiters. The plain text stays a React text node; only HTML
 * produced by KaTeX is ever inserted as markup.
 */
export function tokenizeAiMath(input: string): AiMathSegment[] {
  const segments: AiMathSegment[] = [];
  let text = "";
  let index = 0;
  let fencedCode = false;

  const pushText = () => {
    if (text) segments.push({ type: "text", value: text });
    text = "";
  };

  while (index < input.length) {
    if (input.startsWith("```", index)) {
      fencedCode = !fencedCode;
      text += "```";
      index += 3;
      continue;
    }
    // Inline Markdown code is equally literal: a `$` or `\begin` within it
    // must not be promoted into TeX before the Markdown renderer sees it.
    if (!fencedCode && input[index] === "`") {
      const close = input.indexOf("`", index + 1);
      if (close > index + 1 && !input.slice(index + 1, close).includes("\n")) {
        text += input.slice(index, close + 1);
        index = close + 1;
        continue;
      }
    }
    const match = fencedCode ? undefined : mathAt(input, index);
    if (!match) {
      text += input[index];
      index += 1;
      continue;
    }
    pushText();
    segments.push({ type: "math", tex: match.tex, displayMode: match.displayMode });
    index = match.end;
  }
  pushText();
  return segments;
}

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
