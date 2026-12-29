import { EventEmitter, getEventListeners } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { combineAbortSignals } from "../src/main/cancellation";
import { checkLibrarySnapshot, checkPreviewSnapshot, snapshotLibrary, type LibrarySnapshot } from "../src/main/library-checkpoint";
import { MainWindowLifecycle } from "../src/main/main-window-lifecycle";
import { observeRenderedPage } from "../src/main/rendered-document";
import { createShutdownHandler } from "../src/main/shutdown";
import { WindowRequestCancelledError, WindowRequestScope } from "../src/main/window-request-scope";

// 6d6977b, 468a3ef
it("permits one strict replacement only for isolated main-file status drift, with or without a cached check", () => {
  const dir = mkdtempSync(join(tmpdir(), "stamp-property-"));
  try {
    const paths = ["current", "legacy"].map(name => join(dir, name));
    for (const path of paths) writeFileSync(path, "fixture");
    const actual = snapshotLibrary(paths);
    const drift = (stamp: string, field: number) =>
      stamp.split("/").map((s, i) => i === field ? String(BigInt(s) + 1n) : s).join("/");
    for (const lastFullCheckAt of [undefined, 1]) for (let field = 0; field < 5; field++) {
      for (let other = 0; other < actual.files.length; other++) {
        const stale: LibrarySnapshot = { ...actual, allowStatusRecheck: true, lastFullCheckAt,
          files: actual.files.map((f, i) => ({ ...f, stamp: !i ? drift(f.stamp, field) : i === other ? "changed" : f.stamp })) };
        expect(() => checkLibrarySnapshot(stale)).toThrow();
        if (field !== 4 || other !== 0) expect(() => checkPreviewSnapshot(stale)).toThrow();
        else {
          const replacement = checkPreviewSnapshot(stale)!;
          expect(replacement).toStrictEqual(actual);
          expect(() => checkPreviewSnapshot({ ...replacement, files: stale.files })).toThrow();
        }
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// 9677bc3, 21a8390, 6834ec6 (startup and foreground races)
it("checks every reachable presentation transition, including activation after hiding and shutdown", () => {
  // A live, unminimized window survives the trace. Each row gives a shortest
  // witness and all outgoing edges. An edge lists the next state and native calls.
  const actions = ["start", "activate", "user", "hide", "quit"] as const;
  const model = {
    absent:     ["",           "passive create inactive", "active create show focus", "active create show focus", "absent", "closed"],
    passive:    ["start",      "passive inactive", "passive", "active show focus", "hidden", "closed"],
    hidden:     ["start hide", "passive inactive", "active show focus", "active show focus", "hidden", "closed"],
    active:     ["user",       "active", "active", "active show focus", "hiddenUser", "closed"],
    hiddenUser: ["user hide",  "hiddenUser", "active show focus", "active show focus", "hiddenUser", "closed"],
    closed:     ["quit",       "closed", "closed", "closed", "closed", "closed"]
  };
  for (const [state, [prefix, ...edges]] of Object.entries(model)) {
    for (const [i, action] of actions.entries()) {
      const calls: string[] = [];
      const window = { isDestroyed: () => false, isMinimized: () => false, restore() { calls.push("restore"); },
        show() { calls.push("show"); }, focus() { calls.push("focus"); }, showInactive() { calls.push("inactive"); } };
      const lifecycle = new MainWindowLifecycle(() => { calls.push("create"); return window; });
      const run = {
        start: () => lifecycle.presentOnStartup(), activate: () => lifecycle.presentForApplicationActivation(),
        user: () => lifecycle.presentForUser(), hide: () => lifecycle.markHiddenByUser(window), quit: () => lifecycle.beginShutdown()
      };
      for (const step of prefix.split(" ").filter(Boolean)) run[step as keyof typeof run]();
      calls.length = 0;
      run[action]();
      const [next, ...output] = edges[i].split(" ");
      const label = state + " → " + action;
      expect(calls, label).toEqual(output);
      // Check the successor as well as the immediate effect. This abstraction
      // forgets irrelevant history after closing, the absorbing state.
      const snapshot = { ...lifecycle } as Record<string, unknown>;
      const observed = snapshot.closing ? "closed" : !snapshot.window ? "absent"
        : snapshot.hiddenByUser ? snapshot.userRequestedForeground ? "hiddenUser" : "hidden"
        : snapshot.userRequestedForeground ? "active" : "passive";
      expect(observed, label).toBe(next);
    }
  }
});

// f9b6ff7
it("coalesces repeated quit requests before and during the drain, and releases the veto only on success", async () => {
  for (const fail of [false, true]) for (let n = 1; n <= 8; n++) {
    const log: string[] = [];
    let resume!: () => void;
    const hold = new Promise<void>(done => { resume = done; });
    let finish!: () => void;
    const drained = new Promise<void>(done => { finish = done; });
    const quit = createShutdownHandler(async () => {
      log.push("close"); await hold;
      if (fail) throw new Error("fixture");
    }, () => { log.push("quit"); finish(); }, () => { log.push("failed"); finish(); });
    let vetoes = 0;
    const request = () => quit({ preventDefault() { vetoes++; } });
    for (let i = 0; i < n; i++) request();
    await Promise.resolve();
    request();
    expect(log).toEqual(["close"]);
    resume(); await drained;
    if (!fail) request();
    expect(vetoes).toBe(n + 1);
    expect(log).toEqual(["close", fail ? "failed" : "quit"]);
  }
});

// eacfecd
it("forwards only the first cancellation and detaches every parent even with duplicate inputs", () => {
  for (let mask = 1; mask < 16; mask++) for (let winner = 0; winner < 4; winner++) {
    const parents = Array.from({ length: 4 }, () => new AbortController());
    const inputs = parents.filter((_, i) => mask & (1 << i)).map(p => p.signal);
    const scope = combineAbortSignals(...inputs, ...inputs);
    const reason = new Error(String(winner));
    parents[winner].abort(reason);
    scope.dispose(); scope.dispose();
    for (const parent of parents) {
      expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);
      parent.abort();
    }
    expect(scope.signal?.reason).toBe(mask & (1 << winner) ? reason : undefined);
  }
});

// ebfacfd, 48948a6, 4167904, 6521ddf (shared request ownership)
it("cancels the union of selected requests and destroyed owners, even if their operations settle late", async () => {
  for (let mask = 0; mask < 64; mask++) {
    const scope = new WindowRequestScope();
    const owners = [0, 1].map(() => Object.assign(new EventEmitter(), { isDestroyed: () => false }));
    const requests = owners.flatMap(owner => ["read", "image"].map(id => scope.run(owner, async () => {
      await Promise.resolve();
      if (id === "image") throw new Error("image failed");
      return id;
    }, id)));
    owners.forEach((owner, i) => {
      if (mask & (1 << i)) owner.emit("destroyed");
      if (mask & (4 << i)) scope.cancel(owner, "read");
      if (mask & (16 << i)) scope.cancel(owner, "image");
    });
    (await Promise.allSettled(requests)).forEach((result, i) => {
      const cancelled = mask & ((1 | (i % 2 ? 16 : 4)) << Math.floor(i / 2));
      if (cancelled) expect(result.status === "rejected" && result.reason).toBeInstanceOf(WindowRequestCancelledError);
      else if (i % 2) expect(result).toMatchObject({ status: "rejected", reason: { message: "image failed" } });
      else expect(result).toEqual({ status: "fulfilled", value: "read" });
    });
    for (const owner of owners) expect(owner.listenerCount("destroyed")).toBe(0);
  }
});

// cb5e923, 23b6f94, 08bffa4, 5a364d4
it("binds capture to one successful navigation and the UTF-8 budget, even across same-URL reloads", async () => {
  const url = "https://example.org/final";
  for (const status of [200, 204, 301, 403, 503]) for (const reload of [false, true]) {
    for (const html of ["x", "界", "🌳"]) for (const slack of [-1, 0, 1]) {
      const document = { html: "<p>" + html + "</p>", url };
      const contents = Object.assign(new EventEmitter(), {
        executeJavaScriptInIsolatedWorld: async () => document
      });
      const capture = observeRenderedPage(contents as never);
      contents.emit("did-navigate", {}, url, status);
      const result = capture.read({ requireArticlePage: true, maxBytes: Buffer.byteLength(document.html) + slack });
      if (reload) contents.emit("did-navigate", {}, url, 200);
      if (status === 200 && !reload && slack >= 0) await expect(result).resolves.toEqual(document);
      else await expect(result).rejects.toThrow();
      capture.dispose();
      expect(contents.listenerCount("did-navigate")).toBe(0);
    }
  }
});
