import { useTranslation } from 'react-i18next';
import { PasswordInput } from '../../PasswordInput';
import type { EmailConfig } from '../types';
import { Toggle } from './Toggle';

interface SMTPSettingsProps {
  email: EmailConfig;
  onChange: (value: EmailConfig) => void;
}

export default function SMTPSettings({ email, onChange }: SMTPSettingsProps) {
  const { t } = useTranslation();
  const { smtp, from } = email;
  const updateSMTP = (patch: Partial<EmailConfig['smtp']>) => onChange({ ...email, smtp: { ...smtp, ...patch } });

  return (
    <div className="config-grid-inner">
      <div className="branding-group">
        <Toggle checked={email.enabled} label={t('smtpSettings.enableEmailService')}
          onChange={() => onChange({ ...email, enabled: !email.enabled })} />
      </div>
      <div className="branding-group">
        <Toggle checked={smtp.secure} label={t('smtpSettings.useSslTls')} disabled={!email.enabled}
          onChange={() => updateSMTP({ secure: !smtp.secure })} />
      </div>
      {email.enabled && (
        <>
          <div className="branding-group">
            <label className="branding-label" htmlFor="smtp-host">{t('smtpSettings.smtpHost')}</label>
            <input id="smtp-host" className="branding-input" required placeholder="smtp.gmail.com" value={smtp.host}
              onChange={event => updateSMTP({ host: event.target.value })} />
          </div>
          <div className="branding-group">
            <label className="branding-label" htmlFor="smtp-port">{t('smtpSettings.smtpPort')}</label>
            <input id="smtp-port" className="branding-input" required type="number" min={1} max={65535}
              value={smtp.port || ''} onChange={event => updateSMTP({ port: Number(event.target.value) })} />
          </div>
          <div className="branding-group">
            <label className="branding-label" htmlFor="smtp-username">{t('smtpSettings.smtpUsername')}</label>
            <input id="smtp-username" className="branding-input" autoComplete="off" value={smtp.auth.user}
              onChange={event => updateSMTP({ auth: { ...smtp.auth, user: event.target.value } })} />
          </div>
          <div className="branding-group">
            <label className="branding-label" htmlFor="smtp-password">{t('smtpSettings.smtpPassword')}</label>
            <PasswordInput id="smtp-password" autoComplete="new-password" value={smtp.auth.pass}
              placeholder={t('smtpSettings.passwordPlaceholder')}
              onChange={event => updateSMTP({ auth: { ...smtp.auth, pass: event.target.value } })} />
          </div>
          <div className="branding-group">
            <label className="branding-label" htmlFor="smtp-from-name">{t('smtpSettings.fromName')}</label>
            <input id="smtp-from-name" className="branding-input" value={from.name}
              onChange={event => onChange({ ...email, from: { ...from, name: event.target.value } })} />
          </div>
          <div className="branding-group">
            <label className="branding-label" htmlFor="smtp-from-address">{t('smtpSettings.fromEmailAddress')}</label>
            <input id="smtp-from-address" className="branding-input" type="email" required value={from.address}
              onChange={event => onChange({ ...email, from: { ...from, address: event.target.value } })} />
          </div>
        </>
      )}
    </div>
  );
}
