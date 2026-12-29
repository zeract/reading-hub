// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useWindowFullscreen } from "../src/renderer/use-window-fullscreen";

let root: Root;
let container: HTMLDivElement;
let snapshot: ReturnType<typeof vi.fn>;
let listeners: Array<(value: boolean) => void>;
let cleanups: Array<ReturnType<typeof vi.fn>>;
function Harness() { return <output>{String(useWindowFullscreen())}</output>; }
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  snapshot = vi.fn(async () => false); listeners = []; cleanups = [];
  Object.defineProperty(window, "reader", { configurable: true, value: {
    isWindowFullscreen: snapshot,
    onWindowFullscreenChange: (listener: (value: boolean) => void) => {
      listeners.push(listener);
      const cleanup = vi.fn(); cleanups.push(cleanup); return cleanup;
    }
  } });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it("accepts the initial snapshot and then follows both event transitions", async () => {
  snapshot.mockResolvedValue(true);
  await act(async () => root.render(<Harness />));
  expect(container.textContent).toBe("true");
  await act(async () => listeners[0](false)); expect(container.textContent).toBe("false");
  await act(async () => listeners[0](true)); expect(container.textContent).toBe("true");
});

// b80a772. Insert the stale snapshot at every position in each three-event trace.
it("keeps all live transitions ahead of an older startup read", async () => {
  for (let bits = 0; bits < 16; bits++) for (let insertion = 0; insertion <= 3; insertion++) {
    const read = Promise.withResolvers<boolean>();
    snapshot.mockReturnValueOnce(read.promise);
    await act(async () => root.render(<Harness key={bits * 4 + insertion} />));
    const events = [1, 2, 4].map(mask => Boolean(bits & mask));
    for (let i = 0; i <= events.length; i++) {
      if (i === insertion) {
        await act(async () => read.resolve(Boolean(bits & 8)));
        expect(container.textContent).toBe(String(events[i - 1] ?? Boolean(bits & 8)));
      }
      if (i < events.length) await act(async () => listeners.at(-1)!(events[i]));
    }
    expect(container.textContent).toBe(String(events.at(-1)));
  }
});

it.each(["rejection", "throw"])("continues receiving events after a snapshot %s", async (failure) => {
  if (failure === "throw") snapshot.mockImplementation(() => { throw new Error("Bridge unavailable"); });
  else snapshot.mockRejectedValue(new Error("Snapshot unavailable"));
  await act(async () => root.render(<Harness />));
  expect(container.textContent).toBe("false");
  await act(async () => listeners[0](true)); expect(container.textContent).toBe("true");
});

it("ignores snapshots and saved event callbacks from an unmounted owner", async () => {
  const old = Promise.withResolvers<boolean>(); snapshot.mockReturnValueOnce(old.promise);
  await act(async () => root.render(<Harness />));
  await act(async () => root.render(null));
  expect(cleanups[0]).toHaveBeenCalledOnce();
  await act(async () => root.render(<Harness />));
  await act(async () => { listeners[0](true); old.resolve(true); });
  expect(container.textContent).toBe("false");
  await act(async () => listeners[1](true)); expect(container.textContent).toBe("true");
});

it("isolates the discarded subscription and read during StrictMode replay", async () => {
  const old = Promise.withResolvers<boolean>(); const current = Promise.withResolvers<boolean>();
  snapshot.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  await act(async () => root.render(<StrictMode><Harness /></StrictMode>));
  expect(listeners).toHaveLength(2); expect(cleanups[0]).toHaveBeenCalledOnce();
  await act(async () => current.resolve(true)); expect(container.textContent).toBe("true");
  await act(async () => { old.resolve(false); listeners[0](false); });
  expect(container.textContent).toBe("true");
  await act(async () => listeners[1](false)); expect(container.textContent).toBe("false");
});
