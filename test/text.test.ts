import { describe, expect, it } from "vitest";
import { parsePublishedAt } from "../src/shared/text";

describe("parsePublishedAt", () => {
  it("preserves ISO instants including fractional seconds and offsets across midnight", () => {
    expect(parsePublishedAt("2024-02-04T23:23:27.056Z")).toBe(Date.UTC(2024, 1, 4, 23, 23, 27, 56));
    expect(parsePublishedAt("2024-03-01T00:15:01.25+05:30")).toBe(Date.UTC(2024, 1, 29, 18, 45, 1, 250));
    expect(parsePublishedAt("2024-02-04T23:45-0330")).toBe(Date.UTC(2024, 1, 5, 3, 15));
    for (const date of ["2024年2月4日", "Feb 4, 2024", "02/04/2024"]) {
      expect(parsePublishedAt(date + " 00:15:00 +0800")).toBe(Date.UTC(2024, 1, 3, 16, 15));
    }
  });

  it("keeps parsing RFC feed dates and rejects unrelated version-like text", () => {
    expect(parsePublishedAt("Sun, 04 Feb 2024 17:23:27 -0600")).toBe(Date.UTC(2024, 1, 4, 23, 23, 27));
    expect(parsePublishedAt("Sun, 04 Feb 2024 17:23:27 -0600 (CST)")).toBe(Date.UTC(2024, 1, 4, 23, 23, 27));
    expect(parsePublishedAt("04 Feb 2024 17:23 GMT")).toBe(Date.UTC(2024, 1, 4, 17, 23));
    expect(parsePublishedAt("Sun, 04 Feb 2024 23:45:07 PST")).toBe(Date.UTC(2024, 1, 5, 7, 45, 7));
    expect(parsePublishedAt("Ubuntu 12.04")).toBeUndefined();
  });

  it.each(["2024-02-04", "2024-02-04T01:02:03", "04 Feb 2024 01:02:03", "2024年2月4日", "02/04/2024"])(
    "keeps day precision without an explicit zone (%s)", value => {
      expect(parsePublishedAt(value)).toBe(Date.UTC(2024, 1, 4));
    }
  );

  it.each(["2023-02-29T12:00:00Z", "2024-02-30", "2024-02-04T24:00Z", "2024-02-04T17:60+08:00",
    "2024-02-04T17:23:27+08:60", "2024-02-04T17:23:27+24:00", "31 Apr 2024 12:23 GMT",
    "Sun, 04 Feb 2024 17:23:61 -0600", "2024-02-04T12:3Z", "02/30/2024"])(
    "rejects invalid dates and clocks without a midnight fallback (%s)", value => {
      expect(parsePublishedAt(value)).toBeUndefined();
    }
  );

  it("parses a named list-card date even when markup concatenates the following title", () => {
    expect(parsePublishedAt("Jul 29, 2026Securing Agents Across Client Endpoints")).toBe(Date.UTC(2026, 6, 29));
  });
});
