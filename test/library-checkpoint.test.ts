import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Sqlite from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReadingDatabase } from "../src/main/database";
import { libraryFiles, openStartupPreview } from "../src/main/data-location-migration";
import { checkLibrarySnapshot, checkPreviewSnapshot, consumeCleanCheck, recordCleanShutdown, snapshotLibrary } from "../src/main/library-checkpoint";
import { FULL_CHECK_INTERVAL_MS } from "../src/main/library-maintenance";

let directory: string;
let file: string;
const options = () => ({ canonicalDirectory: directory, legacyDirectories: [join(directory, "old")] });
const snapshot = () => snapshotLibrary(libraryFiles(options()));

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "clean-start-"));
  file = join(directory, "reading-hub.sqlite");
  new ReadingDatabase(file).close();
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

it("runs bounded structural checks without either full PRAGMA, including for an unchanged empty historical database", async () => {
  mkdirSync(join(directory, "old"));
  new ReadingDatabase(libraryFiles(options())[1]).close();
  const pragma = vi.spyOn(Sqlite.prototype, "pragma");
  const prepare = vi.spyOn(Sqlite.prototype, "prepare");
  const launch = async () => {
    const preview = await openStartupPreview(options());
    expect(preview).toBeDefined();
    try { preview!.verify(); return preview!.snapshot; }
    finally { preview!.close(); }
  };
  const first = await launch();
  expect(pragma).toHaveBeenCalledWith("integrity_check");
  expect(prepare).toHaveBeenCalledWith("PRAGMA foreign_key_check");
  const checked = Date.now() - 1234;
  await recordCleanShutdown(first, checked);
  expect(readFileSync(file + ".clean", "utf8")).not.toContain(directory);
  pragma.mockClear();
  prepare.mockClear();
  expect((await launch()).lastFullCheckAt).toBe(checked);
  expect(existsSync(file + ".clean")).toBe(false);
  expect(pragma).toHaveBeenCalledWith("journal_mode", { simple: true });
  expect(pragma.mock.calls.flat().join(" ")).not.toMatch(/integrity_check|quick_check/i);
  expect(prepare.mock.calls.flat().join(" ")).not.toMatch(/foreign_key_check|count\(/i);
  // Crash before a single application write. Even identical file timestamps
  // cannot authorize another fast start without a second orderly shutdown.
  expect((await launch()).lastFullCheckAt).toBeUndefined();
  expect(pragma).toHaveBeenCalledWith("integrity_check");
  expect(prepare).toHaveBeenCalledWith("PRAGMA foreign_key_check");
});

it.each(["expired", "rollback", "truncated", "edited", "copy", "journal", "WAL", "legacy", "roots"])(
  "rejects a %s clean record and consumes it once", async fault => {
    const original = snapshot();
    const checked = Date.now() - 1234;
    await recordCleanShutdown(original, checked);
    const path = file + ".clean";
    let now = Date.now();
    if (fault === "expired") now = checked + FULL_CHECK_INTERVAL_MS;
    if (fault === "rollback") now = checked - 1;
    if (fault === "truncated") writeFileSync(path, "{");
    if (fault === "edited") writeFileSync(path, readFileSync(path, "utf8").replace(String(checked), String(checked - 1)));
    if (fault === "copy") {
      renameSync(file, file + ".kept");
      writeFileSync(file, readFileSync(file + ".kept"));
    }
    if (fault === "journal" || fault === "WAL") writeFileSync(file + "-" + fault.toLowerCase(), "pending");
    if (fault === "legacy") {
      mkdirSync(join(directory, "old"));
      new ReadingDatabase(libraryFiles(options())[1]).close();
    }
    expect(consumeCleanCheck(fault === "roots" ? snapshotLibrary([file]) : snapshot(), now)).toBeUndefined();
    expect(existsSync(path)).toBe(false);
  }
);

it.each(["fast", "full"])("requires a strict replacement scan for status drift in a %s preview", async mode => {
  chmodSync(file, 0o600);
  const checked = Date.now();
  const strict = snapshot();
  if (mode === "fast") await recordCleanShutdown(strict, checked);
  const preview = (await openStartupPreview(options()))!;
  preview.close();
  const initial = preview.snapshot;
  expect(initial.lastFullCheckAt).toBe(mode === "fast" ? checked : undefined);
  chmodSync(file, 0o640);
  expect(() => checkPreviewSnapshot(strict)).toThrow();
  const candidate = checkPreviewSnapshot(initial)!;
  expect(candidate.lastFullCheckAt).toBeUndefined();
  expect(candidate.allowStatusRecheck).toBeUndefined();
  expect(() => checkLibrarySnapshot(initial)).toThrow();
  expect(() => checkLibrarySnapshot(candidate)).not.toThrow();
  chmodSync(file, 0o600);
  expect(() => checkPreviewSnapshot(candidate)).toThrow();
  await expect(recordCleanShutdown(initial, checked)).rejects.toThrow();
  expect(existsSync(file + ".clean")).toBe(false);
});

it.each(["legacy", "journal"])("keeps checking %s after a main file status change", async fault => {
  chmodSync(file, 0o600);
  const preview = (await openStartupPreview(options()))!;
  preview.close();
  chmodSync(file, 0o640);
  if (fault === "legacy") {
    mkdirSync(join(directory, "old"));
    new ReadingDatabase(libraryFiles(options())[1]).close();
  } else writeFileSync(file + "-journal", "pending");
  expect(() => checkPreviewSnapshot(preview.snapshot)).toThrow();
});

it("never publishes after a late file change, and never overwrites a blocked marker path", async () => {
  const before = snapshot();
  const writer = new Sqlite(file);
  writer.exec("UPDATE library_state SET last_visit_at=31");
  writer.close();
  await expect(recordCleanShutdown(before, Date.now())).rejects.toThrow();
  expect(existsSync(file + ".clean")).toBe(false);
  mkdirSync(file + ".clean");
  await expect(recordCleanShutdown(snapshot(), Date.now())).rejects.toThrow();
  await expect(openStartupPreview(options())).rejects.toThrow();
  expect(existsSync(file)).toBe(true);
});

it("preserves the last shutdown evidence when the main file goes missing", async () => {
  await recordCleanShutdown(snapshot(), Date.now());
  renameSync(file, file + ".kept");
  await expect(openStartupPreview(options())).rejects.toThrow("主文件缺失");
  expect(existsSync(file)).toBe(false);
  expect(existsSync(file + ".clean")).toBe(true);
});
