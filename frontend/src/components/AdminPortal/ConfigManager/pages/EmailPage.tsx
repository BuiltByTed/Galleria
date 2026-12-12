import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfigLoading, SettingsForm } from '../components/SettingsForm';
import { SMTPProvidersModal } from '../components/SMTPProvidersModal';
import { TestEmailModal } from '../components/TestEmailModal';
import SMTPSettings from '../components/SMTPSettings';
import { maskSecret, useConfig, useConfigSave } from '../utils/configHelpers';
import type { EmailConfig, SectionProps } from '../types';

const emptyEmail: EmailConfig = {
  enabled: false,
  smtp: { host: '', port: 587, secure: false, auth: { user: '', pass: '' } },
  from: { name: '', address: '' },
};

function withDefaults(value?: EmailConfig): EmailConfig {
  return {
    ...emptyEmail,
    ...value,
    smtp: {
      ...emptyEmail.smtp,
      ...value?.smtp,
      auth: { ...emptyEmail.smtp.auth, ...value?.smtp?.auth },
    },
    from: { ...emptyEmail.from, ...value?.from },
  };
}

export default function EmailPage({ setMessage }: SectionProps) {
  const { t } = useTranslation();
  const { config, setConfig, originalConfig, setOriginalConfig, loadFailed, retry } = useConfig();
  const { save, saving } = useConfigSave(setMessage);
  const [modal, setModal] = useState<'providers' | 'test' | null>(null);
  if (!config || !originalConfig) return <ConfigLoading loadFailed={loadFailed} retry={retry} />;

  // Installations created without SMTP have no email block at all.
  const email = withDefaults(config.email);
  const dirty = JSON.stringify(email) !== JSON.stringify(withDefaults(originalConfig.email));
  const handleSave = async () => {
    if (email.smtp.host !== originalConfig.email?.smtp?.host && email.smtp.auth.pass === '********') {
      setMessage({ type: 'error', text: t('settings.changeDestination', 'Re-enter or clear saved credentials before changing the destination.') });
      return;
    }
    if (await save({ email }, t('settings.email.title'))) {
      const { smtp } = email;
      const saved = {
        ...config,
        email: {
          ...email,
          smtp: { ...smtp, auth: { ...smtp.auth, pass: maskSecret(smtp.auth.pass) } },
        },
      };
      setConfig(saved);
      setOriginalConfig(saved);
      window.dispatchEvent(new Event('smtp-config-updated'));
    }
  };

  return (
    <>
      <SettingsForm section="email" dirty={dirty} saving={saving}
        onCancel={() => setConfig(originalConfig)} onSave={handleSave}
        actions={(
          <>
            <button type="button" className="btn-secondary" onClick={() => setModal('providers')}>
              {t('smtpSettings.setupInstructions')}
            </button>
            {!dirty && email.enabled && email.smtp.host && (
              <button type="button" className="btn-secondary" onClick={() => setModal('test')}>
                {t('smtpSettings.testEmail')}
              </button>
            )}
          </>
        )}
      >
        <SMTPSettings email={email} onChange={next => setConfig({ ...config, email: next })} />
      </SettingsForm>
      {modal === 'providers' && <SMTPProvidersModal onClose={() => setModal(null)} />}
      {modal === 'test' && <TestEmailModal onClose={() => setModal(null)} />}
    </>
  );
}
