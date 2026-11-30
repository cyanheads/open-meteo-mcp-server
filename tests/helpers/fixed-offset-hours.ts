/**
 * @fileoverview `count` consecutive hourly wall-clock strings from `from`, stepped in UTC:
 * the shape Open-Meteo renders a response at one fixed `utc_offset_seconds`, with no
 * repeated or skipped hour across a daylight-saving change.
 * @module tests/helpers/fixed-offset-hours
 */

/** `from` is `YYYY-MM-DDTHH:MM`; each result has the same shape. */
export const fixedOffsetHours = (count: number, from: string): string[] => {
  const start = Date.parse(`${from}:00Z`);
  return Array.from({ length: count }, (_, i) =>
    new Date(start + i * 3_600_000).toISOString().slice(0, 16),
  );
};
