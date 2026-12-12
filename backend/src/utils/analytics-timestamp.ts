declare const epochMicrosecondsBrand: unique symbol;

export type EpochMicroseconds = number & {
  readonly [epochMicrosecondsBrand]: 'EpochMicroseconds';
};

export const OPENOBSERVE_TIMESTAMP_SQL = 'to_timestamp_micros(_timestamp)';

const MICROSECONDS_PER_MILLISECOND = 1_000;
const MICROSECONDS_PER_DAY = 24 * 60 * 60 * 1_000 * MICROSECONDS_PER_MILLISECOND;

export interface AnalyticsTimeRange {
  startTime: EpochMicroseconds;
  endTime: EpochMicroseconds;
}

export function millisecondsToMicroseconds(epochMilliseconds: number): EpochMicroseconds {
  return (epochMilliseconds * MICROSECONDS_PER_MILLISECOND) as EpochMicroseconds;
}

export function timestampAnalyticsEvent(
  event: unknown,
  fallbackEpochMilliseconds = Date.now(),
): Record<string, unknown> & { _timestamp: EpochMicroseconds } {
  const normalizedEvent =
    event !== null && typeof event === 'object' && !Array.isArray(event)
      ? event as Record<string, unknown>
      : {};
  const parsedTimestamp =
    typeof normalizedEvent.timestamp === 'string'
      ? Date.parse(normalizedEvent.timestamp)
      : Number.NaN;
  // Accept normal browser clock drift without allowing stale or far-future
  // events to distort dashboard time ranges.
  const epochMilliseconds = Math.abs(parsedTimestamp - fallbackEpochMilliseconds) <= 300_000
    ? parsedTimestamp
    : fallbackEpochMilliseconds;

  return {
    ...normalizedEvent,
    timestamp: new Date(epochMilliseconds).toISOString(),
    _timestamp: millisecondsToMicroseconds(epochMilliseconds),
  };
}

export function analyticsTimeRange(
  days: number,
  endEpochMilliseconds = Date.now(),
): AnalyticsTimeRange {
  const endTime = millisecondsToMicroseconds(endEpochMilliseconds);
  const startTime = (endTime - days * MICROSECONDS_PER_DAY) as EpochMicroseconds;

  return { startTime, endTime };
}

export function metricsRange(days: unknown = '30', offset: unknown = '0') {
  if (typeof days !== 'string' || !/^\d{1,3}$/.test(days) || Number(days) < 1 || Number(days) > 365) return null;
  if (typeof offset !== 'string' || !/^[+-]?\d{1,2}(?:\.\d{1,2})?$/.test(offset) || Math.abs(Number(offset)) > 14) return null;
  // Offsets such as +05:45 and -03:30 need minute precision.
  const minutes = Math.round(Number(offset) * 60);
  const interval = `INTERVAL '${Math.abs(minutes)}' MINUTE`;
  return {
    days: Number(days),
    toLocal: `${minutes >= 0 ? '+' : '-'} ${interval}`,
    toUtc: `${minutes >= 0 ? '-' : '+'} ${interval}`,
    ...analyticsTimeRange(Number(days)),
  };
}
