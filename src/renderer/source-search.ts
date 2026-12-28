import { subscriptionUrlIdentity } from "../shared/subscription-identity";
import type { Source } from "../shared/types";
import { assertFeedSubscriptionUrl } from "../shared/url";

const normalize = (value: string) => value.normalize("NFKC").toLowerCase();

/** Text searches see only names and hosts. Full URLs are for exact subscription identity checks. */
export function indexSources(sources: Source[]) {
  return sources.filter(source => source.subscribed !== false).map(source => {
    let identity: string | undefined, host = "";
    try {
      identity = subscriptionUrlIdentity(source);
      host = new URL(identity).hostname;
    } catch { /* A legacy record can still be found by its title. */ }
    return { id: source.id, kind: source.kind, identity, title: normalize(source.title), host };
  });
}

export function findSources(index: ReturnType<typeof indexSources>, value: string) {
  const query = value.trim();
  if (!query) return;
  const ids = new Set<string>();
  if (!/^https?:\/\//i.test(query)) {
    const term = normalize(query);
    for (const source of index) {
      if (source.title.includes(term) || source.host.includes(term)) ids.add(source.id);
    }
    return { ids };
  }
  // A complete, explicitly submitted address can enter the existing probe
  // workflow. Never infer a site from a search term or a bare domain.
  if (/\s/.test(query) || query.length > 2000) return { ids, error: "请输入完整的网址。" };
  try {
    const url = assertFeedSubscriptionUrl(query, true).href;
    const feed = subscriptionUrlIdentity({ kind: "rss", url });
    for (const source of index) {
      if (source.identity === (source.kind === "rss" ? feed : url)) ids.add(source.id);
    }
    return { ids, previewUrl: ids.size ? undefined : url };
  } catch (error) {
    return { ids, error: error instanceof Error ? error.message : "请输入有效的网址。" };
  }
}
