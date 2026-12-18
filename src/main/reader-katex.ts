import { load } from "cheerio";
import katex, { type KatexOptions } from "katex";
import { normalizeTeXText } from "../shared/tex";

/** Keep KaTeX's semantic annotation stable for export, rewrite and fingerprints. */
export function renderReaderKaTeX(tex: string, options: KatexOptions): string {
  const input = normalizeTeXText(tex);
  const html = katex.renderToString(input, options);
  if (input === tex) return html;
  const $ = load(html, {}, false);
  $('annotation[encoding="application/x-tex"], .katex-error').text(tex);
  return $.root().html() ?? html;
}
