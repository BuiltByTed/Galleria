import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { API_URL } from '../../config';
import { EmailIcon, LockIcon } from '../icons';
import './Account.css';

export default function PasswordResetRequest() {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (loading) return;
    if (!email.trim()) return setError(t('passwordReset.emailRequired'));
    setLoading(true);
    setError('');
    try {
      const response = await fetch(`${API_URL}/api/auth-extended/password-reset/request`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'include', referrerPolicy: 'no-referrer', redirect: 'error',
        body: JSON.stringify({ email: email.trim() }),
      });
      if (response.ok && (await response.json())?.success === true) setSuccess(true);
      else setError(t('passwordReset.failedToRequest'));
    } catch {
      setError(t('common.networkError'));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="account-page">
      {success ? (
        <div className="account-card" role="status">
          <EmailIcon width={32} height={32} />
          <h1>{t('passwordReset.checkYourEmail')}</h1>
          <p>{t('passwordReset.emailSentMessage', { email: email.trim() })}</p>
          <p>{t('passwordReset.linkExpires')}</p>
          <Link to="/admin" className="account-action">{t('passwordReset.backToLogin')}</Link>
        </div>
      ) : (
        <div className="account-card">
          <LockIcon width={32} height={32} />
          <h1>{t('passwordReset.resetYourPassword')}</h1>
          <p>{t('passwordReset.description')}</p>
          <form onSubmit={handleSubmit} aria-busy={loading}>
            <div>
              <label htmlFor="reset-email">{t('passwordReset.emailAddress')}</label>
              <input type="email" id="reset-email" autoComplete="email" value={email} required
                onChange={e => setEmail(e.target.value)} maxLength={254} disabled={loading} />
            </div>
            {error && <p role="alert">{error}</p>}
            <button type="submit" className="account-action" disabled={loading}>
              {t(loading ? 'passwordReset.sending' : 'passwordReset.sendResetLink')}
            </button>
          </form>
          <p>{t('passwordReset.rememberPassword')}{' '}<Link to="/admin">{t('passwordReset.signIn')}</Link></p>
          <p className="account-note">{t('passwordReset.mfaNote')}</p>
        </div>
      )}
    </div>
  );
}
