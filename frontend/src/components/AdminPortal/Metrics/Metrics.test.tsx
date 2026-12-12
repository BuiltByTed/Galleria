import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Metrics from './Metrics';
import PicturesTable from './PicturesTable';
import { dailyVisitors, hourlyPageviews } from './series';

vi.mock('../../../config', () => ({ API_URL: '' }));
vi.mock('../../../utils/logger', () => ({ error: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('./VisitorMap', () => ({ default: () => null }));
vi.mock('./VisitorsChart', () => ({ default: () => null }));
vi.mock('./PageviewsChart', () => ({ default: () => null }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('matches daily counts against local calendar dates and fills missing days', () => {
  const rows = dailyVisitors([
    { date: '2026-02-01 00:00:00', count: 2 },
    { date: '2026-02-03T00:00:00', count: 4 },
  ], 2, new Date(2026, 1, 3, 14));
  expect(rows.map(row => row.count)).toEqual([2, 0, 4]);
});

it('fills a rolling year of hourly totals, including both partial hours, without timezone shifts', () => {
  const now = new Date(2026, 1, 3, 14);
  const rows = hourlyPageviews([{ hour_local: now.toISOString(), pageviews: 42 }], 365, now);
  expect(rows).toHaveLength(365 * 24 + 1);
  expect(rows[rows.length - 1]).toEqual({ hour: now.toISOString(), pageviews: 42 });
  expect(rows.filter(row => row.pageviews !== 0)).toHaveLength(1);
});

it('encodes picture IDs without changing album case and skips invalid paths', () => {
  render(<PicturesTable
    pictures={['japan/Blue #2?.jpg', '../invalid.jpg', 'broken'].map(photo_id => ({
      photo_id, total_duration: 1600, avg_duration: 800, views: 2,
    }))}
    expandedRows={new Set([0, 1, 2])}
    isExpanded={false}
    onToggleRow={vi.fn()}
    onToggleTable={vi.fn()}
  />);
  expect(screen.getAllByRole('link')).toHaveLength(1);
  expect(screen.getByRole('link').getAttribute('href')).toBe('/album/japan?photo=Blue%20%232%3F.jpg');
  expect(screen.getByRole('img').getAttribute('src')).toBe('/optimized/thumbnail/japan/Blue%20%232%3F.jpg');
  fireEvent.error(screen.getByRole('img'));
  expect(screen.getByRole('link').getAttribute('href')).toBe('/album/Japan?photo=Blue%20%232%3F.jpg');
});

it('cancels stale dashboard requests and distinguishes load errors from zero activity', async () => {
  const fetch = vi.fn(async (path: string, options: RequestInit) => {
    if (path.includes('days=30')) {
      return new Promise<Response>((_, reject) => options.signal?.addEventListener('abort', () => reject(new Error('Abort'))));
    }
    if (path.includes('/pageviews-by-hour')) return new Response(null, { status: 503 });
    if (path.includes('/stats')) return Response.json({
      pageViews: 50, uniqueVisitors: 30, topReferrers: [{ referrer: 'https://example.com', count: 2 }],
      timeRange: { start: 1, end: 2 },
    });
    return Response.json({ locations: [], hits: [] });
  });
  vi.stubGlobal('fetch', fetch);
  render(<Metrics />);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '7' } });
  await screen.findByText('metrics.failedToLoadHourlyPageviews');
  await waitFor(() => expect(screen.getByText('4.0%')).toBeTruthy());
  expect(fetch.mock.calls.slice(0, 4).every(([, options]) => options.signal?.aborted)).toBe(true);
});
