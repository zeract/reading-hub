import { load } from "cheerio";
import katex, { type KatexOptions } from "katex";
import { readerTeXInput } from "./reader-tex-layout";

/** Keep KaTeX's semantic annotation stable for export, rewrite and fingerprints. */
export function renderReaderKaTeX(tex: string, options: KatexOptions): string {
  const input = readerTeXInput(tex);
  const html = katex.renderToString(input, options);
  if (input === tex) return html;
  const $ = load(html, {}, false);
  $('annotation[encoding="application/x-tex"], .katex-error').text(tex);
  return $.root().html() ?? html;
}
