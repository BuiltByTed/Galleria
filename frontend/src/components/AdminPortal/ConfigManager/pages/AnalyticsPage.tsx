import { useTranslation } from 'react-i18next';
import AnalyticsSettings from '../components/AnalyticsSettings';
import { ConfigLoading, SettingsForm } from '../components/SettingsForm';
import { maskSecret, useConfig, useConfigSave } from '../utils/configHelpers';
import type { AnalyticsConfig, SectionProps } from '../types';

function withDefaults(value?: AnalyticsConfig): AnalyticsConfig {
  return {
    ...value,
    scriptPath: value?.scriptPath ?? '',
    openobserve: {
      enabled: false, endpoint: '', organization: '', stream: 'website', username: '', password: '',
      ...value?.openobserve,
    },
  };
}

export default function AnalyticsPage({ setMessage }: SectionProps) {
  const { t } = useTranslation();
  const { config, setConfig, originalConfig, setOriginalConfig, loadFailed, retry } = useConfig();
  const { save, saving } = useConfigSave(setMessage);
  if (!config || !originalConfig) return <ConfigLoading loadFailed={loadFailed} retry={retry} />;

  const analytics = withDefaults(config.analytics);
  const original = withDefaults(originalConfig.analytics);
  const dirty = JSON.stringify(analytics) !== JSON.stringify(original);
  const handleSave = async () => {
    const { openobserve } = analytics;
    if (openobserve.endpoint !== original.openobserve.endpoint &&
        (openobserve.password === '********' || openobserve.serviceToken === '********')) {
      setMessage({ type: 'error', text: t('settings.changeDestination', 'Re-enter or clear saved credentials before changing the destination.') });
      return;
    }
    if (await save({ analytics }, t('settings.analytics.title'))) {
      const saved = {
        ...config,
        analytics: {
          ...analytics,
          openobserve: {
            ...openobserve,
            password: maskSecret(openobserve.password),
            serviceToken: maskSecret(openobserve.serviceToken ?? ''),
          },
        },
      };
      setConfig(saved);
      setOriginalConfig(saved);
      window.dispatchEvent(new Event('config-updated'));
    }
  };

  return (
    <SettingsForm section="analytics" dirty={dirty} saving={saving}
      onCancel={() => setConfig(originalConfig)} onSave={handleSave}>
      <AnalyticsSettings analytics={analytics} onChange={next => setConfig({ ...config, analytics: next })} />
    </SettingsForm>
  );
}
