// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CalibrationDialog, SourceSettingsDialog } from "../src/renderer/source-dialogs";
import type { CalibrationResult, Source, SourceCollectionSettings } from "../src/shared/types";
import { stubDialogPlatform } from "./dialog-platform";

stubDialogPlatform();
const source = { id: "fixture", title: "Fixture", url: "https://example.com", kind: "generic", pollingEnabled: true, status: "active" } as Source;
const detected: CalibrationResult = { title: source.title, url: source.url, candidates: [{ label: "Fixture cards", confidence: 0.9, rule: { version: 1, itemRootSelector: "article" }, preview: [] }] };
let root: Root;
let container: HTMLDivElement;
let api: {
  calibrateSource: ReturnType<typeof vi.fn>;
  updateRule: ReturnType<typeof vi.fn>;
  refreshSource: ReturnType<typeof vi.fn>;
  getSourceCollectionSettings: ReturnType<typeof vi.fn>;
  updateSourceSettings: ReturnType<typeof vi.fn>;
  updateSourceCollectionScope: ReturnType<typeof vi.fn>;
};
let saved: ReturnType<typeof vi.fn>;
let refresh: ReturnType<typeof vi.fn>;
function button(text: string) { return [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === text)!; }
function submit() { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); }
async function mount(mode: "settings" | "calibration", key = "first") {
  await act(async () => root.render(mode === "settings"
    ? <SourceSettingsDialog key={key} source={source} onClose={() => root.render(null)} onSaved={saved} onRefresh={refresh} onCalibrate={vi.fn()} onDelete={vi.fn()} onReconnectZhihu={vi.fn()} />
    : <CalibrationDialog key={key} source={source} onClose={() => root.render(null)} onSaved={saved} />));
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api = {
    calibrateSource: vi.fn().mockResolvedValue(detected), updateRule: vi.fn().mockResolvedValue(undefined), refreshSource: vi.fn().mockResolvedValue(undefined),
    getSourceCollectionSettings: vi.fn().mockResolvedValue({ scope: { facetSelections: [], history: { mode: "none" } }, facets: [] }),
    updateSourceSettings: vi.fn().mockResolvedValue(undefined),
    updateSourceCollectionScope: vi.fn().mockImplementation(async (_id, scope) => ({ scope, facets: [] }))
  };
  saved = vi.fn().mockResolvedValue(undefined); refresh = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window, "reader", { configurable: true, value: api });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

