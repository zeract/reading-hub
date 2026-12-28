import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

function mainFile(name: string): string {
  return readFileSync(resolve(process.cwd(), "src/main", name), "utf8");
}

function scriptFile(...parts: string[]): string {
  return readFileSync(resolve(process.cwd(), "scripts", ...parts), "utf8");
}

describe("main-process boundaries", () => {
  it("keeps Electron lifecycle, service composition, and IPC routing separate", () => {
    const index = mainFile("application.ts");
    const services = mainFile("app-services.ts");
    const handlers = mainFile("ipc-handlers.ts");

    expect(index).toContain("createApplicationServices");
    expect(index).toContain("registerIpcHandlers");
    expect(index).not.toContain("ipcMain.handle");
    expect(index).not.toContain("new ReadingDatabase");
    expect(services).toContain("createConnectorRegistry");
    expect(handlers).toContain("IPC_CHANNELS");
    expect(handlers).toContain("parseSourceSettings");
    expect(handlers).toContain("parseAiStreamRequest");
  });

  it("resolves a historical local library before any window or application service can touch it", () => {
    const index = mainFile("application.ts");
    const bootstrap = index.match(/async function bootstrap\(\): Promise<void> \{([\s\S]*?)\n\}/)?.[1] ?? "";

    expect(index).toContain('prepareStartupLibrary');
    expect(index).toContain('const LEGACY_USER_DATA_DIRECTORIES = ["Reading Hub", "Electron"] as const;');
    expect(bootstrap.indexOf("resolveStartupDatabasePath()")).toBeGreaterThanOrEqual(0);
    expect(bootstrap.indexOf("resolveStartupDatabasePath()")).toBeLessThan(bootstrap.indexOf("showStartupWindow()"));
    expect(bootstrap.indexOf("resolveStartupDatabasePath()")).toBeLessThan(bootstrap.indexOf("createApplicationServices(preview.databasePath, preview)"));
  });

  it("keeps services alive through the renderer shutdown drain before closing SQLite", () => {
    const index = mainFile("application.ts");

    const admission = index.match(/app\.on\("before-quit", \(event\) => \{([\s\S]*?)\n\}\);/)?.[1];
    expect(admission).toContain("quitting = true;");
    expect(admission).toContain("mainWindowLifecycle.beginShutdown();");
    expect(admission).not.toContain("closeApplicationServices");
    expect(admission).toContain("handleQuit(event)");
    expect(index).toContain('createShutdownHandler(closeApplicationServices');
    expect(index).not.toContain('app.on("will-quit"');
    expect(index).toContain('await drainIpc?.();');
    expect(index).toContain('await activeServices?.close();');
    expect(index).not.toMatch(/app\.on\("before-quit", \(\) => \{[\s\S]*?services\?\.close\(\)/);
  });

  it("uses direct built-in connector adapters and a marker-gated maintenance path", () => {
    const registry = mainFile("connector-registry.ts");
    const services = mainFile("app-services.ts");
    const sync = mainFile("sync-manager.ts");

    expect(registry).not.toContain("LegacyConnectorAdapter");
    expect(registry).not.toContain("CallbackConnectorAdapter");
    expect(services).not.toContain("LegacyConnectorAdapter");
    expect(sync).toContain('db.write("prepareSourceMaintenance"');
    expect(mainFile("sync-commit.ts")).toContain("new ContentMaintenance(db).afterSuccessfulSync");
    expect(sync).not.toContain("repairScourRedirectEntries");
    expect(sync).not.toContain("deleteTaxonomyEntries");
  });

  it("keeps maintenance refresh on the same direct generic adapter as the app", () => {
    const refreshScript = scriptFile("source-refresh-app", "main.cjs");

    expect(refreshScript).toContain("registry.register(generic)");
    expect(refreshScript).not.toContain("LegacyConnectorAdapter");
    expect(refreshScript).not.toContain("CallbackConnectorAdapter");
    expect(refreshScript).not.toContain("SourceProbe");
  });
});
