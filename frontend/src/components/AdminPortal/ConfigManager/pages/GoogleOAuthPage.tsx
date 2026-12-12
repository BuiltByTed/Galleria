import { useTranslation } from 'react-i18next';
import AuthSettings from '../components/AuthSettings';
import { ConfigLoading, SettingsForm } from '../components/SettingsForm';
import { maskSecret, useConfig, useConfigSave } from '../utils/configHelpers';
import type { EnvironmentConfig, SectionProps } from '../types';

function withDefaults(value?: EnvironmentConfig['auth']): EnvironmentConfig['auth'] {
  return {
    ...value,
    sessionSecret: value?.sessionSecret ?? '',
    google: { enabled: false, clientId: '', clientSecret: '', ...value?.google },
    authorizedEmails: value?.authorizedEmails ?? [],
  };
}

export default function GoogleOAuthPage({ setMessage }: SectionProps) {
  const { t } = useTranslation();
  const { config, setConfig, originalConfig, setOriginalConfig, loadFailed, retry } = useConfig();
  const { save, saving } = useConfigSave(setMessage);
  if (!config || !originalConfig) return <ConfigLoading loadFailed={loadFailed} retry={retry} />;

  const auth = withDefaults(config.environment.auth);
  const dirty = JSON.stringify(auth) !== JSON.stringify(withDefaults(originalConfig.environment.auth));
  const handleSave = async () => {
    const authorizedEmails = [...new Set(auth.authorizedEmails.map(email => email.trim().toLowerCase()).filter(Boolean))];
    if (auth.google.enabled && !authorizedEmails.length) {
      setMessage({ type: 'error', text: t('testEmailModal.invalidEmail') });
      return;
    }
    const updated = { ...auth, authorizedEmails };
    if (await save({ environment: { auth: updated } }, t('settings.googleOAuth.title'))) {
      const saved = {
        ...config,
        environment: {
          ...config.environment,
          auth: {
            ...updated,
            sessionSecret: maskSecret(updated.sessionSecret),
            google: { ...updated.google, clientSecret: maskSecret(updated.google.clientSecret) },
          },
        },
      };
      setConfig(saved);
      setOriginalConfig(saved);
    }
  };

  return (
    <SettingsForm section="googleOAuth" dirty={dirty} saving={saving}
      onCancel={() => setConfig(originalConfig)} onSave={handleSave}>
      <AuthSettings auth={auth} onChange={next => setConfig({
        ...config, environment: { ...config.environment, auth: next },
      })} />
    </SettingsForm>
  );
}
