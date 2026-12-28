/** Fixed categories only. Worker errors can contain paths, SQL or content. */
const failures = {
  changed: "校验期间资料库或日志发生变化，请确认没有其他程序写入后重新打开。",
  integrity: "SQLite 完整性检查失败，请保留原库并检查备份。",
  foreignKey: "资料库外键一致性检查失败，请保留原库并检查备份。",
  busy: "资料库正在被占用，请在其他写入结束后重新打开。",
  permission: "无法打开或写入资料库，请检查目录权限。",
  full: "磁盘空间不足，请释放空间后重新打开。",
  worker: "存储工作线程意外停止，请重新打开应用。",
  storage: "请保留原库，检查磁盘空间、目录权限与备份。"
};
export type StorageFailureKind = keyof typeof failures;

export class StorageFailure extends Error {
  constructor(readonly kind: StorageFailureKind) {
    super("本地存储工作线程未能完成操作。" + failures[kind]);
  }
}

export function storageFailureKind(error: unknown): StorageFailureKind {
  if (error instanceof StorageFailure) return error.kind;
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (typeof code !== "string") return "storage";
  if (/^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)) return "busy";
  if (/^SQLITE_(CORRUPT|NOTADB)(_|$)/.test(code)) return "integrity";
  if (/^SQLITE_(READONLY|CANTOPEN|PERM)(_|$)/.test(code) || code === "EACCES" || code === "EPERM") return "permission";
  if (code === "SQLITE_FULL" || code === "ENOSPC") return "full";
  return "storage";
}

type StartupStage = "打开只读连接" | "检查文件与数据" | "复核并开启写入" | "执行启动维护" | "初始化服务";

export class LibraryStartupFailure extends Error {
  constructor(stage: StartupStage, error: unknown) {
    super(`本地资料库在${stage}时失败，已停止后续操作。${failures[storageFailureKind(error)]}`);
  }
}

export async function startupStep<T>(stage: StartupStage, operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) { throw new LibraryStartupFailure(stage, error); }
}
