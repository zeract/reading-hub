import Sqlite from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { ArticleStore, type AcquisitionRecord } from "../src/main/persistence/article-store";
import { migrateDatabaseSchema } from "../src/main/persistence/schema";

const now = 1_700_000_000_000;

it("seeks retry deadlines for both an idle queue and its next wakeup", () => {
  const db = new Sqlite(":memory:");
  try {
    migrateDatabaseSchema(db);
    const store = new ArticleStore(db);
    const prepare = vi.spyOn(db, "prepare");
    store.nextAcquisition();
    store.nextAcquisitionRetry();
    const queries = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    expect(queries).toHaveLength(2);
    for (const sql of queries) {
      const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...(sql.includes("?") ? [now] : [])) as { detail: string }[];
      // The lower bound skips NULL deadlines, including permanent denials.
      expect(plan.map(step => step.detail).join("\n")).toContain("USING INDEX article_acquisitions_retry (next_attempt_at>?");
    }
  } finally { db.close(); }
});

it.each([true, false])("selects and claims exactly the eligible tasks with deadline index present=%s", indexed => {
  const db = new Sqlite(":memory:");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    migrateDatabaseSchema(db);
    if (!indexed) db.exec("DROP INDEX article_acquisitions_retry");
    const store = new ArticleStore(db);
    const source = db.prepare("INSERT INTO sources(id,url,title,kind,status,polling_enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,1,1)");
    const subscription = db.prepare("INSERT INTO subscriptions(id,source_id,connector_id,subscribed,created_at,updated_at) VALUES (?,?,'rss',?,1,1)");
    const entry = db.prepare("INSERT INTO entries(id,source_id,canonical_url,original_url,title,content_hash,created_at) VALUES (?,?,?,?,?,'hash',1)");
    const task = db.prepare("INSERT INTO article_acquisitions(entry_id,state,attempts,next_attempt_at) VALUES (?,?,?,?)");
    const dismiss = db.prepare("INSERT INTO dismissed_contents(canonical_identity,dismissed_at) VALUES (?,1)");
    const due = new Set<string>(), retry = new Map<string, number>();
    const expected: Array<AcquisitionRecord & { next_attempt_at: number | null }> = [];
    for (const owner of ["active", "manual", "paused", "disabled", "unsubscribed", "dismissed"]) {
      const url = "https://example.com/" + owner;
      source.run(owner, url, owner, owner === "manual" ? "manual" : "rss", owner === "paused" ? "paused" : "active",
        Number(owner !== "manual" && owner !== "disabled"));
      subscription.run(owner, owner, Number(owner !== "unsubscribed"));
      for (const state of ["pending", "running", "done", "failed"]) {
        for (const attempts of [0, 1, 2, 3]) {
          const eligible = (owner === "active" || owner === "manual") && attempts < 3;
          for (const deadline of [null, now - (eligible ? 1 : 2), now, now + 1]) {
            const id = String(expected.length);
            const link = url + "/" + id;
            entry.run(id, owner, link, link, id);
            task.run(id, state, attempts, deadline);
            if (owner === "dismissed") dismiss.run(link);
            if (eligible && state === "failed" && deadline !== null) retry.set(id, deadline);
            const ready = eligible && (state === "pending" || (retry.get(id) ?? Infinity) <= now);
            if (ready) due.add(id);
            expected.push({ entry_id: id, state: ready ? "running" : state, attempts: attempts + Number(ready),
              next_attempt_at: ready ? null : deadline });
          }
        }
      }
    }
    for (const { entry_id: id } of expected) {
      const selected = store.nextAcquisition(id)!;
      expect(selected.entry_id === id, id).toBe(due.has(id));
    }
    while (due.size) {
      expect(store.nextAcquisitionRetry()).toBe(Math.min(...retry.values()));
      const selected = store.nextAcquisition()!;
      expect(due.delete(selected.entry_id)).toBe(true);
      retry.delete(selected.entry_id);
      expect(store.beginAcquisition(selected)).toBe(true);
      expect(store.beginAcquisition(selected)).toBe(false);
    }
    expect(store.nextAcquisition()).toBeUndefined();
    expect(store.nextAcquisitionRetry()).toBe(now + 1);
    expect(db.prepare("SELECT entry_id,state,attempts,next_attempt_at FROM article_acquisitions ORDER BY rowid").all()).toEqual(expected);
  } finally { clock.mockRestore(); db.close(); }
});
