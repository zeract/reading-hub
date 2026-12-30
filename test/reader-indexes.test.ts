import { load } from "cheerio";
import { expect, it, vi } from "vitest";
import { FormulaDocument, renderMath, renderMathAsync } from "../src/main/reader-formulas";
import { selectInlineLanguages } from "../src/main/reader-inline-languages";

// 1320df6, 4672da7, c3321d3. IR order is deliberately different from DOM order.
// Generate all occurrence vectors over {absent, unique, duplicated}.
it("partitions formula records by ownership and multiplicity, with one root scan per render", async () => {
  const formulas = new FormulaDocument();
  const expressions = ["x", "y", "\\unknownCommandXYZ"];
  expressions.forEach((tex, i) => formulas.add(tex, i !== 0, "text"));
  const anchors = formulas.records.map(record => formulas.anchorMarkup(record));
  const foreign = new FormulaDocument();
  foreign.add("z", false, "text");
  const invalid = foreign.anchorMarkup(foreign.records[0]) + anchors[0].replace('anchor="0"', 'anchor="00"');
  for (let mask = 0; mask < 27; mask++) {
    const count = expressions.map((_, i) => Math.floor(mask / 3 ** i) % 3);
    const source = invalid + [2, 1, 0].map(i => anchors[i].repeat(count[i])).join("");
    const expected = [1, 0].filter(i => count[i] === 1).map(i => expressions[i]);
    const fallback = Number(count[2] === 1);
    for (const render of [renderMath, renderMathAsync]) {
      const $ = load(`<article>${source}</article>`);
      const root = $("article");
      const scan = vi.spyOn(root, "find");
      const { html, formulaDiagnostics: d } = await render($, root, formulas, undefined, new Map(), "standard");
      expect(scan).toHaveBeenCalledTimes(1);
      expect(html).not.toContain("data-reader-formula-");
      const output = load(html);
      expect(output("annotation").toArray().map(node => output(node).text())).toEqual(expected);
      expect(output(".reader-math-source").text()).toBe(fallback ? expressions[2] : "");
      expect(d).toMatchObject({ total: 3, rendered: expected.length, fallback, dropped: count.filter(n => n !== 1).length,
        display: 2, displayRendered: Number(count[1] === 1), displayFallback: fallback, displayDropped: count.slice(1).filter(n => n !== 1).length });
    }
  }
});

it("never installs a formula into a detached ancestor or across render retries", async () => {
  const f = new FormulaDocument();
  for (const tex of ["x", "y"]) f.add(tex, false, "text");
  const [outer, inner] = f.records.map(record => f.anchorMarkup(record));
  for (const [html, dropped] of [[outer.replace("</span>", inner + "</span>"), 1], [inner + outer, 0]] as const) {
    const $ = load(`<article>${html}</article>`);
    const result = await renderMathAsync($, $("article"), f, undefined, new Map(), "standard");
    expect(result.formulaDiagnostics).toMatchObject({ dropped, rendered: 2 - dropped });
    expect(load(result.html)("annotation").text()).toBe(dropped ? "x" : "yx");
  }
});

// 8c76012, c3321d3. Controls associate by exact authored ID, never CSS syntax or position.
it("selects each declared language independently of section count, control order and punctuation in IDs", () => {
  const url = "https://example.org/article";
  for (const size of [0, 1, 200]) for (const id of ["a", "panel[0]:zh", "constructor", "a.#b"]) {
    const labels = [`<button role="tab" aria-controls="${id}">中文</button>`, '<button role="tab" aria-controls="b">English</button>'];
    const prose = (language: string) => "<p>" + language.repeat(90) + "</p>";
    for (const controls of [labels.join(""), labels.reverse().join("")]) {
      const $ = load(`<article>${controls}${'<section id="unrelated"></section>'.repeat(size)}
        <div id="${id}">${prose("zh")}</div><div hidden id="b">${prose("en")}</div></article>`);
      // Count only global tab queries, not lookups within the chosen group.
      const queries: string[] = [];
      const query = new Proxy($, { apply(target, receiver, args) {
        if (typeof args[0] === "string") queries.push(args[0]);
        return Reflect.apply(target, receiver, args);
      } });
      for (const lang of ["zh", "en"]) expect(selectInlineLanguages(query, url, lang)).toMatchObject({
        activeLanguage: lang, html: prose(lang), variants: [{ language: "zh" }, { language: "en" }]
      });
      expect(selectInlineLanguages(query, url, "fr")).toBeUndefined();
      expect(queries.filter(selector => selector.includes("aria-controls"))).toHaveLength(3);
    }
  }
});
