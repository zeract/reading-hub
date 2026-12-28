/** Today previews have their own cursor per source. Search stays chronological. */
export const TODAY_PREVIEW_SIZE = 5;

export type SourceAttention = "priority" | "normal" | "occasional";
/** Only non-default choices travel with a Today query. */
export interface TodayAttention {
  priority: string[];
  occasional: string[];
}

/** Shared boundary for local preferences and renderer IPC. No article IDs,
 * URLs or arbitrary predicates are needed to project the daily list. */
export function parseTodayAttention(raw: unknown): TodayAttention {
  const invalid = () => new Error("来源关注程度设置无效。");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid();
  const { priority, occasional } = raw as Record<string, unknown>;
  if (!Array.isArray(priority) || !Array.isArray(occasional) || priority.length + occasional.length > 10_000) throw invalid();
  const seen = new Set<string>();
  function sourceId(id: unknown) {
    if (typeof id !== "string" || !id || id.length > 160 || id.trim() !== id || seen.has(id)) throw invalid();
    seen.add(id);
    return id;
  }
  return { priority: Array.from(priority, sourceId), occasional: Array.from(occasional, sourceId) };
}
