import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../../../config';
import Breadcrumbs from '../components/Breadcrumbs';
import { ConfigLoading } from '../components/SettingsForm';
import { Toggle } from '../components/Toggle';
import { ModalDialog } from '../../ModalDialog';
import type { SectionProps } from '../types';
import './NotificationEventsPage.css';

interface NotificationCategory {
  key: string;
  titleKey: string;
  descriptionKey: string;
  notifications: {
    key: string;
    titleKey: string;
    descriptionKey: string;
  }[];
}

const endpoint = `${API_URL}/api/notification-preferences`;

export default function NotificationEventsPage({ setMessage }: SectionProps) {
  const { t } = useTranslation();
  const [preferences, setPreferences] = useState<Record<string, boolean> | null>(null);
  const [categories, setCategories] = useState<NotificationCategory[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint, { credentials: 'include', signal: controller.signal })
      .then(async res => {
        if (!res.ok) throw new Error();
        const data = await res.json();
        if (!data.preferences || !Array.isArray(data.categories)) throw new Error();
        if (!controller.signal.aborted) {
          setPreferences(data.preferences);
          setCategories(data.categories);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadFailed(true);
      });
    return () => controller.abort();
  }, [attempt]);

  const persist = async (key?: string) => {
    if (!preferences || saving) return;
    const patch = key ? { [key]: !preferences[key] } : {};
    setSaving(true);
    setPreferences({ ...preferences, ...patch });
    try {
      const res = await fetch(key ? endpoint : `${endpoint}/reset`, {
        method: key ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ preferences: patch }),
      });
      const data = await res.json();
      if (!res.ok || !data.preferences) throw new Error();
      setPreferences(data.preferences);
      setMessage({ type: 'success', text: t(key ? 'settings.notifications.saved' : 'settings.notifications.resetSuccess') });
    } catch {
      setPreferences(preferences);
      setMessage({ type: 'error', text: t('settings.failedToSave') });
    } finally {
      setSaving(false);
      setConfirmReset(false);
    }
  };

  if (!preferences) return <ConfigLoading loadFailed={loadFailed} retry={() => {
    setLoadFailed(false);
    setAttempt(previous => previous + 1);
  }} />;

  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <h2 className="settings-page-title">{t('settings.notificationEvents.title')}</h2>
        <p className="settings-page-description">{t('settings.notificationEvents.pageDescription')}</p>
      </div>
      <Breadcrumbs
        parentSection={{ title: t('settings.pushNotifications.title'), path: '/admin/settings/push-notifications' }}
        section={t('settings.notificationEvents.title')}
        actions={<button type="button" className="btn-secondary" disabled={saving}
          onClick={() => setConfirmReset(true)}>{t('settings.notifications.resetToDefaults')}</button>}
      />
      {categories.map(category => (
        <section key={category.key} className="settings-section notification-category">
          <h3>{t(category.titleKey)}</h3>
          <p>{t(category.descriptionKey)}</p>
          <div className="notification-events-grid">
            {category.notifications.map(({ key, titleKey, descriptionKey }) => (
              <div key={key}>
                <Toggle checked={!!preferences[key]} onChange={() => persist(key)} disabled={saving} label={t(titleKey)} />
                <p className="notification-event-description">{t(descriptionKey)}</p>
              </div>
            ))}
          </div>
        </section>
      ))}
      {confirmReset && (
        <ModalDialog title={t('settings.notifications.resetToDefaults')} busy={saving} onClose={() => setConfirmReset(false)}>
          <div className="generic-modal-content">
            <p>{t('settings.notifications.confirmReset')}</p>
            <div className="section-button-group">
              <button type="button" className="btn-secondary" disabled={saving} onClick={() => setConfirmReset(false)}>
                {t('common.cancel')}
              </button>
              <button type="button" className="btn-primary" disabled={saving} onClick={() => persist()}>
                {t('common.confirm')}
              </button>
            </div>
          </div>
        </ModalDialog>
      )}
    </div>
  );
}
