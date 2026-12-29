import { expect, it, vi } from "vitest";
import { ApiRequestBoundaryError, fetchApiResponse } from "../src/main/api-response";
import { redactDiagnosticMessage } from "../src/main/diagnostic-redaction";
import { fetchResponse } from "../src/main/fetch-response";
import { loadGenericPage } from "../src/main/generic-page-loader";
import { PublicHttpClient, ResponseTooLargeError } from "../src/main/http";
import { InvalidJsonResponseError, requestJsonWithTimeout } from "../src/main/json-response";
import { proxyConfigFromEnvironment } from "../src/main/network";
import { RobotsDisallowedError, RobotsPolicy } from "../src/main/robots";
import { isRobotsPathAllowed, parseRobots } from "../src/main/robots-rules";

const transport = vi.hoisted(() => vi.fn());
vi.mock("../src/main/network", async original => ({
  ...await original<typeof import("../src/main/network")>(), chromiumFetch: transport
}));
const url = "https://example.org/start";
const client = () => new PublicHttpClient({ async assertAllowed() {} } as never);

// 96e9d06 35b9039
it("allows API redirects only on the same origin and does not carry an obsolete POST body on a GET", async () => {
  for (const status of [301, 302, 303, 307, 308]) for (const method of ["GET", "POST", "PUT"]) {
    for (const location of ["/next", "https://other.example/next", "http://example.org/next"]) {
      const calls: RequestInit[] = [];
      const post = method !== "GET";
      const request = fetchApiResponse(async (_, init) => {
        calls.push(init);
        return calls.length === 1 ? new Response(null, { status, headers: { location } }) : new Response();
      }, url, { method, ...(post ? { body: "fixture", headers: { "Content-Type": "text/plain" } } : {}) });
      if (location === "/next") {
        await request;
        const keepBody = post && status !== 303 && !(method === "POST" && status < 303);
        expect(calls[1].method).toBe(keepBody ? method : "GET");
        expect(calls[1].body).toBe(keepBody ? "fixture" : undefined);
        expect(new Headers(calls[1].headers).has("content-type")).toBe(keepBody);
      } else {
        await expect(request).rejects.toBeInstanceOf(ApiRequestBoundaryError);
        expect(calls).toHaveLength(1);
      }
      for (const call of calls) expect(call).toMatchObject({ credentials: "omit", redirect: "manual" });
    }
  }
});

// e879c78 9d8fae6
it("binds validators and HTML negotiation to every requested representation through redirects", async () => {
  const hops = [url, url + "?q=1", "https://other.example/start"];
  for (const cached of hops) for (const preferHtml of [true, false]) {
    const requests: RequestInit[] = [];
    transport.mockImplementation(async (_: string, init: RequestInit) => {
      const next = hops[requests.length + 1];
      requests.push(init);
      return next ? Response.redirect(next) : new Response("article");
    });
    await client().getText(url, { url: cached + "#fragment", etag: "known" }, { preferHtml });
    expect(requests).toHaveLength(hops.length);
    requests.forEach((request, i) => {
      const headers = new Headers(request.headers);
      expect(headers.get("if-none-match")).toBe(hops[i] === cached ? "known" : null);
      expect(headers.get("accept")?.startsWith("text/html")).toBe(preferHtml);
      expect(request.cache === "no-store").toBe(preferHtml);
    });
  }
});

// 378e7ae 254b95f
it("preserves HTTP failures when JSON is corrupt or above the byte limit, rejects malformed successes", async () => {
  for (const status of [200, 201, 400, 404, 429, 500]) for (const length of [1, 8_000_000, 8_000_001]) {
    const request = requestJsonWithTimeout(async () => new Response("{", {
      status, headers: { "content-length": String(length) }
    }), url, {}, undefined, 1000);
    if (status < 300) await expect(request).rejects.toBeInstanceOf(InvalidJsonResponseError);
    else expect(await request).toMatchObject({ response: { status }, payload: {} });
  }
});

// e00128c
it("cleans unclaimed headers exactly once across microtask cancellation points", async () => {
  for (let ticks = 0; ticks <= 6; ticks++) {
    const ac = new AbortController(), cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }, { highWaterMark: 0 }));
    const request = fetchResponse(async () => response, url, { signal: ac.signal });
    for (let i = 0; i < ticks; i++) await Promise.resolve();
    ac.abort(new Error("cancelled"));
    const [result] = await Promise.allSettled([request]);
    expect(cancel).toHaveBeenCalledTimes(result.status === "fulfilled" ? 0 : 1);
    if (result.status === "fulfilled") await result.value.body!.cancel();
    else expect(result.reason).toBe(ac.signal.reason);
  }
});

