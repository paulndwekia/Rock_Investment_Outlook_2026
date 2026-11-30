export function observationAgeDays(observedAt: string | null | undefined, now: Date = new Date()): number | null {
  if (!observedAt || !Number.isFinite(now.getTime())) return null;

  const observed = new Date(observedAt);
  if (!Number.isFinite(observed.getTime())) return null;

  const utcDay = (date: Date) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return Math.floor((utcDay(now) - utcDay(observed)) / 86_400_000);
}
