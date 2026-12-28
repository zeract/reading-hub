import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { FULL_CHECK_INTERVAL_MS } from "./library-maintenance";
import { CURRENT_SCHEMA_VERSION } from "./persistence/schema";

export type LibrarySnapshot = {
  databasePath: string;
  files: Array<{ path: string; stamp: string }>;
  lastFullCheckAt?: number;
  requiresResolution?: boolean;
};

function fileStamp(path: string): string {
  const file = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!file) return "";
  if (!file.isFile()) throw new Error("资料库路径不是文件。");
  if (!file.size && (path.endsWith("-wal") || path.endsWith("-journal"))) return "";
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join("/");
}

export function snapshotLibrary(paths: string[]): LibrarySnapshot {
  const files = paths.flatMap(path => {
    const group = [path, path + "-wal", path + "-journal"].map(path => ({ path, stamp: fileStamp(path) }));
    if (!group[0].stamp && (group[1].stamp || group[2].stamp)) {
      throw new Error("资料库主文件缺失，已保留现有日志。");
    }
    return group;
  });
  return { databasePath: paths[0], files };
}

export function checkLibrarySnapshot(snapshot: LibrarySnapshot): void {
  if (snapshot.files.some(file => fileStamp(file.path) !== file.stamp)) {
    throw new Error("校验期间资料库已变化。");
  }
}

export function checkLibraryIdentity(snapshot: LibrarySnapshot): void {
  const identity = (stamp: string) => stamp.split("/", 2).join("/");
  if (!snapshot.files[0].stamp || identity(fileStamp(snapshot.databasePath)) !== identity(snapshot.files[0].stamp)) {
    throw new Error("资料库文件已替换。");
  }
}

/** Only this session's main file and WAL may have changed since admission. */
export function updatedLibrarySnapshot(start: LibrarySnapshot): LibrarySnapshot {
  const current = snapshotLibrary([start.databasePath]);
  current.files.push(...start.files.slice(current.files.length));
  checkLibrarySnapshot(current);
  return current;
}

function hasJournal(snapshot: LibrarySnapshot): boolean {
  return snapshot.files.some(file => file.stamp && (file.path.endsWith("-wal") || file.path.endsWith("-journal")));
}

// Bind the policy, schema, timestamps and all candidate locations without
// persisting paths or content. This detects stale or damaged local metadata.
function digest(snapshot: LibrarySnapshot, checked: number, closed: number): string {
  return createHash("sha256").update(JSON.stringify([1, CURRENT_SCHEMA_VERSION, checked, closed, snapshot.files])).digest("hex");
}

const marker = (snapshot: LibrarySnapshot) => snapshot.databasePath + ".clean";

/** Consume before any repair, migration or writer can run. A missing record
 * doubles as the crash flag. Failure to retire an existing record is fatal. */
export function consumeCleanCheck(snapshot: LibrarySnapshot, now = Date.now()): number | undefined {
  const path = marker(snapshot);
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return;
  if (!snapshot.files[0].stamp) throw new Error("正常关闭后资料库主文件缺失。");
  let record: { checked: number; closed: number; digest: string } | undefined;
  try {
    if (file.isFile() && file.size <= 1024) record = JSON.parse(readFileSync(path, "utf8"));
  } catch { /* Unreadable metadata cannot establish a clean shutdown. */ }
  unlinkSync(path);
  const directory = openSync(dirname(path), "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }

  if (!record || hasJournal(snapshot)) return;
  const { checked, closed } = record;
  if (Number.isSafeInteger(checked) && Number.isSafeInteger(closed) && checked > 0 && checked <= closed &&
      closed <= now && now - checked < FULL_CHECK_INTERVAL_MS && record.digest === digest(snapshot, checked, closed)) {
    return checked;
  }
}

/** Called only after the writer checkpoint, connection close and application
 * drain all succeeded. Failing to publish simply costs one more full check. */
export async function recordCleanShutdown(snapshot: LibrarySnapshot, checked: number): Promise<void> {
  const closed = Date.now();
  if (snapshot.requiresResolution || !(checked > 0 && checked <= closed) || hasJournal(snapshot)) return;
  const path = marker(snapshot);
  const temporary = path + "." + randomUUID();
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify({ checked, closed, digest: digest(snapshot, checked, closed) }));
      await file.sync();
    } finally { await file.close(); }
    checkLibrarySnapshot(snapshot);
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}
