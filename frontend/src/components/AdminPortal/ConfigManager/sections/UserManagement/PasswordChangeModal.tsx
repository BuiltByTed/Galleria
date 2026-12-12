import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PasswordInput } from '../../../PasswordInput';
import { ModalDialog } from '../../../ModalDialog';
import { userManagementAPI } from './utils';
import './Account.css';

export function PasswordChangeModal({ onClose, onComplete }: { onClose: () => void; onComplete: () => void }) {
  const { t } = useTranslation();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const changePassword = async (event: React.FormEvent) => {
    event.preventDefault();
    if (loading) return;
    if (next !== confirm) return setError(t('userManagement.passwordsDoNotMatch'));
    if (next.length < 8) return setError(t('userManagement.passwordMinLength'));
    if (new TextEncoder().encode(next).length > 72) {
      return setError(t('userManagement.passwordMaxBytes', 'Password must be at most 72 bytes.'));
    }

    setLoading(true);
    setError('');
    try {
      const { requiresReauth } = await userManagementAPI.changePassword(current, next);
      if (requiresReauth) {
        // The server has revoked all sessions. Discard the in-memory admin state too.
        window.location.replace('/admin/login/password?message=password-reset-complete');
        return;
      }
      onComplete();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t('userManagement.failedToChangePassword'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalDialog title={t('userManagement.changePassword')} onClose={onClose} maxWidth={500} busy={loading}>
      <form onSubmit={changePassword} className="generic-modal-content account-form">
        <p>{t('userManagement.changePasswordDescription')}</p>
        <div>
          <label htmlFor="account-current" className="branding-label">{t('userManagement.currentPassword')}</label>
          <PasswordInput
            id="account-current" autoComplete="current-password" value={current}
            onChange={(e) => setCurrent(e.target.value)} disabled={loading} required
          />
        </div>
        <div>
          <label htmlFor="account-new" className="branding-label">{t('userManagement.newPassword')}</label>
          <PasswordInput
            id="account-new" autoComplete="new-password" value={next} placeholder={t('userManagement.enterNewPassword')}
            onChange={(e) => setNext(e.target.value)} disabled={loading} required
          />
        </div>
        <div>
          <label htmlFor="account-repeat" className="branding-label">{t('userManagement.confirmNewPassword')}</label>
          <PasswordInput
            id="account-repeat" autoComplete="new-password" value={confirm}
            onChange={(e) => setConfirm(e.target.value)} disabled={loading} required
          />
        </div>
        {error && <p role="alert" className="account-error">{error}</p>}
        <div className="account-submit">
          <button type="button" onClick={onClose} className="btn-secondary" disabled={loading}>{t('common.cancel')}</button>
          <button type="submit" className="btn-primary" disabled={loading || !current || !next || !confirm}>
            {loading ? t('userManagement.changing') : t('userManagement.changePassword')}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}
