export type InlineDollarMath = { tex: string; end: number };

/**
 * Returns the TeX wrapped by a matched, unescaped inline `$…$` pair.
 *
 * A closing dollar cannot precede a digit (the next price). When preceded by
 * whitespace it closes only before a separator/end, not the start of another
 * formula. Keep padded author TeX without guessing mathematical contents:
 * valid math can
 * be a single symbol (`$t$`) or a tuple (`$(4,16,16)$`), neither of which has
 * an operator or a TeX command to key off. Literal code is excluded by each
 * caller before this lexer is used; an unmatched price such as `$5` remains
 * ordinary text because it has no closing delimiter.
 */
export function inlineDollarMathAt(input: string, index: number): InlineDollarMath | undefined {
  if (input[index] !== "$" || isEscapedDelimiter(input, index) || input[index + 1] === "$") return undefined;
  for (let cursor = index + 1; cursor < input.length; cursor += 1) {
    if (input[cursor] === "\n" || input[cursor] === "\r") return undefined;
    if (input[cursor] !== "$") continue;
    if (isEscapedDelimiter(input, cursor)) {
      // An escaped display pair cannot close an earlier price or inline
      // opener. A lone escaped dollar followed by a closing $ remains valid.
      if (input[cursor+1] === "$" && input.includes("\\$$", cursor+2)) return undefined;
      continue;
    }
    if (/[0-9]/.test(input[cursor + 1] || "")) return undefined;
    if (/\s/.test(input[cursor - 1]) && input[cursor + 1] && !/[\s.,;:!?)\]}%。，；：！？）》】'"’”\-]/u.test(input[cursor + 1])) return undefined;
    const tex = input.slice(index + 1, cursor).trim();
    if (!tex) return undefined;
    return { tex, end: cursor + 1 };
  }
  return undefined;
}

export function isEscapedDelimiter(input: string, index: number): boolean {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && input[cursor] === "\\"; cursor -= 1) slashes += 1;
  return slashes % 2 === 1;
}

/**
 * Some web TeX uses literal underscores in text identifiers. Both local
 * engines require an escape there. Only accept a complete plain text argument
 * with optional escaped punctuation. Leave embedded math and commands alone.
 * This is renderer input only, never a replacement for the source asset.
 */
export function normalizeTeXText(tex: string): string {
  if (!tex.includes("_") || !tex.includes("\\text")) return tex;
  const tokens = /%[^\r\n]*|\\(?:[A-Za-z]+|[\s\S])/g;
  const plainGroup = /\s*\{(?:[^\\{}$%]|\\[_{}$%&# ])*\}/y;
  let output = "", cursor = 0;
  for (let token; (token = tokens.exec(tex));) {
    if (token[0] === "\\verb") {
      const start = tokens.lastIndex + Number(tex[tokens.lastIndex] === "*");
      const end = tex.indexOf(tex[start], start + 1);
      if (end < 0) break;
      tokens.lastIndex = end + 1;
      continue;
    }
    if (!/^\\text(?:normal|rm|sf|tt|bf|it|up|sl|sc)?$/.test(token[0])) continue;
    plainGroup.lastIndex = tokens.lastIndex;
    const group = plainGroup.exec(tex);
    if (!group) continue;
    output += tex.slice(cursor, tokens.lastIndex) + group[0].replace(/\\.|_/g, part => part === "_" ? "\\_" : part);
    cursor = tokens.lastIndex = plainGroup.lastIndex;
  }
  return output + tex.slice(cursor);
}
