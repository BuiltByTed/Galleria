import { formatLocalDate } from '../../../utils/metricsHelpers';
import type { HourlyPageviewData, TimeSeriesData } from './types';

const HOUR = 3_600_000;

export function dailyVisitors(hits: TimeSeriesData[], days: number, now = new Date()): TimeSeriesData[] {
  if (!hits.length) return [];
  const counts = new Map(hits.map(hit => [hit.date.slice(0, 10), hit.count]));
  // The rolling window includes partial days at both ends.
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - days);
  const series = [];
  while (day <= now) {
    const date = formatLocalDate(day);
    series.push({ date, count: counts.get(date) ?? 0 });
    day.setDate(day.getDate() + 1);
  }
  return series;
}

export function hourlyPageviews(
  hits: { hour_local: string; pageviews: number }[], days: number, now = new Date(),
): HourlyPageviewData[] {
  if (!hits.length) return [];
  // The API has already converted local hour buckets to UTC timestamps. Index
  // once so a full year of roughly 8,760 buckets stays linear in cost.
  const views = new Map(hits.map(hit => [Date.parse(hit.hour_local), hit.pageviews]));
  const offset = -now.getTimezoneOffset() * 60_000;
  const end = Math.floor((now.getTime() + offset) / HOUR) * HOUR - offset;
  const series = [];
  for (let hour = end - days * 24 * HOUR; hour <= end; hour += HOUR) {
    series.push({ hour: new Date(hour).toISOString(), pageviews: views.get(hour) ?? 0 });
  }
  return series;
}
