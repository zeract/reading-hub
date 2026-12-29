import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Script } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import * as supervisor from "../src/main/dev-supervisor";
import * as lifecycle from "../src/main/main-window-lifecycle";
import * as shutdown from "../src/main/shutdown";

// a954f75, 10961a4 (Chromium diagnostics and explicit quit on launcher signals)
it("limits quiet Chromium logging to development and coalesces termination signals before app readiness", () => {
  // Keep the application before whenReady, with its own process and no access to user storage.
  const script = new Script(ts.transpileModule(readFileSync("src/main/application.ts", "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
  }).outputText);
  for (const dev of [undefined, "http://localhost"]) for (const verbose of [undefined, "0", "1"]) {
    for (const signal of ["SIGINT", "SIGTERM"]) {
      const process = Object.assign(new EventEmitter(), {
        env: { VITE_DEV_SERVER_URL: dev, READING_HUB_VERBOSE_CHROMIUM_LOGS: verbose }
      });
      const app = Object.assign(new EventEmitter(), {
        quit: vi.fn(), setName: vi.fn(), setPath: vi.fn(), getPath: () => "/fixture",
        commandLine: { appendSwitch: vi.fn() }, requestSingleInstanceLock: () => true,
        whenReady: () => new Promise<void>(() => {})
      });
      const modules: Record<string, unknown> = {
        "node:path": path, electron: { app }, "./dev-supervisor": supervisor,
        "./main-window-lifecycle": lifecycle, "./shutdown": shutdown
      };
      script.runInNewContext({ process, exports: {}, require: (name: string) => modules[name] ?? {} });
      expect(app.commandLine.appendSwitch.mock.calls).toEqual(dev && verbose !== "1" ? [["log-level", "3"]] : []);
      expect(app.quit).not.toHaveBeenCalled();
      process.emit(signal);
      expect(app.quit).toHaveBeenCalledTimes(1);
      process.emit("SIGINT"); process.emit("SIGTERM");
      expect(app.quit).toHaveBeenCalledTimes(1);
    }
  }
});
