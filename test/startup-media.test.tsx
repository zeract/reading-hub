// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MetadataImage, StartupMedia } from "../src/renderer/startup-media";

it.each(["verified", "failed"])("defers remote metadata until startup has %s without replacing visible content", async result => {
  let finish!: () => void;
  const ready = new Promise<void>((resolve, reject) => {
    finish = result === "verified" ? resolve : () => reject(new Error("verification failed"));
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("reader", { whenLibraryReady: () => ready });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<StrictMode><StartupMedia>
      <p>Local article</p>
      <MetadataImage loading="lazy" src="https://example.org/thumb" />
      <MetadataImage className="reader-cover" src="https://example.org/cover" />
      <MetadataImage src="blob:local" />
    </StartupMedia></StrictMode>));
    const article = container.querySelector("p");
    const [thumb, cover, local] = container.querySelectorAll("img");
    expect(thumb.hasAttribute("src")).toBe(false);
    expect(cover.hasAttribute("src")).toBe(false);
    expect(local.getAttribute("src")).toBe("blob:local");
    await act(async () => finish());
    expect(container.querySelector("p")).toBe(article);
    expect(thumb.getAttribute("src")).toBe(result === "verified" ? "https://example.org/thumb" : null);
    expect(cover.getAttribute("src")).toBe(result === "verified" ? "https://example.org/cover" : null);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
