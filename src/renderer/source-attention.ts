import { parseTodayAttention, type SourceAttention, type TodayAttention } from "../shared/today";

const key = "reading-hub.source-attention.v1";

function read(): TodayAttention | undefined {
  const raw = window.localStorage.getItem(key);
  return raw === null ? undefined : parseTodayAttention(JSON.parse(raw));
}

export function todayAttention(): TodayAttention | undefined {
  try { return read(); }
  catch { return undefined; } // A damaged preference must not hide articles.
}

export function sourceAttention(id: string): SourceAttention {
  const choices = todayAttention();
  if (choices?.priority.includes(id)) return "priority";
  if (choices?.occasional.includes(id)) return "occasional";
  return "normal";
}

/** Merge just the source being edited. Never rebuild the preference from a
 * partial source list, or report success when local persistence failed. */
export function saveSourceAttention(id: string, level: SourceAttention) {
  try {
    const current = read();
    if (!current && level === "normal") return;
    const next = {
      priority: current?.priority.filter(item => item !== id) ?? [],
      occasional: current?.occasional.filter(item => item !== id) ?? []
    };
    if (level !== "normal") next[level].push(id);
    if (next.priority.length || next.occasional.length) window.localStorage.setItem(key, JSON.stringify(parseTodayAttention(next)));
    else window.localStorage.removeItem(key);
  } catch {
    throw new Error("未能保存本机关注程度，请检查本机存储后重试。");
  }
}