// 255df8c 23de754 5a364d4
it("assigns a larger budget only to verified feeds and renders oversized page responses at their final URLs", async () => {
  for (const contentType of ["text/plain", "text/xml", "application/rss+xml"]) for (const feed of [true, false]) {
    const text = feed ? "<rss><channel>Sample</channel></rss>" : "<html><body>Sample page</body></html>";
    for (const delta of [-1, 0, 1]) {
      transport.mockImplementation(async () => new Response(text, { headers: { "content-type": contentType } }));
      const request = client().getText(url, undefined, { maxBytes: 16, maxFeedBytes: text.length + delta });
      if (feed && delta >= 0) await expect(request).resolves.toMatchObject({ text });
      else await expect(request).rejects.toBeInstanceOf(ResponseTooLargeError);
    }
    const final = url + "/redirect";
    const error = new ResponseTooLargeError(16, contentType, final, text.length, feed ? "feed" : "page");
    const http = { getText: async () => { throw error; } };
    const renderer = { render: vi.fn(async (url: string) => ({ url, html: "page" })) };
    const result = loadGenericPage(http as never, renderer, url);
    if (feed) await expect(result).rejects.toBe(error);
    else await expect(result).resolves.toMatchObject({ url: final, text: "page" });
    expect(renderer.render).toHaveBeenCalledTimes(feed ? 0 : 1);
  }
});

// fd1e273
it("agrees with a literal-prefix model for every binary allow/deny assignment and both rule orders", () => {
  const paths = ["/", "/a", "/ab", "/aba"];
  for (let mask = 0; mask < 16; mask++) for (const reverse of [false, true]) {
    const rules = paths.map((p, i) => (mask & (1 << i) ? "Allow: " : "Disallow: ") + p);
    const parsed = parseRobots("User-agent: *\nDisallow: /\nUser-agent: ReadingHub\n" + (reverse ? rules.reverse() : rules).join("\n"));
    for (const [i, prefix] of paths.entries()) for (const suffix of ["", "z", "?q=1"]) {
      expect(isRobotsPathAllowed(parsed, prefix + suffix)).toBe(Boolean(mask & (1 << i)));
    }
  }
});

// d3c9052 53cb5d0 292a080 f1adb33
it("rechecks only transient robots failures and never reads the article on a denied or unknown policy", async () => {
  for (const failure of [429, 500, 503, "network", "challenge", "redirect", "denied"] as const) {
    const policy = new RobotsPolicy(), http = new PublicHttpClient(policy);
    transport.mockReset().mockImplementation(async () => {
      if (failure === "network") throw new Error("offline");
      if (failure === "challenge") return new Response("", { headers: { "x-amzn-waf-action": "challenge" } });
      if (failure === "redirect") return Response.redirect("http://example.org/robots.txt");
      if (failure === "denied") return new Response("User-agent: *\nDisallow: /");
      return new Response("", { status: failure });
    });
    await expect(http.getText(url)).rejects.toBeInstanceOf(RobotsDisallowedError);
    policy.forgetTransientFailures();
    await expect(http.getText(url)).rejects.toBeInstanceOf(RobotsDisallowedError);
    expect(transport).toHaveBeenCalledTimes([429, "denied", "challenge"].includes(failure) ? 1 : 2);
    expect(transport.mock.calls.every(([path]) => path === "https://example.org/robots.txt")).toBe(true);
  }
});

// ae2dcaa c7e558c 0a95c26
it("preserves the proxy route but removes userinfo, query and fragments from proxy config and HTTP diagnostics", () => {
  for (const key of ["https_proxy", "HTTPS_PROXY", "ALL_PROXY"]) for (const scheme of ["http", "https", "socks4", "socks5"]) {
    const endpoint = scheme + "://example.org:1234";
    const fixture = scheme + "://fixture@example.org:1234?param=fixture#fixture";
    expect(proxyConfigFromEnvironment({ [key]: fixture })).toEqual(proxyConfigFromEnvironment({ [key]: endpoint }));
    if (scheme.startsWith("http")) expect(redactDiagnosticMessage("GET " + fixture)).toBe("GET " + endpoint + "/?…");
  }
});