describe("source management request lifetime", () => {
  async function changeScope() {
    api.getSourceCollectionSettings.mockResolvedValue({
      scope: { facetSelections: [], history: { mode: "none" } },
      facets: [{ scheme: "fixture", key: "science", label: "Science", sourceId: source.id, entryCount: 1 }]
    });
    await mount("settings");
    await act(async () => container.querySelector<HTMLInputElement>('.facet-option input')!.click());
  }

  // 413cdd3
  it.each([1, 2, 5])("retries %i failed refreshes without repeating the persisted scope change", async failures => {
    await changeScope();
    for (let i = 0; i < failures; i++) {
      refresh.mockRejectedValueOnce(new Error("Refresh failed"));
      await act(async () => submit());
    }
    expect(saved).not.toHaveBeenCalled(); expect(container.querySelector('.error')?.textContent).toBe("Refresh failed");
    expect(container.querySelector('[role=status]')?.textContent).toContain("收集范围已保存，刷新尚未完成");
    expect(api.updateSourceCollectionScope).toHaveBeenCalledOnce();
    await act(async () => submit());
    expect(refresh).toHaveBeenCalledTimes(failures + 1); expect(saved).toHaveBeenCalledOnce();
    expect(api.updateSourceCollectionScope).toHaveBeenCalledOnce();
    expect(container.querySelector('[role=status]')).toBeNull();
  });

  it("satisfies the pending refresh through the explicit refresh action", async () => {
    refresh.mockRejectedValueOnce(new Error("Refresh failed")); await changeScope();
    await act(async () => submit());
    await act(async () => button("立即刷新").click());
    await act(async () => submit());
    expect(refresh).toHaveBeenCalledTimes(2); expect(saved).toHaveBeenCalledOnce();
    expect(api.updateSourceCollectionScope).toHaveBeenCalledOnce();
  });

  it("does not refresh a persisted scope again after the user disables polling", async () => {
    refresh.mockRejectedValueOnce(new Error("Refresh failed")); await changeScope();
    await act(async () => submit());
    await act(async () => container.querySelector<HTMLInputElement>('.source-settings-toggle input')!.click());
    await act(async () => submit());
    expect(refresh).toHaveBeenCalledOnce(); expect(saved).toHaveBeenCalledOnce();
  });

  // c64e9f8
  it.each([2, 3, 8])("excludes concurrent refreshes and coalesces %i settings saves", async count => {
    const pending = Promise.withResolvers<void>(); api.updateSourceSettings.mockReturnValue(pending.promise);
    await mount("settings");
    await act(async () => { for (let i = 0; i < count; i++) submit(); button("立即刷新").click(); });
    expect(api.updateSourceSettings).toHaveBeenCalledOnce(); expect(refresh).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLInputElement>('.source-settings-body > label input')!.disabled).toBe(true);
    expect(container.querySelector('.dialog-actions .primary')?.textContent).toBe("正在处理…");
    await act(async () => pending.resolve()); expect(saved).toHaveBeenCalledOnce();
  });

  it("excludes settings save while a refresh has started", async () => {
    const pending = Promise.withResolvers<void>(); refresh.mockReturnValue(pending.promise);
    await mount("settings");
    await act(async () => { button("立即刷新").click(); submit(); });
    expect(api.updateSourceSettings).not.toHaveBeenCalled();
    expect(container.querySelector('.dialog-actions .primary')?.textContent).toBe("正在处理…");
    await act(async () => pending.resolve());
  });

  it("keeps settings draft after failure and unlocks retry", async () => {
    api.updateSourceSettings.mockRejectedValueOnce(new Error("Save failed"));
    await mount("settings"); await act(async () => submit());
    expect(container.querySelector(".error")?.textContent).toBe("Save failed");
    expect(container.querySelector("input")?.value).toBe(source.title);
    await act(async () => submit()); expect(saved).toHaveBeenCalledOnce();
  });

  it("saves an accepted rule once and excludes concurrent redetection", async () => {
    const pending = Promise.withResolvers<void>(); api.updateRule.mockReturnValue(pending.promise);
    await mount("calibration");
    await act(async () => { button("这组内容是正确的").click(); button("这组内容是正确的").click(); button("重新自动检测").click(); });
    expect(api.updateRule).toHaveBeenCalledOnce(); expect(api.calibrateSource).toHaveBeenCalledOnce();
    await act(async () => pending.resolve());
    expect(api.refreshSource).toHaveBeenCalledExactlyOnceWith(source.id); expect(saved).toHaveBeenCalledOnce();
  });

  it("does not leave obsolete candidates selectable after redetection fails", async () => {
    await mount("calibration"); api.calibrateSource.mockRejectedValueOnce(new Error("Detection failed"));
    await act(async () => button("重新自动检测").click());
    expect(container.querySelector(".calibration-candidate")).toBeNull();
    expect(container.querySelector(".error")?.textContent).toBe("Detection failed");
    await act(async () => button("重新自动检测").click());
    expect(container.querySelector(".calibration-candidate")).not.toBeNull();
  });

  it("keeps the candidate available to retry a failed rule save", async () => {
    api.updateRule.mockRejectedValueOnce(new Error("Rule failed")); await mount("calibration");
    await act(async () => button("这组内容是正确的").click());
    expect(api.refreshSource).not.toHaveBeenCalled(); expect(saved).not.toHaveBeenCalled();
    expect(button("这组内容是正确的").disabled).toBe(false);
    await act(async () => button("这组内容是正确的").click()); expect(saved).toHaveBeenCalledOnce();
  });

  // 57e5a13
  it.each([1, 2, 5])("retries %i failed calibration refreshes without resetting content again", async failures => {
    await mount("calibration");
    for (let i = 0; i < failures; i++) {
      api.refreshSource.mockRejectedValueOnce(new Error("Refresh failed"));
      await act(async () => button(i ? "重试刷新" : "这组内容是正确的").click());
    }
    expect(container.querySelector('[role="status"]')?.textContent).toContain("规则已保存，来源刷新尚未完成");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Refresh failed");
    expect(button("这组内容是正确的").disabled).toBe(true);
    expect(button("重新自动检测").disabled).toBe(true);
    await act(async () => button("重试刷新").click());
    expect(api.updateRule).toHaveBeenCalledOnce(); expect(api.refreshSource).toHaveBeenCalledTimes(failures + 1);
    expect(saved).toHaveBeenCalledOnce(); expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it("retries only the library reload after calibration and refresh have completed", async () => {
    saved.mockRejectedValueOnce(new Error("Library read failed")); await mount("calibration");
    await act(async () => button("这组内容是正确的").click());
    expect(container.querySelector('[role="status"]')?.textContent).toContain("规则已保存且来源已刷新，列表更新尚未完成");
    await act(async () => button("重试更新列表").click());
    expect(api.updateRule).toHaveBeenCalledOnce(); expect(api.refreshSource).toHaveBeenCalledOnce();
    expect(saved).toHaveBeenCalledTimes(2);
  });

  it("keeps recovery pending across repeated failures and excludes duplicate retries", async () => {
    api.refreshSource.mockRejectedValueOnce(new Error("First failure")).mockRejectedValueOnce(new Error("Second failure"));
    await mount("calibration"); await act(async () => button("这组内容是正确的").click());
    await act(async () => button("重试刷新").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Second failure");
    const pending = Promise.withResolvers<void>(); api.refreshSource.mockReturnValueOnce(pending.promise);
    await act(async () => { button("重试刷新").click(); button("重试刷新").click(); });
    expect(api.refreshSource).toHaveBeenCalledTimes(3); expect(api.updateRule).toHaveBeenCalledOnce();
    expect(button("重试刷新").disabled).toBe(true);
    await act(async () => pending.resolve()); expect(saved).toHaveBeenCalledOnce();
  });

  it("does not leak a closed calibration recovery into a replacement session", async () => {
    api.refreshSource.mockRejectedValueOnce(new Error("Refresh failed")); await mount("calibration");
    await act(async () => button("这组内容是正确的").click());
    const pending = Promise.withResolvers<void>(); api.refreshSource.mockReturnValueOnce(pending.promise);
    await act(async () => button("重试刷新").click());
    await mount("calibration", "replacement");
    await act(async () => pending.resolve());
    expect(saved).toHaveBeenCalledOnce(); expect(button("这组内容是正确的").disabled).toBe(false);
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it("does not publish a closed detection into a new calibration session", async () => {
    const pending = Promise.withResolvers<CalibrationResult>(); api.calibrateSource.mockReturnValueOnce(pending.promise);
    await mount("calibration"); await mount("calibration", "replacement");
    await act(async () => pending.resolve({ ...detected, candidates: [], message: "Obsolete detection" }));
    expect(container.querySelector(".calibration-candidate")).not.toBeNull();
    expect(container.textContent).not.toContain("Obsolete detection");
  });

  it.each(["settings", "calibration"] as const)("finishes an authorized %s write after closing", async (mode) => {
    const pending = Promise.withResolvers<void>();
    (mode === "settings" ? api.updateSourceSettings : api.updateRule).mockReturnValue(pending.promise);
    await mount(mode);
    await act(async () => mode === "settings" ? submit() : button("这组内容是正确的").click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click());
    await act(async () => pending.resolve());
    expect(saved).toHaveBeenCalledOnce(); expect(container.querySelector("dialog")).toBeNull();
  });
});

describe("collection settings discovery", () => {
  const collection: SourceCollectionSettings = { scope: { facetSelections: [{ scheme: "fixture", key: "saved", label: "Saved category" }], history: { mode: "none" } }, facets: [] };
  it("keeps operation errors independent of a late initial discovery failure", async () => {
    const read = Promise.withResolvers<SourceCollectionSettings>(); api.getSourceCollectionSettings.mockReturnValueOnce(read.promise);
    refresh.mockRejectedValueOnce(new Error("Synthetic refresh failure"));
    await mount("settings");
    expect(container.querySelector('.source-collection-load [role="status"]')?.textContent).toContain("正在读取");
    await act(async () => button("立即刷新").click());
    await act(async () => read.reject(new Error("Synthetic collection failure")));
    expect(container.querySelector('.source-settings-form > [role="alert"]')?.textContent).toBe("Synthetic refresh failure");
    expect(container.querySelector('.source-collection-load [role="alert"]')?.textContent).toContain("Synthetic collection failure");
    refresh.mockResolvedValueOnce(undefined);
    await act(async () => button("立即刷新").click());
    expect(container.querySelector('.source-collection-load [role="alert"]')?.textContent).toContain("Synthetic collection failure");
  });
  // d5f4cff
  it.each([2, 3, 6])("coalesces %i discovery retries without overwriting metadata drafts or writing scope", async count => {
    api.getSourceCollectionSettings.mockRejectedValueOnce(new Error("Synthetic collection failure"));
    await mount("settings");
    await act(async () => {
      const input = container.querySelector<HTMLInputElement>('.source-settings-body > label input')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Edited title");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const read = Promise.withResolvers<SourceCollectionSettings>(); api.getSourceCollectionSettings.mockReturnValueOnce(read.promise);
    await act(async () => { const retry = button("重新读取范围"); for (let i = 0; i < count; i++) retry.click(); });
    expect(api.getSourceCollectionSettings).toHaveBeenCalledTimes(2);
    await act(async () => read.resolve(collection));
    expect(container.querySelector('.source-collection-load')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('.source-settings-body > label input')!.value).toBe("Edited title");
    expect(container.querySelector<HTMLInputElement>('.facet-option input')!.checked).toBe(true);
    expect(api.updateSourceSettings).not.toHaveBeenCalled(); expect(api.updateSourceCollectionScope).not.toHaveBeenCalled();
  });
  it("allows metadata to be saved after discovery fails without clearing the unread scope", async () => {
    api.getSourceCollectionSettings.mockRejectedValueOnce(new Error("Synthetic collection failure"));
    await mount("settings"); await act(async () => submit());
    expect(api.updateSourceSettings).toHaveBeenCalledTimes(1);
    expect(api.updateSourceCollectionScope).not.toHaveBeenCalled(); expect(saved).toHaveBeenCalledTimes(1);
  });
  it("handles synchronous discovery exceptions and offers recovery", async () => {
    api.getSourceCollectionSettings.mockImplementationOnce(() => { throw new Error("Synthetic IPC failure"); });
    await mount("settings");
    expect(container.querySelector('.source-collection-load [role="alert"]')?.textContent).toContain("Synthetic IPC failure");
    await act(async () => button("重新读取范围").click());
    expect(container.querySelector('.source-collection-load')).toBeNull();
  });
  it("ignores a pending retry after the settings session is replaced", async () => {
    api.getSourceCollectionSettings.mockRejectedValueOnce(new Error("Synthetic collection failure"));
    await mount("settings");
    const read = Promise.withResolvers<SourceCollectionSettings>(); api.getSourceCollectionSettings.mockReturnValueOnce(read.promise);
    await act(async () => button("重新读取范围").click());
    await mount("settings", "replacement");
    await act(async () => read.resolve(collection));
    expect(container.textContent).not.toContain("Saved category");
    expect(container.querySelector('.source-collection-load')).toBeNull();
  });
  it("ignores the first discovery after StrictMode restarts the effect", async () => {
    const old = Promise.withResolvers<SourceCollectionSettings>();
    api.getSourceCollectionSettings.mockReturnValueOnce(old.promise).mockResolvedValueOnce(collection);
    await act(async () => root.render(<StrictMode><SourceSettingsDialog source={source} onClose={() => undefined} onSaved={saved} onRefresh={refresh} onCalibrate={() => undefined} onDelete={async () => undefined} onReconnectZhihu={async () => undefined} /></StrictMode>));
    await act(async () => old.reject(new Error("Obsolete discovery failure")));
    expect(container.querySelector('.source-collection-load')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('.facet-option input')!.checked).toBe(true);
    expect(container.textContent).not.toContain("Obsolete discovery failure");
  });
});
