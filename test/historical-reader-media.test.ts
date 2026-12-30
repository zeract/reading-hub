import { load } from "cheerio";
import { describe, expect, it } from "vitest";
import { prepareSanitizedContent, selectReaderCover } from "../src/main/reader-extraction";
import { readerImageFailure, ReaderImageHttpError, readerImageDiagnostic } from "../src/main/reader-image-retry";

const page = "https://example.org/blog/post";
const base = "https://cdn.example.org/content/";
function sources(body: string) {
  const { html } = prepareSanitizedContent(body, page, base);
  expect(selectReaderCover(html, "https://example.org/cover.jpg"), body).toBeUndefined();
  return load(html)("img").toArray().map(node => node.attribs.src);
}

describe("authored reader media", () => {
  // 690f22a 76d1cab d6b39ea 6aaff5d 77102d9 ca0e6ac
  it("selects the largest valid candidate independent of order, descriptor syntax and wrapping", () => {
    for (const unit of ["x", "w"]) {
      const candidates = [1, 2, 3].map(size => `w_${size},q_90.png ${size}${unit}`);
      for (const first of candidates) {
        const rest = candidates.filter(value => value !== first);
        for (const order of [rest, rest.slice().reverse()]) {
          const set = [first, "invalid.png 100w 2x", ...order].join(",\t");
          const thumb = '<img src="small.png" data-src="preview.png">';
          const expected = base + "w_3,q_90.png";
          for (const body of [
            `<img src="small.png" srcset="${set}">`,
            `<picture><source srcset="tiny.png 1${unit}"><source srcset="${set}">${thumb}</picture>`,
            `<a href="notes"><img src="small.png" data-srcset="${set}"></a>`
          ]) expect(sources(body), body).toEqual([expected]);
          expect(sources(`<a href="original.png"><img srcset="${set}"></a>`)).toEqual([base + "original.png"]);
        }
      }
    }
  });

  // cd7ebf5 c85bc2f 2413b61 e654bb6 a900d0a
  it("merges equivalent fallbacks locally but keeps query identities and separate authored figures", () => {
    for (const tag of ["span", "picture", "div"]) {
      for (const reverse of [true, false]) {
        const lazy = `<${tag}><img data-src="plot-320x160.png?id=1"></${tag}>`;
        const fallback = '<noscript><img src="plot.png?id=1"></noscript>';
        const pair = reverse ? fallback + lazy : lazy + fallback;
        for (const count of [1, 2, 3]) {
          const body = Array.from({length: count}, (_, i) =>
            `<figure>${pair}<img src="plot.png?id=2"><figcaption>Chart ${i}</figcaption></figure>`
          ).join("");
          expect(sources(body), body).toEqual(Array(count).fill([base + "plot.png?id=1", base + "plot.png?id=2"]).flat());
        }
      }
    }
  });

  // c3321d3. Reusing a URL across two authored positions preserves both images.
  it("separates authored positions by text, paragraphs, captions and nested figures", () => {
    const img = '<img src="plot.png">';
    const fallback = `<noscript>${img}</noscript>`;
    for (const tag of ["div", "figure"]) {
      for (const separator of ["Again", "<p>Again</p>", "<figcaption>First</figcaption>"]) {
        for (const [left, right] of [[img, img], [img, fallback], [fallback, img], [`<span>${img}</span>`, fallback]]) {
          const body = `<${tag}>${left}${separator}${right}</${tag}>`;
          expect(sources(body), body).toEqual([base + "plot.png", base + "plot.png"]);
        }
      }
    }
    const nested = `<figure>${img}<figcaption>Chart</figcaption></figure>`;
    expect(sources(`<figure>${nested}${nested}</figure>`)).toHaveLength(2);
  });

  it("keeps adjacent multi-image fallbacks equivalent across whitespace and comments", () => {
    for (const gap of ["", " \n ", "<!-- between -->"]) {
      const list = '<img src="a.png">' + gap + '<img src="b.png">';
      const fallback = `<noscript>${list}</noscript>`;
      for (const body of [list + gap + fallback, fallback + gap + list, `<div>${list}${gap}${list}</div>`]) {
        expect(sources(body), body).toEqual([base + "a.png", base + "b.png"]);
      }
    }
  });

  // e86340c
  it("classifies every HTTP error consistently across persistent and displayed image diagnostics", () => {
    for (let status = 400; status < 600; ++status) {
      const error = new ReaderImageHttpError(status);
      const retryable = [408, 429, 500, 502, 503, 504].includes(status);
      expect(readerImageFailure(error)).toEqual({reason: 'http_' + status, retryable});
      expect(readerImageDiagnostic(error).message).toContain(`[IMAGE_HTTP_${status}]`);
    }
  });
});
