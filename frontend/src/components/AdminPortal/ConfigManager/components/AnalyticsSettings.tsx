import { useTranslation } from 'react-i18next';
import { PasswordInput } from '../../PasswordInput';
import type { AnalyticsConfig } from '../types';
import { Toggle } from './Toggle';

interface AnalyticsSettingsProps {
  analytics: AnalyticsConfig;
  onChange: (value: AnalyticsConfig) => void;
}

export default function AnalyticsSettings({ analytics, onChange }: AnalyticsSettingsProps) {
  const { t } = useTranslation();
  const { openobserve } = analytics;
  const update = (patch: Partial<AnalyticsConfig['openobserve']>) =>
    onChange({ ...analytics, openobserve: { ...openobserve, ...patch } });

  return (
    <div className="config-grid-inner">
      <div className="branding-group">
        <Toggle checked={openobserve.enabled} label={t('analyticsSettings.enableOpenObserve')}
          onChange={() => update({ enabled: !openobserve.enabled })} />
      </div>
      <div className="branding-group">
        <label htmlFor="analytics-path" className="branding-label">{t('analyticsSettings.scriptPath')}</label>
        <input id="analytics-path" className="branding-input" value={analytics.scriptPath}
          onChange={event => onChange({ ...analytics, scriptPath: event.target.value })}
          placeholder={t('analyticsSettings.scriptPathPlaceholder')} />
      </div>
      {openobserve.enabled && (
        <>
          <div className="branding-group">
            <label htmlFor="observe-endpoint" className="branding-label">{t('analyticsSettings.openObserveEndpoint')}</label>
            <input type="url" required pattern="https?://.+" id="observe-endpoint" className="branding-input" value={openobserve.endpoint}
              onChange={event => update({ endpoint: event.target.value })}
              placeholder={t('analyticsSettings.endpointPlaceholder')} />
          </div>
          {(['organization', 'stream', 'username'] as const).map(field => (
            <div className="branding-group" key={field}>
              <label htmlFor={`observe-${field}`} className="branding-label">{t(`analyticsSettings.${field}`)}</label>
              <input id={`observe-${field}`} className="branding-input" value={openobserve[field]}
                required={field !== 'username'}
                autoComplete="off" onChange={event => update({ [field]: event.target.value })} />
            </div>
          ))}
          <div className="branding-group">
            <label htmlFor="observe-password" className="branding-label">{t('analyticsSettings.password')}</label>
            <PasswordInput id="observe-password" autoComplete="new-password" value={openobserve.password}
              onChange={event => update({ password: event.target.value })} />
          </div>
          <div className="branding-group">
            <label htmlFor="observe-service-token" className="branding-label">
              {t('analyticsSettings.serviceToken', 'Service token')}
            </label>
            <PasswordInput id="observe-service-token" autoComplete="new-password" value={openobserve.serviceToken ?? ''}
              onChange={event => update({ serviceToken: event.target.value })} />
            <p className="branding-description">
              {t('analyticsSettings.serviceTokenHint', 'Optional. If present, this token is used instead of the username and password.')}
            </p>
          </div>
        </>
      )}
    </div>
  );
}
