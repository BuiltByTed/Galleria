import { useTranslation } from 'react-i18next';
import { PasswordInput } from '../../PasswordInput';
import { Toggle } from './Toggle';
import type { PushConfig } from '../types';

interface PushNotificationsSettingsProps {
  push: PushConfig;
  generating: boolean;
  dirty: boolean;
  onChange: (push: PushConfig) => void;
  onToggle: () => void;
  onRegenerate: () => void;
}

export default function PushNotificationsSettings({
  push, generating, dirty, onChange, onToggle, onRegenerate,
}: PushNotificationsSettingsProps) {
  const { t } = useTranslation();
  return (
    <>
      <div className="config-grid-inner">
        <div className="branding-group">
          <Toggle checked={push.enabled} disabled={dirty || generating} onChange={onToggle}
            label={t('notifications.settings.enableLabel')} />
          <p className="branding-description">
            {t(generating ? 'notifications.settings.generatingKeys' : 'notifications.settings.enabledDescription')}
          </p>
        </div>
        {push.enabled && (
          <>
            <div className="branding-group">
              <label className="branding-label" htmlFor="vapid-subject">{t('notifications.settings.vapidSubject')}</label>
              <input type="url" className="branding-input" id="vapid-subject" required pattern="(mailto:|https://).+"
                value={push.vapidSubject} onChange={event => onChange({ ...push, vapidSubject: event.target.value })}
                placeholder="mailto:admin@example.com" />
              <p className="branding-description">{t('notifications.settings.vapidSubjectHint')}</p>
            </div>
            <div className="branding-group">
              <label className="branding-label" htmlFor="vapid-public">{t('notifications.settings.vapidPublicKey')}</label>
              <input id="vapid-public" className="branding-input" value={push.vapidPublicKey} readOnly />
              <p className="branding-description">{t('notifications.settings.vapidPublicKeyHint')}</p>
            </div>
            <div className="branding-group">
              <label className="branding-label" htmlFor="vapid-private">{t('notifications.settings.vapidPrivateKey')}</label>
              <PasswordInput id="vapid-private" required autoComplete="new-password" value={push.vapidPrivateKey}
                onChange={event => onChange({ ...push, vapidPrivateKey: event.target.value })} />
              <p className="branding-description">{t('notifications.settings.vapidPrivateKeyHint')}</p>
            </div>
          </>
        )}
      </div>
      {push.enabled && (
        <div className="regenerate-keys-banner">
          <span>{t('notifications.settings.generateKeysWarning')}</span>
          <button type="button" className="btn-secondary" onClick={onRegenerate} disabled={dirty || generating}>
            {t(generating ? 'notifications.settings.generating' : 'notifications.settings.generateNewKeys')}
          </button>
        </div>
      )}
    </>
  );
}
