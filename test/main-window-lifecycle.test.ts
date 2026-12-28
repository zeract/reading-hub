import { describe, expect, it, vi } from "vitest";
import { initialMainWindowSize, MainWindowLifecycle, type MainWindowHandle } from "../src/main/main-window-lifecycle";

describe("initial main window size", () => {
  it.each([
    [1920, 960, 1300, 800, 860, 600],
    [1180, 900, 1180, 800, 860, 600],
    [1440, 720, 1300, 720, 860, 600],
    [800, 560, 800, 560, 800, 560]
  ])("fits the %i × %i work area", (availableWidth, availableHeight, width, height, minWidth, minHeight) => {
    expect(initialMainWindowSize({ width: availableWidth, height: availableHeight }))
      .toEqual({ width, height, minWidth, minHeight });
  });
});

class WindowStub implements MainWindowHandle {
  destroyed = false;
  minimized = false;
  visible = false;
  readonly restore = vi.fn(() => { this.minimized = false; });
  readonly show = vi.fn(() => { this.visible = true; });
  readonly showInactive = vi.fn(() => { this.visible = true; });
  readonly focus = vi.fn();

  isDestroyed() { return this.destroyed; }
  isMinimized() { return this.minimized; }
  isVisible() { return this.visible; }
}

describe("main window lifecycle", () => {
  it.each([false, true])("does not revive windows during shutdown (already created: %s)", (created) => {
    const window = new WindowStub();
    const create = vi.fn(() => window);
    const lifecycle = new MainWindowLifecycle(create);
    if (created) lifecycle.presentOnStartup();
    window.destroyed = true;
    lifecycle.beginShutdown();
    expect(lifecycle.presentForApplicationActivation()).toBeUndefined();
    expect(lifecycle.presentForUser()).toBeUndefined();
    expect(lifecycle.presentOnStartup()).toBeUndefined();
    expect(create).toHaveBeenCalledTimes(created ? 1 : 0);
    expect(window.focus).not.toHaveBeenCalled();
  });
  it("shows delayed startup without taking foreground focus", () => {
    const window = new WindowStub();
    const lifecycle = new MainWindowLifecycle(() => window);

    lifecycle.presentOnStartup();

    expect(window.showInactive).toHaveBeenCalledTimes(1);
    expect(window.show).not.toHaveBeenCalled();
    expect(window.focus).not.toHaveBeenCalled();
  });

  it("restores, shows and focuses a window for an explicit user action", () => {
    const window = new WindowStub();
    window.minimized = true;
    const lifecycle = new MainWindowLifecycle(() => window);

    lifecycle.presentForUser();

    expect(window.restore).toHaveBeenCalledTimes(1);
    expect(window.show).toHaveBeenCalledTimes(1);
    expect(window.focus).toHaveBeenCalledTimes(1);
  });

  it("does not re-focus a startup window when macOS reports it off the current Space", () => {
    const window = new WindowStub();
    window.visible = true;
    const lifecycle = new MainWindowLifecycle(() => window);
    lifecycle.presentOnStartup();
    window.showInactive.mockClear();
    // BrowserWindow.isVisible() describes the foreground Space. It can be
    // false while the user has merely switched to another Desktop.
    window.visible = false;

    lifecycle.presentForApplicationActivation();

    expect(window.showInactive).not.toHaveBeenCalled();
    expect(window.show).not.toHaveBeenCalled();
    expect(window.focus).not.toHaveBeenCalled();
  });

  it("restores a window only after the user explicitly hid it", () => {
    const window = new WindowStub();
    const lifecycle = new MainWindowLifecycle(() => window);
    lifecycle.presentOnStartup();
    window.visible = false;
    window.showInactive.mockClear();
    lifecycle.markHiddenByUser(window);

    lifecycle.presentForApplicationActivation();

    expect(window.show).toHaveBeenCalledTimes(1);
    expect(window.focus).toHaveBeenCalledTimes(1);
  });

  it("does not downgrade a racing explicit foreground request during startup", () => {
    const window = new WindowStub();
    const lifecycle = new MainWindowLifecycle(() => window);

    lifecycle.presentForUser();
    lifecycle.presentOnStartup();

    expect(window.focus).toHaveBeenCalledTimes(1);
    expect(window.showInactive).not.toHaveBeenCalled();
  });
});
