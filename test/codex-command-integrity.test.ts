import { beforeEach, expect, it, vi } from "vitest";

const files = vi.hoisted(() => ({
  realpath: vi.fn(), access: vi.fn(), stat: vi.fn()
}));
const process = vi.hoisted(() => ({ execFile: vi.fn() }));
// This suite exercises the macOS verifier with a simulated filesystem and codesign on every host.
vi.mock("node:process", () => ({ platform: "darwin", arch: "arm64" }));
vi.mock("node:fs/promises", () => files);
vi.mock("node:child_process", () => process);
import { trustedCodexExecutable } from "../src/main/codex-command-integrity";

beforeEach(() => {
  vi.clearAllMocks();
  files.access.mockResolvedValue(undefined);
  files.stat.mockResolvedValue({ size: 100, mtimeMs: 100 });
});

// b4b92b1 — every nonempty subset of the native payload metadata invalidates the cached result.
it.each([{ size: 101 }, { mtimeMs: 101 }, { size: 101, mtimeMs: 101 }])("rechecks a rejected npm Codex payload after %j changes", async change => {
  files.realpath.mockResolvedValue("/tmp/invalid-" + Object.keys(change).join("-") + "/@openai/codex/bin/codex.js");
  process.execFile.mockImplementation((_file, _args, _options, callback) => callback(new Error("invalid signature")));
  await expect(trustedCodexExecutable("/usr/local/bin/codex")).resolves.toBeUndefined();
  expect(process.execFile).toHaveBeenCalledWith("/usr/bin/codesign", ["--verify", "--strict",
    expect.stringMatching(/@openai\/codex-(?:darwin-arm64|darwin-x64)\/vendor\/.*\/codex\/codex$/)],
  expect.objectContaining({ timeout: 5_000 }), expect.any(Function));
  await expect(trustedCodexExecutable("/usr/local/bin/codex")).resolves.toBeUndefined();
  expect(process.execFile).toHaveBeenCalledTimes(1);
  files.stat.mockResolvedValue({ size: 100, mtimeMs: 100, ...change });
  process.execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(null));
  await expect(trustedCodexExecutable("/usr/local/bin/codex")).resolves.toMatch(/\/codex\/codex$/);
  expect(process.execFile).toHaveBeenCalledTimes(2);
});

it("accepts a repaired installation and rejects unknown JavaScript launchers", async () => {
  files.realpath.mockResolvedValueOnce("/tmp/valid-b/@openai/codex/bin/codex.js");
  process.execFile.mockImplementation((_file, _args, _options, callback) => callback(null));
  await expect(trustedCodexExecutable("/tmp/valid-b/codex")).resolves.toMatch(/\/codex\/codex$/);
  files.realpath.mockResolvedValueOnce("/tmp/untrusted/codex.js");
  await expect(trustedCodexExecutable("/tmp/untrusted/codex")).resolves.toBeUndefined();
  expect(process.execFile).toHaveBeenCalledTimes(1);
});

// 5ab15dd, b4b92b1 — the desktop launcher resolves only to its verified native executable.
it.each([false, true])("resolves the desktop Codex launcher when signature verification succeeds (%s)", async valid => {
  const base = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/";
  const executable = base + "CodexCLI.app/Contents/MacOS/codex";
  files.realpath.mockResolvedValue(base + "bin/codex");
  files.stat.mockResolvedValue({ size: 100, mtimeMs: valid ? 101 : 100 });
  process.execFile.mockImplementation((_file, _args, _options, callback) => callback(valid ? null : new Error("invalid signature")));
  await expect(trustedCodexExecutable(base + "bin/codex")).resolves.toBe(valid ? executable : undefined);
  expect(process.execFile).toHaveBeenCalledWith("/usr/bin/codesign", ["--verify", "--strict", executable], expect.any(Object), expect.any(Function));
});
