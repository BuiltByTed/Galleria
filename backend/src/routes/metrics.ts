/** Administrator-only, predefined OpenObserve dashboard queries. */
import { Router, type Request, type Response } from 'express';
import { getCurrentConfig } from '../config.js';
import { httpOrigin, pagePath } from '../../../shared/analytics-event.js';
import { requireAdmin } from '../auth/middleware.js';
import { error } from '../utils/logger.js';
import { metricsRange, OPENOBSERVE_TIMESTAMP_SQL } from '../utils/analytics-timestamp.js';
import { openObserveConnection } from '../utils/openobserve.js';

const router = Router();
router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});
router.use(requireAdmin);

router.post('/query', (_req, res) => {
  res.status(403).json({ error: 'Use GET /api/metrics/stats instead.' });
});

function dashboard(req: Request, res: Response) {
  const range = metricsRange(req.query.days, req.query.timezoneOffset);
  if (!range) {
    res.status(400).json({ error: 'Expected 1–365 days and a timezone offset from -14 to +14 hours.' });
    return;
  }
  const connection = openObserveConnection(getCurrentConfig().analytics?.openobserve);
  if (!connection) {
    res.status(503).json({ error: 'Analytics not configured' });
    return;
  }
  const { baseUrl, headers, stream } = connection;
  const { startTime, endTime } = range;
  const controller = new AbortController();
  res.once('close', () => controller.abort());

  async function executeQuery(sql: string) {
    const response = await fetch(`${baseUrl}/_search`, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      body: JSON.stringify({
        query: {
          sql,
          start_time: startTime,
          end_time: endTime,
          from: 0,
          size: 10_000,
          sql_mode: 'full',
        }
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`OpenObserve returned status ${response.status}`);
    }
    return await response.json();
  }
  return { ...range, stream, executeQuery };
}

router.get('/visitors-over-time', async (req, res) => {
  const query = dashboard(req, res);
  if (!query) return;
  const { stream, startTime, endTime, toLocal, executeQuery } = query;
  try {
    const data = await executeQuery(`
      WITH normalized AS (
        SELECT
          date_trunc('day', ${OPENOBSERVE_TIMESTAMP_SQL} ${toLocal}) AS day_local,
          replace(trim(split_part(client_ip, ',', 1)), '::ffff:', '') AS ip
        FROM "${stream}"
        WHERE client_ip IS NOT NULL
          AND client_ip <> ''
          AND client_ip <> '-'
          AND _timestamp >= ${startTime}
          AND _timestamp <= ${endTime}
      )
      SELECT
        day_local AS date,
        COUNT(DISTINCT ip) AS count
      FROM normalized
      GROUP BY day_local
      ORDER BY day_local ASC
    `);
    res.json({ hits: data.hits || [] });
  } catch {
    error('Visitors over time query failed');
    res.status(500).json({ error: 'Failed to retrieve time series data.' });
  }
});

router.get('/visitor-locations', async (req, res) => {
  const query = dashboard(req, res);
  if (!query) return;
  const { stream, startTime, endTime, executeQuery } = query;
  try {
    const data = await executeQuery(`
      SELECT
        geo_latitude as latitude,
        geo_longitude as longitude,
        MAX(geo_city) as city,
        MAX(geo_region) as region,
        MAX(geo_country_name) as country,
        COUNT(*) as visit_count,
        COUNT(DISTINCT client_ip) as unique_visitors
      FROM "${stream}"
      WHERE geo_latitude IS NOT NULL
        AND geo_longitude IS NOT NULL
        AND geo_city IS NOT NULL
        AND geo_city != ''
        AND _timestamp >= ${startTime}
        AND _timestamp <= ${endTime}
      GROUP BY geo_latitude, geo_longitude
      ORDER BY visit_count DESC
      LIMIT 1000
    `);
    res.json({ locations: data.hits || [] });
  } catch {
    error('Visitor locations query failed');
    res.status(500).json({ error: 'Failed to retrieve location data.' });
  }
});

router.get('/pageviews-by-hour', async (req, res) => {
  const query = dashboard(req, res);
  if (!query) return;
  const { stream, startTime, endTime, toLocal, toUtc, executeQuery } = query;
  try {
    // Bucket by local wall-clock hour, then convert back to the actual instant
    // used by the browser chart. Do not shift the timezone a second time there.
    const data = await executeQuery(`
      SELECT
        date_trunc('hour', ${OPENOBSERVE_TIMESTAMP_SQL} ${toLocal}) ${toUtc} AS hour_local,
        COUNT(*) AS pageviews
      FROM "${stream}"
      WHERE event_type = 'pageview'
        AND _timestamp >= ${startTime}
        AND _timestamp <= ${endTime}
      GROUP BY hour_local
      ORDER BY hour_local ASC
    `);
    const hits = (data.hits || []).map((row: { hour_local: string }) => {
      const hour = row.hour_local;
      return typeof hour === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(hour)
        ? { ...row, hour_local: hour.replace(' ', 'T') + 'Z' }
        : row;
    });
    res.json({ hits, took: data.took });
  } catch {
    error('Hourly pageviews query failed');
    res.status(500).json({ error: 'Failed to retrieve hourly pageviews.' });
  }
});

// Older bundles stored full URLs. Keep historical credentials out of the
// dashboard response too, and combine counts after normalizing the labels.
function topEntries(rows: Record<string, unknown>[], field: 'page_path' | 'referrer') {
  const totals = new Map<string, number>();
  const count = field === 'page_path' ? 'views' : 'count';
  for (const row of rows) {
    const label = field === 'page_path' ? pagePath(row[field]) : httpOrigin(row[field]) || 'direct';
    totals.set(label, (totals.get(label) || 0) + (Number(row[count]) || 0));
  }
  return [...totals].sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([label, total]) => ({ [field]: label, [count]: total }));
}

