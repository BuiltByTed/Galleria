import { useTranslation } from 'react-i18next';
import { useConfig, useConfigSave } from '../utils/configHelpers';
import { ConfigLoading } from '../components/SettingsForm';
import Breadcrumbs from '../components/Breadcrumbs';
import CustomDropdown from '../components/CustomDropdown';
import type { SectionProps } from '../types';
import { trackConfigSettingsSaved } from '../../../../utils/analytics';
import './LoggingPage.css';

export default function LoggingPage({ setMessage }: SectionProps) {
  const { t } = useTranslation();
  const { config, setConfig, loadFailed, retry } = useConfig();
  const { save, saving } = useConfigSave(setMessage);

  if (!config) return <ConfigLoading loadFailed={loadFailed} retry={retry} />;

  const handleLogLevelChange = async (level: string) => {
    const previous = config.environment.logging;
    setConfig({ ...config, environment: { ...config.environment, logging: { ...previous, level } } });
    if (await save({ environment: { logging: { level } } }, t('settings.logging.title'))) {
      trackConfigSettingsSaved('Logging');
    } else {
      setConfig(config);
    }
  };

  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <h2 className="settings-page-title">{t('settings.logging.title')}</h2>
        <p className="settings-page-description">
          {t('settings.logging.pageDescription')}
        </p>
      </div>

      <Breadcrumbs section={t('settings.logging.title')} />

      <div className="settings-section">
        <div className="logging-grid">
          <div>
            <label
              className="branding-label" htmlFor="logging-level"
              style={{ display: 'block', marginBottom: '0.5rem' }}
            >
              {t('advancedSettings.logLevel')}
            </label>
            <CustomDropdown
              id="logging-level" disabled={saving}
              value={config?.environment?.logging?.level || 'error'}
              options={[
                {
                  value: 'silent',
                  label: t('advancedSettings.logLevelSilent'),
                  emoji: '🔇',
                },
                {
                  value: 'error',
                  label: t('advancedSettings.logLevelError'),
                  emoji: '❌',
                },
                {
                  value: 'warn',
                  label: t('advancedSettings.logLevelWarn'),
                  emoji: '⚠️',
                },
                {
                  value: 'info',
                  label: t('advancedSettings.logLevelInfo'),
                  emoji: 'ℹ️',
                },
                {
                  value: 'debug',
                  label: t('advancedSettings.logLevelDebug'),
                  emoji: '🐛',
                },
                {
                  value: 'verbose',
                  label: t('advancedSettings.logLevelVerbose'),
                  emoji: '📝',
                },
                {
                  value: 'trace',
                  label: t('advancedSettings.logLevelTrace'),
                  emoji: '🔍',
                },
              ]}
              onChange={handleLogLevelChange}
            />
            <p
              style={{
                fontSize: '0.85rem',
                color: '#888',
                marginTop: '0.5rem',
                lineHeight: '1.4',
              }}
            >
              {t('advancedSettings.logLevelDescription')}
            </p>
          </div>

          <div className="logging-button-container">
            <button
              className="btn-secondary"
              onClick={() =>
                window.open(
                  '/logs',
                  'LogViewer',
                  'noopener,noreferrer,width=1200,height=800,menubar=no,toolbar=no,location=no,status=no'
                )
              }
            >
              📋 {t('advancedSettings.viewLiveLogs')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
