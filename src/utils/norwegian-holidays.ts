/**
 * Norway's public holidays, and the three eves when most places keep other
 * hours than on an ordinary weekday (24 December, 31 December and Easter
 * Saturday). A weekly timetable («Friday 08:00–16:00») says nothing about
 * these days, so nothing may be claimed from it on them (A2A dev-request
 * 2026-12-25-finn-tannlege-porselen-ny-nettside, Daniel 2026-12-25). Read by
 * openingStatusAt() and weekdayOfTodaysHours() in opening-hours.ts.
 */

const OSLO_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Oslo", year: "numeric", month: "2-digit", day: "2-digit" });

/** New Year's Day, Labour Day, Constitution Day, Christmas Eve, Christmas Day, Boxing Day, New Year's Eve. */
const FIXED: ReadonlySet<string> = new Set(["01-01", "05-01", "05-17", "12-24", "12-25", "12-26", "12-31"]);

/**
 * Days from Easter Sunday: Maundy Thursday, Good Friday, Easter Saturday,
 * Easter Sunday, Easter Monday, Ascension Day, Whit Sunday, Whit Monday.
 */
const FROM_EASTER: ReadonlySet<number> = new Set([-3, -2, -1, 0, 1, 39, 49, 50]);

/** Easter Sunday of the Gregorian calendar, as UTC midnight (Meeus/Jones/Butcher). */
function easterSunday(year: number): number {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return Date.UTC(year, Math.floor(n / 31) - 1, (n % 31) + 1);
}

/** Whether the date in Norway (Europe/Oslo) at `at` is one of the days above. */
export function isNorwegianHolidayOrEve(at: Date): boolean {
  const date = OSLO_DATE.format(at);
  if (FIXED.has(date.slice(5))) return true;
  const midnight = Date.parse(`${date}T00:00:00Z`);
  return FROM_EASTER.has(Math.round((midnight - easterSunday(Number(date.slice(0, 4)))) / 86_400_000));
}
