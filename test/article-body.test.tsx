// @vitest-environment jsdom
import { act, createRef, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArticleBody } from "../src/renderer/article-body";
import { articleDocumentFromHtml } from "../src/main/article-document";
import { articleDocumentHtml } from "../src/shared/article-document";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("keeps large nested documents searchable and selectable while deferring only leaf prose", async () => {
  const tree = articleDocumentFromHtml(`<div>
    <p id="first">Opening text</p>
    <ol start="7"><li id="math">公式 <span class="katex"><math><semantics><mi>x</mi><annotation encoding="application/x-tex">x</annotation></semantics></math></span></li>
      <li><a href="#last">Jump</a></li><li><p>Nested</p></li></ol>
    <p><img src="https://example.com/photo.png" alt="Illustration"></p>
    <p><button>Load</button><video></video></p>
    <p><span data-reader-equation="true">Equation</span></p>
    <table><tbody><tr><td><p>Cell</p></td></tr></tbody></table>
    <pre><code>${"x".repeat(256 * 1024)}</code></pre>
    <p id="last">Unique ending</p>
  </div>`);
  const ref = createRef<HTMLDivElement>();
  const render = () => <StrictMode><ArticleBody bodyRef={ref} document={tree} onClick={vi.fn()}/></StrictMode>;
  await act(async () => root.render(render()));
  const body = ref.current!;
  expect(body).toBe(host.querySelector(".article-body"));
  expect(Array.from(body.querySelectorAll("[data-reader-prose]"), el => el.id || el.textContent))
    .toEqual(["first", "math", "Nested", "last"]);
  expect(body.querySelector("ol")?.start).toBe(7);
  expect(body.querySelector("li math annotation")?.textContent).toBe("x");
  expect(body.querySelector("a")?.getAttribute("href")).toBe("#last");
  expect(body.querySelector("img")?.dataset.readerImageUrl).toBe("https://example.com/photo.png");
  expect(body.querySelector("pre code")?.textContent).toHaveLength(256 * 1024);
  const ending = body.querySelector("#last")!;
  const range = document.createRange();
  range.selectNodeContents(ending);
  window.getSelection()!.addRange(range);
  await act(async () => root.render(render()));
  expect(body.querySelector("#last")).toBe(ending);
  expect(window.getSelection()?.toString()).toBe("Unique ending");
  expect(articleDocumentHtml(tree)).not.toContain("data-reader-prose");

  const short = articleDocumentFromHtml("<p>翻译</p>", "rewrite");
  await act(async () => root.render(<StrictMode><ArticleBody bodyRef={ref} document={short}/></StrictMode>));
  expect(ref.current?.innerHTML).toBe("<p>翻译</p>");
  expect(ending.isConnected).toBe(false);
  await act(async () => root.render(null));
  expect(ref.current).toBeNull();
});

it("only scrolls overflowing inline math, follows reflow and disconnects when the article changes", async () => {
  let resize!: () => void, tick!: FrameRequestCallback;
  const observe = vi.fn(), disconnect = vi.fn(), cancel = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(run: () => void) { resize = run; }
    observe = observe;
    disconnect = disconnect;
  });
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => { tick = run; return 17; });
  vi.stubGlobal("cancelAnimationFrame", cancel);
  const formula = '<span class="katex">x</span>';
  const html = `<p>${formula}${formula}</p><div data-reader-equation>${formula}</div>
    <table><tbody><tr><td>${formula}</td></tr></tbody></table><pre>${formula}</pre>`;
  await act(async () => root.render(<ArticleBody html={html}/>));
  const body = host.querySelector<HTMLElement>(".article-body")!;
  const formulas = [...body.querySelectorAll<HTMLElement>(".katex")];
  expect(observe.mock.calls).toEqual([[body]]);
  let width = 500;
  const rect = (size: number) => new DOMRect(10, 0, size, 20);
  Object.defineProperties(body, {
    clientWidth: { get: () => width },
    scrollWidth: { get: () => Math.max(width, 700) },
    getBoundingClientRect: { value: () => rect(width) }
  });
  formulas.forEach((el, i) => Object.defineProperties(el, {
    clientWidth: { get: () => Math.min(width, 700) },
    scrollWidth: { value: 700 },
    getBoundingClientRect: { value: () => rect(i === 1 ? 100 : 700) }
  }));
  resize();
  tick(0);
  expect([...body.querySelectorAll("[data-reader-inline-scroll]")]).toEqual([formulas[0]]);
  width = 800;
  resize();
  tick(1);
  expect(body.querySelector("[data-reader-inline-scroll]")).toBeNull();
  width = 500;
  resize();
  await act(async () => root.render(<ArticleBody html="<p>Next</p>"/>));
  expect(disconnect).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledWith(17);
  expect(body.textContent).toBe("Next");
});

it("waits for a deferred formula to enter view even when containment keeps the body within its column", async () => {
  let tick!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => { tick = run; return 1; });
  await act(async () => root.render(<ArticleBody html={'<p data-reader-prose><span class="katex">x</span></p>'}/>));
  const body = host.querySelector<HTMLElement>(".article-body")!;
  const formula = body.querySelector<HTMLElement>(".katex")!;
  let visible = false;
  const bounds = vi.fn(() => new DOMRect(24, 0, 750, 20));
  Object.defineProperties(body, {
    clientWidth: { value: 732 },
    scrollWidth: { value: 732 },
    getBoundingClientRect: { value: () => new DOMRect(0, 0, 732, 100) }
  });
  Object.defineProperties(formula, {
    checkVisibility: { value: () => visible },
    getBoundingClientRect: { value: bounds }
  });
  const toggle = () => formula.parentElement!.dispatchEvent(new Event("contentvisibilityautostatechange"));
  toggle();
  tick(0);
  expect(bounds).not.toHaveBeenCalled();
  visible = true;
  toggle();
  tick(1);
  expect(formula.hasAttribute("data-reader-inline-scroll")).toBe(true);
});
