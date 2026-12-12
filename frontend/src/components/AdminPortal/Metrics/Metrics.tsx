import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../../config';
import { fetchWithRateLimitCheck } from '../../../utils/fetchWrapper';
import { formatDateFromMicroseconds } from '../../../utils/metricsHelpers';
import { error as logError } from '../../../utils/logger';
import VisitorMap from './VisitorMap';
import VisitorsChart from './VisitorsChart';
import PageviewsChart from './PageviewsChart';
import PicturesTable from './PicturesTable';
import PagesTable from './PagesTable';
import ReferrersTable from './ReferrersTable';
import EventTypesTable from './EventTypesTable';
import StatsCards from './StatsCards';
import { dailyVisitors, hourlyPageviews } from './series';
import type { Stats, TimeSeriesData, VisitorLocation } from './types';
import './Metrics.css';

// Each panel has an independent failure state. A failed request is never
// rendered as zero activity or as data from a previous time range.
function useMetric<T, U>(path: string, days: number, parse: (data: T, days: number) => U) {
  const [data, setData] = useState<U | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const offset = -new Date().getTimezoneOffset() / 60;
    const load = async () => {
      const res = await fetchWithRateLimitCheck(
        `${API_URL}/api/metrics/${path}?days=${days}&timezoneOffset=${offset}`,
        { cache: 'no-store', signal }
      );
      if (!res.ok) throw new Error(`Metrics request failed (${res.status})`);
      const result = await res.json();
      if (!signal.aborted) setData(parse(result, days));
    };
    load().catch(error => {
      if (signal.aborted) return;
      logError(`Failed to load ${path}`, error);
      setFailed(true);
    });
    return () => controller.abort();
  }, [path, days, parse]);
  return { data, failed };
}

function parseStats(stats: Stats) {
  if (!stats.timeRange) throw new Error('Incomplete statistics');
  return stats;
}

function parseVisitors({ hits }: { hits: TimeSeriesData[] }, days: number) {
  return dailyVisitors(hits, days);
}

function parseViews({ hits }: { hits: Parameters<typeof hourlyPageviews>[0] }, days: number) {
  return hourlyPageviews(hits, days);
}

function parseLocations({ locations }: { locations: VisitorLocation[] }) {
  return locations.filter(location =>
    Number.isFinite(location.latitude) && Math.abs(location.latitude) <= 90 &&
    Number.isFinite(location.longitude) && Math.abs(location.longitude) <= 180
  );
}

export default function Metrics() {
  const { t } = useTranslation();
  const [days, setDays] = useState(30);
  const [retry, setRetry] = useState(0);
  return (
    <section className="admin-section metrics-container">
      <div className="metrics-header-wrapper">
        <div className="metrics-header-content">
          <h2>{t('metrics.title')}</h2>
          <p className="section-description">{t('metrics.description')}</p>
        </div>
        <div className="metrics-time-range">
          <label htmlFor="metrics-days">{t('metrics.timeRange')}</label>
          <select
            id="metrics-days"
            className="time-range-select"
            value={days}
            onChange={event => setDays(Number(event.target.value))}
          >
            <option value="7">{t('metrics.last7Days')}</option>
            <option value="30">{t('metrics.last30Days')}</option>
            <option value="90">{t('metrics.last90Days')}</option>
            <option value="365">{t('metrics.lastYear')}</option>
          </select>
        </div>
      </div>
      <Dashboard key={`${days}-${retry}`} days={days} retry={() => setRetry(value => value + 1)} />
    </section>
  );
}

