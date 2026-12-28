import { useCallback, useId, useLayoutEffect, useRef, useState, type RefObject, type SyntheticEvent } from "react";
import { safeDocumentAttribute } from "../shared/article-document";
import { isUnclaimedEscape } from "./keyboard-events";
import type { VisitReference } from "./use-reading-progress";

type Reference = { source: HTMLElement; target: HTMLElement; isNote: boolean };
type Preview = Reference & { pinned: boolean };
type Origin = { source: HTMLElement; restore: () => void };

// References are paired by the host. Never resolve arbitrary URL fragments,
// query the rest of the application, or guess between ambiguous destinations.
function resolve(body: HTMLElement | null, element: EventTarget | null): Reference | undefined {
  const source = element instanceof Element && element.closest<HTMLElement>("[data-reader-ref]");
  if (!source || !body?.contains(source)) return;
  const token = source.dataset.readerRef;
  if (!token || !safeDocumentAttribute("data-reader-ref", token)) return;
  const targets = body.querySelectorAll<HTMLElement>(`[data-reader-target="${token}"]`);
  if (targets.length !== 1) return;
  const target = targets[0];
  const isNote = target.dataset.readerNote === "true" && Boolean(target.textContent?.trim());
  return { source, target, isNote };
}

// Only copy passive typography. Reader media, interactive links, DOM IDs
// and the backlink belong to the document, never to a second live subtree.
function noteContents(target: HTMLElement): DocumentFragment {
  const fragment = document.createDocumentFragment();
  function copy(node: Node, parent: Node) {
    if (node instanceof Text) return parent.appendChild(node.cloneNode());
    if (!(node instanceof Element) || node.matches('[data-reader-backref="true"], button, video')) return;
    if (node instanceof HTMLImageElement) return parent.appendChild(document.createTextNode(node.alt));
    if (node.matches(".katex, mjx-container, math") && !node.matches("[id], [tabindex]") &&
      !node.querySelector("[id], [href], [src], [tabindex], img, video, button")) {
      return parent.appendChild(node.cloneNode(true));
    }
    if (node.matches("p, br, strong, em, code, b, i, sub, sup, blockquote, ul, ol, li")) {
      parent = parent.appendChild(document.createElement(node.localName));
    }
    node.childNodes.forEach(child => copy(child, parent));
  }
  target.childNodes.forEach(child => copy(child, fragment));
  return fragment;
}

function ReferenceNote({ note, close, cancelLeave, leave }: {
  note: Preview; close(): void; cancelLeave(): void; leave(): void;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const { source, target } = note;
  useLayoutEffect(() => {
    const pane = source.closest<HTMLElement>(".reader-scroll");
    if (!pane) return;
    const element = panel.current!;
    element.replaceChildren(noteContents(target));
    source.setAttribute("aria-describedby", id);
    const place = () => {
      const port = pane.getBoundingClientRect();
      const anchor = source.getBoundingClientRect();
      const left = Math.max(0, port.left) + 12;
      const right = Math.min(innerWidth, port.right) - 12;
      const below = Math.min(innerHeight, port.bottom) - anchor.bottom - 20;
      const above = anchor.top - Math.max(port.top, 0) - 20;
      const width = Math.min(380, right - left);
      element.style.width = width + "px";
      element.style.left = Math.min(right - width, Math.max(left, anchor.left + (anchor.width - width) / 2)) + "px";
      element.style.maxHeight = Math.max(above, below) + "px";
      element.style.top = (below >= element.offsetHeight || below >= above
        ? anchor.bottom + 8 : anchor.top - 8 - element.offsetHeight) + "px";
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    observer?.observe(pane);
    observer?.observe(target.closest("article") ?? target);
    const outside = (event: Event) => {
      if (event.target instanceof Node && !source.contains(event.target) && !element.contains(event.target)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (!isUnclaimedEscape(event) || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      close();
    };
    const top = pane.scrollTop;
    const scroll = () => { if (pane.scrollTop !== top) close(); };
    pane.addEventListener("scroll", scroll);
    window.addEventListener("resize", place);
    window.addEventListener("keydown", escape);
    document.addEventListener("click", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      source.removeAttribute("aria-describedby");
      observer?.disconnect();
      pane.removeEventListener("scroll", scroll);
      window.removeEventListener("resize", place);
      window.removeEventListener("keydown", escape);
      document.removeEventListener("click", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [source, target, close, id]);
  return <div ref={panel} id={id} role="tooltip" className="reader-reference-note"
    onMouseEnter={cancelLeave} onMouseLeave={leave} />;
}

export function useReaderReferences(body: RefObject<HTMLElement | null>, visit: RefObject<VisitReference | null>,
  documentId: string) {
  const [note, setNote] = useState<Preview>();
  const [history, setHistory] = useState<Origin[]>([]);
  const timer = useRef<number | undefined>(undefined);
  const close = useCallback(() => setNote(undefined), []);
  const cancelLeave = () => window.clearTimeout(timer.current);
  useLayoutEffect(() => {
    setNote(undefined);
    setHistory(current => current.length ? [] : current);
    return cancelLeave;
  }, [documentId]);

  function hint(event: SyntheticEvent) {
    const ref = resolve(body.current, event.target);
    if (!ref?.isNote) return;
    cancelLeave();
    setNote(current => current?.source === ref.source ? current : { ...ref, pinned: false });
  }
  function leave() {
    cancelLeave();
    timer.current = window.setTimeout(() => setNote(current => current?.pinned ? current : undefined), 120);
  }
  function back() {
    const previous = history.at(-1);
    if (!previous || !body.current?.contains(previous.source)) return;
    setNote(undefined);
    setHistory(history.slice(0, -1));
    previous.restore();
    previous.source.focus({ preventScroll: true });
  }
  function activate(element: EventTarget | null): boolean {
    const ref = resolve(body.current, element);
    if (!ref || !visit.current) return false;
    const { source, target } = ref;
    cancelLeave();
    if (ref.isNote) {
      setNote(note?.source === source && note.pinned ? undefined : { ...ref, pinned: true });
    } else if (source.dataset.readerBackref === "true" && target.contains(history.at(-1)?.source ?? null)) {
      back();
    } else {
      setNote(undefined);
      for (let parent = target.parentElement; parent && parent !== body.current; parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement) parent.open = true;
      }
      const restore = visit.current(target);
      setHistory([...history.slice(-15), { source, restore }]);
      if (!target.hasAttribute("tabindex")) {
        target.tabIndex = -1;
        target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
      }
      target.focus({ preventScroll: true });
    }
    return true;
  }
  return {
    activate, active: !!note?.pinned || history.length > 0,
    events: { onMouseOver: hint, onFocus: hint, onMouseOut: note && !note.pinned ? leave : undefined },
    controls: <>
      {note && <ReferenceNote note={note} close={close} cancelLeave={cancelLeave} leave={leave} />}
      {history.length > 0 && <button type="button" className="action-button reader-reference-back" onClick={back}>
        返回阅读位置
      </button>}
    </>
  };
}
