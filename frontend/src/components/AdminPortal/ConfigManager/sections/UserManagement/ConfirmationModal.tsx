import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PasswordInput } from '../../../PasswordInput';
import { ModalDialog } from '../../../ModalDialog';
import './Account.css';

export interface Confirmation {
  title: string;
  message: string;
  confirmText: string;
  isDangerous?: boolean;
  requirePassword?: boolean;
  onConfirm: (password: string) => Promise<void>;
  errorMessage: string;
}

export function ConfirmationModal({
  title, message, confirmText, isDangerous, requirePassword, onConfirm, errorMessage, onClose,
}: Confirmation & { onClose: () => void }) {
  const { t } = useTranslation();
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleConfirm = async (event: React.FormEvent) => {
    event.preventDefault();
    if (loading || (requirePassword && !password)) return;
    setLoading(true);
    setError('');
    try {
      await onConfirm(password);
      onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : errorMessage);
      setPassword('');
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalDialog title={title} onClose={onClose} busy={loading} maxWidth={500}>
      <form onSubmit={handleConfirm} className="generic-modal-content account-form">
        <p>{message}</p>
        {requirePassword && (
          <div>
            <label htmlFor="account-confirm-password" className="branding-label">{t('userManagement.password')}</label>
            <PasswordInput
              id="account-confirm-password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t('userManagement.enterPasswordToConfirm')}
              disabled={loading}
              required
            />
          </div>
        )}
        {error && <p role="alert" className="account-error">{error}</p>}
        <div className="account-submit">
          <button type="button" onClick={onClose} className="btn-secondary" disabled={loading}>
            {t('common.cancel')}
          </button>
          <button type="submit" className={isDangerous ? 'btn-secondary account-danger' : 'btn-primary'}
            disabled={loading || (requirePassword && !password)}>
            {confirmText}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}
