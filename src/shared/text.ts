export function compactText(value?: string, max = 500): string | undefined {
  if (!value) return undefined;
  const clean = value.replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function parsePublishedAt(value?: string): number | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  // An ISO timestamp continues with `T`, which is also a word character, so a
  // trailing word boundary would reject values such as `2026-08-16T12:00:00Z`.
  // Accept only a date on its own or a date followed by the normal timestamp
  // separator; this keeps unrelated strings from being treated as dates.
  const isoDate = text.match(/\b(20\d{2})[./-](\d{1,2})[./-](\d{1,2})(?=$|[Tt\s])/);
  if (isoDate) return withClock(isoDate, dateAtUtc(isoDate[1], isoDate[2], isoDate[3]));

  const chineseDate = text.match(/(20\d{2})年(\d{1,2})月(\d{1,2})(?!\d)日?/);
  if (chineseDate) {
    const [, year, month, day] = chineseDate;
    return withClock(chineseDate, dateAtUtc(year, month, day));
  }

  // List cards often concatenate their date and title in separate inline
  // elements (for example `Jul 29, 2026Research note`). A named month plus a
  // four-digit year is unambiguous enough to accept as long as it is not
  // followed by another digit; a word boundary would incorrectly reject it.
  const namedDayFirst = text.match(/\b(\d{1,2})\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s*,?\s*(20\d{2})(?!\d)/i);
  if (namedDayFirst) return withClock(namedDayFirst, dateAtUtc(namedDayFirst[3], monthNumber(namedDayFirst[2]), namedDayFirst[1]));

  const namedMonthFirst = text.match(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s*,?\s*(20\d{2})(?!\d)/i);
  if (namedMonthFirst) return withClock(namedMonthFirst, dateAtUtc(namedMonthFirst[3], monthNumber(namedMonthFirst[1]), namedMonthFirst[2]));

  // Keep the existing month/day/year convention without using the host timezone.
  const numericDate = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](20\d{2})(?=$|\s)/);
  if (numericDate) return withClock(numericDate, dateAtUtc(numericDate[3], numericDate[1], numericDate[2]));
  return undefined;
}

// Validate the publisher's calendar day before applying an offset. Date.parse
// can otherwise roll an impossible date into the following month. A valid
// clock without a zone still supplies a day, never a machine-local instant.
function withClock(date: RegExpMatchArray, day: number | undefined): number | undefined {
  if (day === undefined) return;
  // RFC dates can append a zone comment to a numeric offset. The offset wins.
  const suffix = date.input!.slice(date.index! + date[0].length).replace(/([+-]\d{2}:?\d{2})\s*\([A-Za-z]{1,8}\)$/, "$1");
  if (!/^(?:T\d| \d+:)/i.test(suffix)) return day;
  const clock = suffix.match(/^[T ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d+))?)?(?: ?(Z|UTC?|GMT|[ECMP][SD]T|[+-](?:[01]\d|2[0-3]):?[0-5]\d))?$/i);
  if (!clock) return;
  const [, hour, minute, second = "0", fraction = "", zone] = clock;
  if (!zone) return day;
  const offset = zone.replace(":", "").toUpperCase();
  const minutes = /^[+-]/.test(offset)
    ? (offset[0] === "-" ? -1 : 1) * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(3)))
    : rfcZoneHours[offset] * 60;
  return day + (Number(hour) * 60 + Number(minute) - minutes) * 60_000
    + Number(second) * 1000 + Number(fraction.slice(0, 3).padEnd(3, "0"));
}

const rfcZoneHours: Record<string, number> = {
  Z: 0, UT: 0, UTC: 0, GMT: 0, EST: -5, EDT: -4, CST: -6, CDT: -5, MST: -7, MDT: -6, PST: -8, PDT: -7
};

function monthNumber(value: string): number {
  const month = value.slice(0, 3).toLowerCase();
  return ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(month) + 1;
}

function dateAtUtc(year: string, month: string | number, day: string): number | undefined {
  const numericYear = Number(year);
  const numericMonth = Number(month);
  const numericDay = Number(day);
  if (numericMonth < 1 || numericMonth > 12 || numericDay < 1 || numericDay > 31) return undefined;
  const parsed = Date.UTC(numericYear, numericMonth - 1, numericDay);
  const date = new Date(parsed);
  return date.getUTCFullYear() === numericYear && date.getUTCMonth() === numericMonth - 1 && date.getUTCDate() === numericDay ? parsed : undefined;
}
