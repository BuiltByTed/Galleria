import { useTranslation } from 'react-i18next';
import { API_URL } from '../../../../config';
import type { EnvironmentConfig } from '../types';
import { PasswordInput } from '../../PasswordInput';
import { Toggle } from './Toggle';

type AuthConfig = EnvironmentConfig['auth'];

interface AuthSettingsProps {
  auth: AuthConfig;
  onChange: (auth: AuthConfig) => void;
}

export default function AuthSettings({ auth, onChange }: AuthSettingsProps) {
  const { t } = useTranslation();
  const { google, authorizedEmails } = auth;
  const updateGoogle = (patch: Partial<AuthConfig['google']>) =>
    onChange({ ...auth, google: { ...google, ...patch } });

  return (
    <>
      <div className="branding-group" style={{ marginBottom: '1.5rem' }}>
        <Toggle
          checked={!!google.enabled}
          onChange={() => updateGoogle({ enabled: !google.enabled })}
          label={t('authSettings.enableGoogleSignIn')}
        />
        <p className="branding-description">
          {t(google.enabled ? 'authSettings.enabledDescription' : 'authSettings.disabledDescription')}
        </p>
      </div>
      {google.enabled && (
        <div className="config-grid-inner">
          <div className="branding-group">
            <p className="branding-description">
              {t('oobe.googleStep5')}{' '}
              <code>{API_URL || window.location.origin}/api/auth/google/callback</code>
            </p>
            <label className="branding-label" htmlFor="google-client-id">{t('authSettings.googleClientId')}</label>
            <input id="google-client-id" className="branding-input" required autoComplete="off"
              value={google.clientId} onChange={event => updateGoogle({ clientId: event.target.value })} />
            <label className="branding-label" htmlFor="google-client-secret">{t('authSettings.googleClientSecret')}</label>
            <PasswordInput id="google-client-secret" autoComplete="new-password"
              value={google.clientSecret} onChange={event => updateGoogle({ clientSecret: event.target.value })} />
            <label className="branding-label" htmlFor="session-secret">{t('authSettings.sessionSecret')}</label>
            <PasswordInput id="session-secret" autoComplete="new-password"
              value={auth.sessionSecret} onChange={event => onChange({ ...auth, sessionSecret: event.target.value })} />
          </div>
          <div className="branding-group">
            <span className="branding-label">{t('authSettings.authorizedEmails')}</span>
            {authorizedEmails.map((email, index) => (
              <div key={index} className="array-item">
                <input
                  type="email" autoComplete="off" required className="branding-input"
                  aria-label={`${t('authSettings.authorizedEmails')} ${index + 1}`}
                  value={email}
                  onChange={event => onChange({
                    ...auth,
                    authorizedEmails: authorizedEmails.map((item, i) => i === index ? event.target.value : item),
                  })}
                />
                <button
                  type="button" className="btn-remove"
                  aria-label={`${t('common.delete')} ${email || index + 1}`}
                  onClick={() => onChange({ ...auth, authorizedEmails: authorizedEmails.filter((_, i) => i !== index) })}
                >
                  ×
                </button>
              </div>
            ))}
            <button type="button" className="btn-add"
              onClick={() => onChange({ ...auth, authorizedEmails: [...authorizedEmails, ''] })}>
              {t('authSettings.addEmail')}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
