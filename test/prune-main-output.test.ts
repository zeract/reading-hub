import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { getFileMatchers } from "app-builder-lib/out/fileMatcher";
import { pruneMainOutput } from "../scripts/prune-main-output.mjs";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "reading-hub-output-"));
  await mkdir(join(directory, "src/main"), { recursive: true });
  await mkdir(join(directory, "dist/main/main"), { recursive: true });
  await writeFile(join(directory, "src/main/kept.ts"), "export const kept = true;");
  await writeFile(join(directory, "tsconfig.main.json"), JSON.stringify({
    compilerOptions: { rootDir: "src", outDir: "dist/main", sourceMap: true, declaration: true, declarationMap: true },
    files: ["src/main/kept.ts"]
  }));
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

// 869a703 — check every compiler artifact kind, including old platform connectors, on two passes.
it("removes only orphaned compiler outputs, regardless of artifact kind", async () => {
  const output = join(directory, "dist/main/main");
  const artifacts = (stem: string) => [".js", ".js.map", ".d.ts", ".d.ts.map"].map(ext => stem + ext);
  const keep = [...artifacts("kept"), "notes.txt"];
  const retired = ["x", "xiaohongshu", "platform-profile-url", "removed"].flatMap(artifacts);
  for (const file of [...keep, ...retired]) await writeFile(join(output, file), file);
  expect(await pruneMainOutput(directory)).toBe(retired.length);
  for (const file of keep) expect(await readFile(join(output, file), "utf8")).toBe(file);
  for (const file of retired) await expect(stat(join(output, file))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await pruneMainOutput(directory)).toBe(0);
});

// f244414 — use electron-builder's own matcher against the project manifest, without building a DMG.
it("selects runtime files while keeping old installers on disk and outside the package", async () => {
  const { build, main } = JSON.parse(await readFile("package.json", "utf8"));
  const output = join(directory, build.directories.output);
  const filtersFor = (files: string[]) => getFileMatchers({ ...build, files }, "files", output, {
    defaultSrc: directory, globalOutDir: output, customBuildOptions: build.mac, macroExpander: pattern => pattern
  })!.map(matcher => matcher.createFilter());
  const filters = filtersFor(build.files), oldFilters = filtersFor(["dist/**/*"]);
  const runtime = [main, "dist/main/main/kept.js", "dist/renderer/index.html", "dist/renderer/assets/font.woff2",
    "assets/reading-hub-icon.svg", "package.json"];
  const legacy = ["arm64", "x64", "universal"].flatMap(arch => [
    "dist/Reading Hub-0.1.0-" + arch + ".dmg", "dist/Reading Hub-0.1.0-" + arch + ".zip",
    "dist/mac-" + arch + "/Reading Hub.app/Contents/MacOS/Reading Hub",
    "dist/mac-" + arch + "/Reading Hub.app/Contents/Resources/dist/main/index.js"
  ]);
  const writeFixture = async (path: string) => {
    const file = join(directory, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, path);
  };
  for (const path of legacy) await writeFixture(path);
  expect(await pruneMainOutput(directory)).toBe(0);
  for (const path of runtime) await writeFixture(path);
  for (const path of [...runtime, ...legacy]) {
    const file = join(directory, path);
    const include = runtime.includes(path);
    const info = await stat(file);
    expect(filters.some(matches => matches(file, info)), path).toBe(include);
    if (!include) {
      expect(oldFilters.some(matches => matches(file, info)), path).toBe(true);
      expect(await readFile(file, "utf8")).toBe(path);
    }
  }
});

it("does not follow directory symlinks outside the compiler output", async () => {
  const outside = join(directory, "unrelated");
  await mkdir(outside); await writeFile(join(outside, "private.js"), "unchanged");
  await symlink(outside, join(directory, "dist/main/link"), "dir");
  expect(await pruneMainOutput(directory)).toBe(0);
  expect(await readFile(join(outside, "private.js"), "utf8")).toBe("unchanged");
});

it("rejects an output directory outside the explicit generated target", async () => {
  await writeFile(join(directory, "tsconfig.main.json"), JSON.stringify({ compilerOptions: { outDir: "src" }, files: ["src/main/kept.ts"] }));
  await expect(pruneMainOutput(directory)).rejects.toThrow("仅允许清理项目 dist/main");
  expect(await readFile(join(directory, "src/main/kept.ts"), "utf8")).toContain("kept");
});