function Dashboard({ days, retry }: { days: number; retry: () => void }) {
  const { t } = useTranslation();
  const secondaryColor = getComputedStyle(document.documentElement)
    .getPropertyValue('--secondary-color').trim() || '#3b82f6';
  const { data: stats, failed } = useMetric('stats', days, parseStats);
  const visitors = useMetric('visitors-over-time', days, parseVisitors);
  const views = useMetric('pageviews-by-hour', days, parseViews);
  const locations = useMetric('visitor-locations', days, parseLocations);
  const [expandedRows, setExpandedRows] = useState<Record<string, Set<number>>>({});
  const [expandedTables, setExpandedTables] = useState<Record<string, boolean>>({});

  const toggleRowExpansion = (table: string, index: number) => {
    setExpandedRows(previous => {
      const rows = new Set(previous[table]);
      if (rows.has(index)) rows.delete(index);
      else rows.add(index);
      return { ...previous, [table]: rows };
    });
  };
  const toggleTableExpansion = (table: string) => {
    setExpandedTables(previous => ({ ...previous, [table]: !previous[table] }));
  };

  const failure = (message: string) => (
    <div role="alert" className="admin-retry">
      <span>{message}</span>
      <button type="button" onClick={retry} className="btn-secondary">{t('common.retry')}</button>
    </div>
  );

  return (
    <>
      {failed ? failure(t('metrics.failedToLoad')) : <StatsCards stats={stats} />}
      <div className="metrics-section">
        <h3>{t('metrics.visitorLocations')}</h3>
        <p className="metric-description">{t('metrics.visitorLocationsDescription')}</p>
        {locations.failed ? failure(t('metrics.failedToLoadLocations')) :
          <VisitorMap locations={locations.data ?? []} loading={!locations.data} />}
      </div>
      <div className="metrics-grid">
        <div className="metrics-section">
          <h3>{t('metrics.uniqueVisitorsOverTime')}</h3>
          <p className="metric-description">{t('metrics.uniqueVisitorsOverTimeDescription')}</p>
          {visitors.failed ? failure(t('metrics.failedToLoadTimeSeries')) :
            <VisitorsChart data={visitors.data ?? []} loading={!visitors.data} secondaryColor={secondaryColor} />}
        </div>
        <div className="metrics-section">
          <h3>{t('metrics.pageviewsPerHour')}</h3>
          <p className="metric-description">{t('metrics.pageviewsPerHourDescription')}</p>
          {views.failed ? failure(t('metrics.failedToLoadHourlyPageviews')) :
            <PageviewsChart data={views.data ?? []} loading={!views.data} secondaryColor={secondaryColor} />}
        </div>
      </div>
      {!failed && <>
        {/* Tables Grid - Most Engaging Pictures and Top Pages */}
        <div className="metrics-grid">
          <div className="metrics-section">
            <h3>{t('metrics.mostEngagingPictures')}</h3>
            <p className="metric-description">
              {t('metrics.mostEngagingPicturesDescription')}
            </p>
            <PicturesTable
              pictures={stats?.topPicturesByDuration || []}
              expandedRows={expandedRows['pictures'] || new Set()}
              isExpanded={expandedTables['pictures'] || false}
              loading={!stats}
              onToggleRow={(index) => toggleRowExpansion('pictures', index)}
              onToggleTable={() => toggleTableExpansion('pictures')}
            />
          </div>

          <div className="metrics-section">
            <h3>{t('metrics.topPages')}</h3>
            <p className="metric-description">
              {t('metrics.topPagesDescription')}
            </p>
            <PagesTable
              pages={stats?.topPages || []}
              totalPageViews={stats?.pageViews || 0}
              expandedRows={expandedRows['pages'] || new Set()}
              isExpanded={expandedTables['pages'] || false}
              loading={!stats}
              onToggleRow={(index) => toggleRowExpansion('pages', index)}
              onToggleTable={() => toggleTableExpansion('pages')}
            />
          </div>
        </div>

        {/* Tables Grid - Top Referrers and Event Types */}
        <div className="metrics-grid">
          <div className="metrics-section">
            <h3>{t('metrics.topReferrers')}</h3>
            <ReferrersTable
              referrers={stats?.topReferrers || []}
              totalReferrers={stats?.pageViews || 0}
              expandedRows={expandedRows['referrers'] || new Set()}
              isExpanded={expandedTables['referrers'] || false}
              loading={!stats}
              onToggleRow={(index) => toggleRowExpansion('referrers', index)}
              onToggleTable={() => toggleTableExpansion('referrers')}
            />
          </div>

          <div className="metrics-section">
            <h3>{t('metrics.eventTypes')}</h3>
            <EventTypesTable
              events={stats?.eventTypes || []}
              expandedRows={expandedRows['events'] || new Set()}
              isExpanded={expandedTables['events'] || false}
              loading={!stats}
              onToggleRow={(index) => toggleRowExpansion('events', index)}
              onToggleTable={() => toggleTableExpansion('events')}
            />
          </div>
        </div>

      </>}
      {stats && (
        <div className="metrics-footer">
          <p>
            {t('metrics.dataFrom', { start: formatDateFromMicroseconds(stats.timeRange.start), end: formatDateFromMicroseconds(stats.timeRange.end) })}
          </p>
        </div>
      )}
    </>
  );
}
