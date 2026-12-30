import { expect, it, vi } from "vitest";
import { canonicalizeContentUrl, canonicalizeUrl } from "../src/shared/url";

const base = "https://example.org/a//";
const route = "#/r?v=%20";
const keep = ["", "v=~", "v=A%20B&v=A+B", "name=%2f&NAME=%2F", "q=%E6%B1%89", "ref&source=x", "a&&b=", "utm=x", "v=%", "=1", "fbclid%00=1"];

// Observed storage contract. Removing the first tracker serializes the retained
// pairs as form data. Without trackers even the original spelling is relevant.
it("preserves the existing query identity, order and multiplicity for every tracker insertion", () => {
  for (const normalize of [canonicalizeUrl, canonicalizeContentUrl]) {
    for (const left of keep) for (const right of keep) {
      const raw = left + "&" + right;
      expect(normalize(base + "?" + raw + route)).toBe(base + "?" + raw + route);
      const serialized = new URLSearchParams(raw).toString();
      const expected = base + (serialized && "?" + serialized) + route;
      for (const tracker of ["UtM_X", "%75tm_a=1", "gclid=2&gclid=3", "FBCLID&mc_Cid&MC_EID"]) {
        const url = base + "?" + left + "&" + tracker + "&" + right + route;
        expect(normalize(url)).toBe(expected);
        expect(normalize(expected)).toBe(expected);
      }
    }
  }
});

it("never serializes the attached query once per tracking key", () => {
  const remove = vi.spyOn(URLSearchParams.prototype, "delete");
  try {
    for (const n of [1, 16, 512]) {
      remove.mockClear();
      const query = Array.from({ length: n }, (_, i) => "utm_" + i + "=x&item=" + i).join("&");
      const retained = Array.from({ length: n }, (_, i) => "item=" + i).join("&");
      expect(canonicalizeContentUrl(base + "?" + query)).toBe(base + "?" + retained);
      expect(remove.mock.calls.length).toBeLessThanOrEqual(1);
    }
  } finally { remove.mockRestore(); }
});
