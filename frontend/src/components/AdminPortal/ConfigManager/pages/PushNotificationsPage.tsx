import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ModalDialog } from '../../ModalDialog';
import { ConfigLoading, SettingsForm } from '../components/SettingsForm';
import PushNotificationsSettings from '../components/PushNotificationsSettings';
import PushNotificationStatus from '../components/PushNotificationStatus';
import { maskSecret, useConfig, useConfigSave } from '../utils/configHelpers';
import { notificationsRequest } from '../utils/pushSubscription';
import type { PushConfig, SectionProps } from '../types';

const emptyPush: PushConfig = { enabled: false, vapidPublicKey: '', vapidPrivateKey: '', vapidSubject: '' };

export default function PushNotificationsPage({ setMessage }: SectionProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { config, setConfig, originalConfig, setOriginalConfig, loadFailed, retry } = useConfig();
  const { save, saving } = useConfigSave(setMessage);
  const [generating, setGenerating] = useState(false);
  const [confirming, setConfirming] = useState(false);
  if (!config || !originalConfig) return <ConfigLoading loadFailed={loadFailed} retry={retry} />;

  const push = config.pushNotifications ?? emptyPush;
  const original = originalConfig.pushNotifications ?? emptyPush;
  const dirty = JSON.stringify(push) !== JSON.stringify(original);
  const busy = saving || generating;

  const commit = (value: PushConfig) => {
    const saved = { ...config, pushNotifications: { ...value, vapidPrivateKey: maskSecret(value.vapidPrivateKey) } };
    setConfig(saved);
    setOriginalConfig(saved);
  };

  const generate = async () => {
    if (busy) return;
    setGenerating(true);
    try {
      const data = await notificationsRequest('generate-keys', { expectedPublicKey: original.vapidPublicKey || '' });
      if (!data.publicKey || !data.privateKey || !data.vapidSubject) throw new Error();
      // The server saves the keys and enables notifications in the same operation.
      commit({
        enabled: true,
        vapidPublicKey: data.publicKey,
        vapidPrivateKey: data.privateKey,
        vapidSubject: data.vapidSubject,
      });
      setMessage({ type: 'success', text: t('settings.saved', { section: t('settings.pushNotifications.title') }) });
    } catch {
      setMessage({ type: 'error', text: t('notifications.settings.errorGenerateKeys') });
    } finally {
      setGenerating(false);
      setConfirming(false);
    }
  };

  const persist = async (next: PushConfig) => {
    // A subject or enabled change must never overwrite a concurrent key rotation.
    const patch: Partial<PushConfig> = {};
    if (next.enabled !== original.enabled) patch.enabled = next.enabled;
    if (next.vapidSubject !== original.vapidSubject) patch.vapidSubject = next.vapidSubject;
    if (next.vapidPrivateKey !== original.vapidPrivateKey) patch.vapidPrivateKey = next.vapidPrivateKey;
    if (await save({ pushNotifications: patch }, t('settings.pushNotifications.title'))) commit(next);
  };

  return (
    <>
      <SettingsForm section="pushNotifications" dirty={dirty} saving={busy}
        onCancel={() => setConfig(originalConfig)} onSave={() => persist(push)}
        actions={original.enabled && (
          <button type="button" className="btn-secondary" disabled={busy || dirty}
            onClick={() => navigate('/admin/settings/push-notifications/events')}>
            {t('notifications.settings.configureEvents')}
          </button>
        )}
      >
        {original.enabled && original.vapidPublicKey && (
          <PushNotificationStatus key={original.vapidPublicKey + original.vapidSubject} setMessage={setMessage} />
        )}
        <PushNotificationsSettings
          push={push}
          generating={generating}
          dirty={dirty}
          onChange={next => setConfig({ ...config, pushNotifications: next })}
          onToggle={() => {
            if (!push.enabled && (!push.vapidPublicKey || !push.vapidPrivateKey)) {
              if (push.vapidPublicKey || push.vapidPrivateKey) setConfirming(true);
              else generate();
            } else {
              persist({ ...push, enabled: !push.enabled });
            }
          }}
          onRegenerate={() => setConfirming(true)}
        />
      </SettingsForm>
      {confirming && (
        <ModalDialog title={t('notifications.settings.confirmTitle')} onClose={() => setConfirming(false)}
          busy={busy} maxWidth={500}>
          <div className="generic-modal-content">
            <p>{t('notifications.settings.generateKeysWarning')}</p>
            <div className="section-button-group">
              <button type="button" disabled={busy} className="btn-secondary" onClick={() => setConfirming(false)}>
                {t('common.cancel')}
              </button>
              <button type="button" disabled={busy} className="btn-primary" onClick={generate}>
                {t('notifications.settings.confirmGenerate')}
              </button>
            </div>
          </div>
        </ModalDialog>
      )}
    </>
  );
}
