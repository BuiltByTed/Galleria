import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyticsTimeRange,
  metricsRange,
  OPENOBSERVE_TIMESTAMP_SQL,
  timestampAnalyticsEvent,
} from './analytics-timestamp.js';

test('ingested analytics timestamps match the metrics query microsecond contract', () => {
  const occurredAt = '2026-07-29T12:00:00.000Z';
  const occurredAtMilliseconds = Date.parse(occurredAt);
  const queryEndMilliseconds = occurredAtMilliseconds + 5_000;

  const event = timestampAnalyticsEvent(
    { event_type: 'pageview', timestamp: occurredAt },
    queryEndMilliseconds,
  );
  const { startTime, endTime } = analyticsTimeRange(30, queryEndMilliseconds);

  assert.equal(event._timestamp, occurredAtMilliseconds * 1_000);
  assert.ok(event._timestamp >= startTime);
  assert.ok(event._timestamp <= endTime);
  assert.equal(OPENOBSERVE_TIMESTAMP_SQL, 'to_timestamp_micros(_timestamp)');
});

test('ingestion uses a microsecond fallback for events without a valid occurrence time', () => {
  const ingestionMilliseconds = Date.parse('2026-07-29T12:00:05.000Z');

  const event = timestampAnalyticsEvent(
    { event_type: 'pageview', timestamp: 'invalid' },
    ingestionMilliseconds,
  );

  assert.equal(event._timestamp, ingestionMilliseconds * 1_000);
});

test('far-future client clocks do not move events outside the dashboard window', () => {
  const now = Date.parse('2026-07-29T12:00:00.000Z');
  const event = timestampAnalyticsEvent({ timestamp: '2126-07-29T12:00:00.000Z' }, now);
  assert.equal(event._timestamp, now * 1_000);
  assert.equal(event.timestamp, new Date(now).toISOString());
});

test('metrics accepts partial-hour timezones and rejects malformed or unbounded ranges', () => {
  assert.equal(metricsRange()?.days, 30);
  assert.equal(metricsRange('365', '5.75')?.toLocal, "+ INTERVAL '345' MINUTE");
  assert.equal(metricsRange('30', '-3.5')?.toUtc, "+ INTERVAL '210' MINUTE");
  for (const days of ['0', '366', '7days', '1.5', '-2', ['1', '2']]) assert.equal(metricsRange(days), null);
  for (const offset of ['15', '-15', '5 hours', 'NaN', ['1']]) assert.equal(metricsRange('7', offset), null);
});
