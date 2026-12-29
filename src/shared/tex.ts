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
    if (/\s/.test(input[cursor - 1]) && /\s/.test(input[cursor + 1] || "") && opensLastDollarPair(input, cursor)) return undefined;
    if (/\s/.test(input[cursor - 1]) && input[cursor + 1] && !/[\s.,;:!?)\]}%。，；：！？）》】'"’”\-]/u.test(input[cursor + 1])) {
      // Padded pairs may touch unspaced CJK prose. Do not consume the
      // opener of a later, complete pair after an unmatched price.
      if (!/\s/.test(input[index + 1]) || !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(input[cursor + 1])
          || opensLastDollarPair(input, cursor)) return undefined;
    }
    const tex = input.slice(index + 1, cursor).trim();
    if (!tex) return undefined;
    return { tex, end: cursor + 1 };
  }
  return undefined;
}

/** Look ahead only to the next two unescaped boundaries in the run. */
export function opensLastDollarPair(input: string, index: number): boolean {
  let found = false;
  for (let j = index + 1; j < input.length && !/[\r\n]/.test(input[j]); j++) {
    if (input[j] !== "$" || isEscapedDelimiter(input, j)) continue;
    if (found) return false;
    found = true;
  }
  return found;
}

export function isEscapedDelimiter(input: string, index: number): boolean {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && input[cursor] === "\\"; cursor -= 1) slashes += 1;
  return slashes % 2 === 1;
}

/**
 * Some web TeX uses literal _, # and & in text labels. Escape them only in
 * complete plain text arguments with optional escaped punctuation. Leave
 * embedded math, alignment markers and macro parameters alone.
 * This is renderer input only, never a replacement for the source asset.
 */
export function normalizeTeXText(tex: string): string {
  if (!tex.includes("\\text") || !/[_#&]/.test(tex)) return tex;
  const tokens = /%[^\r\n]*|\\(?:[A-Za-z]+|[\s\S])/g;
  const plainGroup = /\s*\{(?:[^\\{}$%]|\\[_{}$%&# ])*\}/y;
  let punctuation = /\\.|[_#&]/g;
  let output = "", cursor = 0;
  for (let token; (token = tokens.exec(tex));) {
    // The reader extracts declarations first. In standalone TeX, retain
    // only the old underscore rule from a declaration onwards: # can name
    // a parameter and & can be an alignment token in its expansion.
    if (/^\\(?:[gex]?def|newcolumntype|DeclareMathOperator)$/.test(token[0])
      || /^\\(?:new|renew|provide|declare)(?:(?:expandable)?document|robust)?(?:command|environment)$/i.test(token[0])) {
      punctuation = /\\.|_/g;
    }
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
    output += tex.slice(cursor, tokens.lastIndex) + group[0].replace(punctuation, part => part.length === 1 ? "\\" + part : part);
    cursor = tokens.lastIndex = plainGroup.lastIndex;
  }
  return output + tex.slice(cursor);
}