router.get('/stats', async (req, res) => {
  const query = dashboard(req, res);
  if (!query) return;
  const { stream, startTime, endTime, days, executeQuery } = query;
  try {
    // Execute multiple queries in parallel
    const [
      uniqueVisitorsResult,
      pageViewsResult,
      topPagesResult,
      topReferrersResult,
      eventTypesResult,
      totalViewDurationResult,
      topPicturesByDurationResult
    ] = await Promise.all([
      // Unique visitors (by IP)
      executeQuery(`SELECT COUNT(DISTINCT client_ip) as unique_visitors FROM "${stream}" WHERE _timestamp >= ${startTime} AND _timestamp <= ${endTime}`),

      // Total page views
      executeQuery(`SELECT COUNT(*) as page_views FROM "${stream}" WHERE event_type = 'pageview' AND _timestamp >= ${startTime} AND _timestamp <= ${endTime}`),

      // Top pages
      executeQuery(`SELECT page_path, COUNT(*) as views FROM "${stream}" WHERE event_type = 'pageview' AND _timestamp >= ${startTime} AND _timestamp <= ${endTime} GROUP BY page_path ORDER BY views DESC LIMIT 1000`),

      // Top referrers
      executeQuery(`SELECT referrer, COUNT(*) as count FROM "${stream}" WHERE event_type = 'pageview' AND _timestamp >= ${startTime} AND _timestamp <= ${endTime} GROUP BY referrer ORDER BY count DESC LIMIT 1000`),

      // Event types distribution
      executeQuery(`SELECT event_type, COUNT(*) as count FROM "${stream}" WHERE _timestamp >= ${startTime} AND _timestamp <= ${endTime} GROUP BY event_type ORDER BY count DESC`),

      // Total view duration (in milliseconds) - sum all events with view_duration_ms
      executeQuery(`SELECT SUM(view_duration_ms) as total_duration FROM "${stream}" WHERE view_duration_ms IS NOT NULL AND _timestamp >= ${startTime} AND _timestamp <= ${endTime}`),

      // Top pictures by total view duration - aggregate by photo_id
      executeQuery(`SELECT photo_id, SUM(view_duration_ms) as total_duration, AVG(view_duration_ms) as avg_duration, COUNT(*) as views FROM "${stream}" WHERE view_duration_ms IS NOT NULL AND photo_id IS NOT NULL AND _timestamp >= ${startTime} AND _timestamp <= ${endTime} GROUP BY photo_id ORDER BY total_duration DESC LIMIT 10`)
    ]);

    // Extract results
    const stats = {
      uniqueVisitors: uniqueVisitorsResult.hits?.[0]?.unique_visitors || 0,
      pageViews: pageViewsResult.hits?.[0]?.page_views || 0,
      topPages: topEntries(topPagesResult.hits || [], 'page_path'),
      topReferrers: topEntries(topReferrersResult.hits || [], 'referrer'),
      eventTypes: eventTypesResult.hits || [],
      totalViewDuration: totalViewDurationResult.hits?.[0]?.total_duration || 0,
      topPicturesByDuration: topPicturesByDurationResult.hits || [],
      stream,
      timeRange: {
        start: startTime,
        end: endTime,
        days
      }
    };

    res.json(stats);
  } catch {
    error('Metrics stats query failed');
    res.status(500).json({ error: 'Failed to retrieve metrics.' });
  }
});

export default router;
