import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import {
  GeneralIcon, LinksIcon, UsersIcon, AIIcon, ImageQualityIcon, VideoQualityIcon,
  EmailIcon, BellIcon, GoogleGrayIcon, AnalyticsIcon, LoggingIcon,
} from '../../../icons';
import { useConfig } from '../utils/configHelpers';
import './SettingsHome.css';

export default function SettingsHome() {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const { config } = useConfig();
  const sections = [
    { name: 'general', path: 'general', Icon: GeneralIcon },
    { name: 'links', path: 'links', Icon: LinksIcon },
    { name: 'users', path: 'users', Icon: UsersIcon },
    { name: 'imageQuality', path: 'image-quality', Icon: ImageQualityIcon },
    { name: 'videoQuality', path: 'video-quality', Icon: VideoQualityIcon },
    { name: 'openai', path: 'openai', Icon: AIIcon, enabled: !!config?.openai?.apiKey },
    { name: 'email', path: 'email', Icon: EmailIcon, enabled: !!config?.email?.enabled },
    { name: 'pushNotifications', path: 'push-notifications', Icon: BellIcon, enabled: !!config?.pushNotifications?.enabled },
    { name: 'googleOAuth', path: 'google-oauth', Icon: GoogleGrayIcon, enabled: !!config?.environment.auth?.google?.enabled },
    { name: 'analytics', path: 'analytics', Icon: AnalyticsIcon,
      enabled: !!(config?.analytics?.scriptPath?.trim() || config?.analytics?.openobserve?.enabled) },
    { name: 'logging', path: 'logging', Icon: LoggingIcon },
  ];
  const term = query.trim().toLocaleLowerCase();
  const matches = sections.filter(({ name, path }) =>
    [path, t(`settings.${name}.title`), t(`settings.${name}.description`), t(`settings.${name}.pageDescription`)]
      .some(text => text.toLocaleLowerCase().includes(term)),
  );

  return (
    <div className="settings-home">
      <div className="settings-home-header">
        <div>
          <h2>{t('adminPortal.settings')}</h2>
          <p>{t('settings.home.description')}</p>
        </div>
        <input type="search" className="branding-input" value={query} aria-label={t('common.search')}
          placeholder={t('common.search')} onChange={event => setQuery(event.target.value)} />
      </div>
      <nav className="settings-grid" aria-label={t('adminPortal.settings')}>
        {matches.map(({ name, path, Icon, enabled }) => (
          <Link className="settings-card" key={name} to={`/admin/settings/${path}`}>
            <span className="settings-card-icon" aria-hidden="true"><Icon width={26} height={26} /></span>
            <span className="settings-card-copy">
              <span className="settings-card-title">
                {t(`settings.${name}.title`)}
                {config && enabled !== undefined && (
                  <span className="settings-card-state">{t(enabled ? 'common.enabled' : 'common.disabled')}</span>
                )}
              </span>
              <span className="settings-card-description">{t(`settings.${name}.description`)}</span>
            </span>
          </Link>
        ))}
      </nav>
      {!matches.length && (
        <p role="status">{t('settings.noMatches', 'No matching settings.')} <button type="button"
          className="btn-secondary" onClick={() => setQuery('')}>{t('common.back')}</button></p>
      )}
    </div>
  );
}
