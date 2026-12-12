import { useTranslation } from 'react-i18next';
import { UsersIcon, EyeIcon, HourglassIcon } from '../../icons';
import { formatNumber } from '../../../utils/formatters';
import { formatDurationDetailed } from '../../../utils/metricsHelpers';
import type { Stats } from './types';

export default function StatsCards({ stats }: { stats: Stats | null }) {
  const { t } = useTranslation();
  const cards = [
    { label: t('metrics.uniqueVisitors'), Icon: UsersIcon, value: formatNumber(stats?.uniqueVisitors ?? 0) },
    { label: t('metrics.pageViews'), Icon: EyeIcon, value: formatNumber(stats?.pageViews ?? 0) },
    { label: t('metrics.totalTimeViewing'), Icon: HourglassIcon, value: formatDurationDetailed(stats?.totalViewDuration ?? 0) },
  ];
  return (
    <div className="metrics-summary" aria-busy={!stats}>
      {cards.map(({ label, Icon, value }) => (
        <div className="metric-card" key={label}>
          <div className="metric-icon" aria-hidden="true"><Icon width={24} height={24} /></div>
          <div className="metric-content">
            <div className="metric-label">{label}</div>
            {stats ? <div className="metric-value">{value}</div> : <div className="skeleton-value" />}
          </div>
        </div>
      ))}
    </div>
  );
}
