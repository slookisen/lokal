// Dates on which the scheduled outreach jobs send nothing (Daniel, live 2026-12-22:
// no outreach 24–26 December on any platform). Europe/Oslo calendar days, inclusive.
// The guard sits in the two scheduling functions only, so sending resumes by itself
// on the 27th. Manual admin runs are not held. Add a range here for another period.
export const OUTREACH_BLACKOUT_RANGES: ReadonlyArray<{ from: string; to: string }> = [
  { from: "2026-12-24", to: "2026-12-26" },
];

export function isOutreachBlackout(now: Date): boolean {
  const osloDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo" }).format(now);
  return OUTREACH_BLACKOUT_RANGES.some((r) => osloDay >= r.from && osloDay <= r.to);
}
