import { expect, it } from "vitest";
import { AiAnswerBudget } from "../src/main/ai-answer-budget";
import { AiService } from "../src/main/ai-service";
import { Utf8LineDecoder } from "../src/main/utf8-line-decoder";
import { collectAiArticleText } from "../src/renderer/ai-request";
import { MAX_AI_ARTICLE_RAW_TEXT_LENGTH, normaliseAiArticleText } from "../src/shared/ai-input";
import { MAX_AI_ANSWER_LENGTH } from "../src/shared/types";

// ce8269f, 1161800, 5018be0 — all UTF-16 split positions across both budget boundaries.
it("takes the longest complete code-point prefix independently of chunk boundaries", () => {
  for (const tail of ["文🧪a", "𠮷😀", "🧪𠮷."]) {
    for (let free = 0; free <= tail.length; free++) {
      const expected = Array.from(tail).filter((_, i, chars) => chars.slice(0, i + 1).join("").length <= free).join("");
      for (let at = 0; at <= tail.length; at++) {
        const chunks = [tail.slice(0, at), tail.slice(at)];
        const budget = new AiAnswerBudget();
        budget.take("x".repeat(MAX_AI_ANSWER_LENGTH - free));
        expect(chunks.map(chunk => budget.take(chunk)).join("")).toBe(expected);
        const excerpt = collectAiArticleText([" ".repeat(MAX_AI_ARTICLE_RAW_TEXT_LENGTH - free), ...chunks]);
        expect(normaliseAiArticleText(excerpt)).toBe(expected);
      }
    }
  }
});

// ce8269f — full budget is also an iterator termination boundary.
it("never requests an article node past the raw context limit", () => {
  function* chunks() {
    yield "a".repeat(MAX_AI_ARTICLE_RAW_TEXT_LENGTH);
    throw new Error("consumed an unrelated DOM node");
  }
  expect(collectAiArticleText(chunks())).toHaveLength(MAX_AI_ARTICLE_RAW_TEXT_LENGTH);
});

const article = { title: "Fixture", url: "https://example.com", text: "Synthetic" };
const providers = ["openai", "deepseek"] as const;
const secrets = {
  getConnectorSecret: async () => JSON.stringify({ apiKey: "fixture", model: "sample" }),
  setConnectorSecret: async () => "",
  clearConnectorSecret: async () => {}
};

// acbfee4 — all two-cut byte partitions, including empty chunks and CR/LF splits.
it("decodes the same complete Codex records and final unterminated line at any byte cuts", () => {
  const lines = ["文🧪", "", "café", "末"];
  const bytes = Buffer.from(lines.join("\r\n"));
  for (let i = 0; i <= bytes.length; i++) for (let j = i; j <= bytes.length; j++) {
    const output: string[] = [];
    const decoder = new Utf8LineDecoder(8, line => output.push(line));
    decoder.push(bytes.subarray(0, i));
    decoder.push(bytes.subarray(i, j));
    decoder.push(bytes.subarray(j));
    decoder.end();
    expect(output).toEqual(lines);
  }
});

// 89706f1, 5671642, 5c708e4, 35b9039 — every byte split including within terminal delimiters.
it.each(providers)("%s publishes exactly the complete SSE prefix and releases the open stream", async provider => {
  const event = provider === "openai" ? { type: "response.output_text.delta", delta: "中🧪" }
    : { choices: [{ delta: { content: "中🧪" } }] };
  for (const separator of ["\n", "\r\n", "\r"]) {
    const bytes = Buffer.from(["data: " + JSON.stringify(event), "", "data: [DONE]", "", "data: invalid", "", ""].join(separator));
    for (let cut = 0; cut <= bytes.length; cut++) {
      let cancellations = 0;
      const body = new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(bytes.subarray(0, cut)); c.enqueue(bytes.subarray(cut)); },
        cancel() { cancellations++; }
      });
      const service = new AiService(secrets, async (_, init) => {
        expect(init.credentials).toBe("omit");
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      });
      const deltas: string[] = [];
      const answer = await service.askStream({ provider, question: "?", article }, text => deltas.push(text));
      expect([answer.text, deltas, cancellations, body.locked]).toEqual(["中🧪", ["中🧪"], 1, false]);
    }
  }
});

// ba35598, adb44ee, 2cc3849 — an invalid snapshot or failed outcome rejects before publishing.
it.each(providers)("%s rejects the same incomplete outcomes via JSON and SSE", async provider => {
  const reasons = provider === "openai" ? ["failed", "incomplete", "cancelled"]
    : ["length", "content_filter", "tool_calls", "insufficient_system_resource"];
  const invalid = [42, {}, ["body"]];
  for (const value of [...reasons, ...invalid]) {
    const content = typeof value === "string" ? "unpublishable" : value;
    const result = provider === "openai" ? { output_text: content, status: value }
      : { choices: [{ message: { content }, delta: { content }, finish_reason: value }] };
    const frame = provider === "openai" ? { type: "response.completed", response: result } : result;
    const messages = [];
    for (const stream of [false, true]) {
      const service = new AiService(secrets, async () => stream
        ? new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
        : Response.json(result));
      const deltas: string[] = [];
      const error = await service.askStream({ provider, question: "?", article }, text => deltas.push(text)).catch(e => e);
      expect(error).toMatchObject({ name: "AiServiceError" });
      expect(error.message).not.toContain("unpublishable");
      messages.push(error.message);
      expect(deltas).toEqual([]);
    }
    expect(messages[0]).toBe(messages[1]);
  }
});

// 09c20fc — all words of length three over save, patch and clear, submitted without waiting.
it.each(providers)("%s serializes configuration operations in admission order, including failed patches", async provider => {
  const actions = ["save", "patch", "clear"];
  for (const a of actions) for (const b of actions) for (const c of actions) {
    let stored: string | null = null;
    const service = new AiService({
      getConnectorSecret: async () => stored,
      setConnectorSecret: async (_, __, value) => { await Promise.resolve(); stored = value; return ""; },
      clearConnectorSecret: async () => { stored = null; }
    });
    let expected: { apiKey: string; model: string } | null = null;
    const statuses: string[] = [];
    const operations = [a, b, c].map((action, i) => {
      statuses.push(action === "patch" && !expected ? "rejected" : "fulfilled");
      if (action === "clear") { expected = null; return service.clear(provider); }
      const model = "model-" + i, apiKey = action === "save" ? "synthetic-" + i : undefined;
      if (apiKey || expected) expected = { apiKey: apiKey ?? expected!.apiKey, model };
      return service.configure({ provider, model, apiKey });
    });
    expect((await Promise.allSettled(operations)).map(result => result.status)).toEqual(statuses);
    expect(JSON.parse(stored ?? "null")).toEqual(expected);
  }
});
