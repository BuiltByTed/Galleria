import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SectionProps } from '../types';
import { notificationsRequest, readPushStatus, subscribeToPush, unsubscribeFromPush } from '../utils/pushSubscription';
import './PushNotificationStatus.css';

export default function PushNotificationStatus({ setMessage }: SectionProps) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<'loading' | 'active' | 'inactive' | 'disabled' | 'failed'>('loading');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  useEffect(() => {
    if (!supported) return;
    const controller = new AbortController();
    readPushStatus(controller.signal)
      .then(active => {
        if (!controller.signal.aborted) setStatus(active === null ? 'disabled' : active ? 'active' : 'inactive');
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus('failed');
      });
    return () => controller.abort();
  }, [supported, attempt]);

  function retry() {
    setStatus('loading');
    setAttempt(value => value + 1);
  }

  async function handleAction(action: 'subscribe' | 'unsubscribe' | 'test') {
    setBusy(true);
    try {
      if (action === 'subscribe') {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          setMessage({ type: 'error', text: t('notifications.permissionDenied') });
          return;
        }
        await subscribeToPush();
        setStatus('active');
        setMessage({ type: 'success', text: t('notifications.permissionGranted') });
      } else if (action === 'unsubscribe') {
        await unsubscribeFromPush();
        setStatus('inactive');
        setMessage({ type: 'success', text: t('notifications.unsubscribed') });
      } else {
        await notificationsRequest('test', {});
        setMessage({ type: 'success', text: t('notifications.testSent') });
      }
    } catch {
      setMessage({ type: 'error', text: t('notifications.error') });
      retry();
    } finally {
      setBusy(false);
    }
  }

  if (!supported || status === 'disabled') return null;

  return (
    <div className="push-notification-status" aria-live="polite">
      {status === 'loading' ? t('common.loading') : status === 'failed' ? (
        <>
          <span>{t('notifications.error')}</span>
          <button type="button" className="btn-secondary" onClick={retry}>{t('common.retry')}</button>
        </>
      ) : status === 'active' ? (
        <>
          <div className="push-status-info">
            <span className="push-status-indicator" />
            <span className="push-status-text">{t('notifications.active')}</span>
          </div>
          <div className="push-status-buttons">
            <button type="button" className="btn-secondary" disabled={busy} onClick={() => handleAction('test')}>
              {t('notifications.sendTest')}
            </button>
            <button type="button" className="btn-secondary" disabled={busy} onClick={() => handleAction('unsubscribe')}>
              {t('notifications.disable')}
            </button>
          </div>
        </>
      ) : Notification.permission === 'denied' ? t('notifications.blocked') : (
        <>
          <div className="push-status-prompt">{t('notifications.subscribePrompt')}</div>
          <button type="button" className="btn-primary push-subscribe-btn" disabled={busy}
            onClick={() => handleAction('subscribe')}>
            {t('notifications.subscribe')}
          </button>
        </>
      )}
    </div>
  );
}
