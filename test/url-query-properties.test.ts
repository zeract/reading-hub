import { expect, it, vi } from "vitest";
import { canonicalizeContentUrl, canonicalizeUrl, legacyTrackedContentUrl, legacyTrackedQueryKey } from "../src/shared/url";

const base = "https://example.org/a//";
const route = "#/r?v=%20";
const keep = [
  "", "v=~", "v=A%20B&v=A+B", "name=%2f&NAME=%2F", "q=%E6%B1%89", "ref&source=x", "a&&b=",
  "utm=x", "v=%", "=1", "fbclid%00=1", "?utm_x", "q=?v=%26utm_", "utm%2Bx", "gclid+",
];
const trackers = ["UtM_X", "%75tm%5Fa=1", "gclid=2&gclid=3", "FBCLID&mc_Cid&MC%5FEID"];

it("keeps raw query identity, order and multiplicity across tracker insertions", () => {
  const cases = [[], ...keep.map(field => [field]), ...keep.flatMap(a => keep.map(b => [a, b]))];
  for (const normalize of [canonicalizeUrl, canonicalizeContentUrl]) {
    for (const fields of cases) {
      const expected = base + (fields.length ? "?" + fields.join("&") : "") + route;
      expect(normalize(expected)).toBe(expected);
      for (const tracker of trackers) {
        for (let i = 0; i <= fields.length; i++) {
          const inserted = [...fields.slice(0, i), tracker, ...fields.slice(i)];
          expect(normalize(base + "?" + inserted.join("&") + route)).toBe(expected);
        }
      }
    }
  }
});

it("keeps distinct identities even where old form-encoded lookup keys collide", () => {
  for (const [query, old] of [
    ["?", ""], ["?&&", ""], ["?flag", "?flag="], ["?a&&b=", "?a=&b="],
    ["?v=A%20B", "?v=A+B"], ["?v=~", "?v=%7E"], ["?v=%2f", "?v=%2F"],
    ["??utm_x", "?%3Futm_x="], ["?v=%", "?v=%25"], ["?p=1&p", "?p=1&p="],
  ]) {
    for (const fragment of ["", route, "#!/r?utm_source=1"]) {
      const current = base + query + fragment;
      const legacy = base + old + fragment;
      const tracked = base + "?gclid&" + query.slice(1) + fragment;
      expect(canonicalizeContentUrl(tracked)).toBe(current);
      expect(canonicalizeContentUrl(legacy)).toBe(legacy);
      expect(legacyTrackedQueryKey(current)).toBe(legacy);
      expect(legacyTrackedQueryKey(legacy)).toBe(legacy);
      expect(legacyTrackedContentUrl(current)).toBe(current);
      expect(legacyTrackedContentUrl(tracked)).toBe(legacy);
    }
  }
});

it("checks original URLs against the historical content policy, including paths and routes", () => {
  for (const path of ["/a", "/a/", "/a//", "/a///"]) {
    const prefix = "https://example.org" + path;
    const expected = "https://example.org" + (path === "/a/" ? "/a" : path);
    for (const tracker of trackers) {
      expect(legacyTrackedContentUrl(prefix + "?v=%20&" + tracker + "#section")).toBe(expected + "?v=+");
      expect(legacyTrackedContentUrl(prefix + "?v=%20#/?" + tracker)).toBe(expected + "?v=%20#/?" + tracker);
    }
  }
  const wrapper = "https://scour.ing/r/rss/a";
  for (const normalize of [canonicalizeContentUrl, legacyTrackedContentUrl]) {
    expect(normalize(wrapper + "?v=%20&utm_x" + route)).toBe(wrapper + route);
  }
});

it("never serializes the attached query once per tracking key", () => {
  const remove = vi.spyOn(URLSearchParams.prototype, "delete");
  const serialize = vi.spyOn(URLSearchParams.prototype, "toString");
  try {
    for (const n of [1, 16, 512, 8192]) {
      const query = Array.from({ length: n }, (_, i) => "utm_" + i + "=x&item=" + i).join("&");
      const retained = Array.from({ length: n }, (_, i) => "item=" + i).join("&");
      for (const normalize of [canonicalizeContentUrl, legacyTrackedContentUrl]) {
        remove.mockClear();
        serialize.mockClear();
        expect(normalize(base + "?" + query)).toBe(base + "?" + retained);
        expect(remove.mock.calls.length).toBeLessThanOrEqual(1);
        expect(serialize.mock.calls.length).toBeLessThanOrEqual(1);
      }
    }
  } finally {
    serialize.mockRestore();
    remove.mockRestore();
  }
});
