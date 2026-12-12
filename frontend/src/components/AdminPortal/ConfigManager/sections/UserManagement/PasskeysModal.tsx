import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TrashIcon } from '../../../../icons';
import { ModalDialog } from '../../../ModalDialog';
import { ConfirmationModal } from './ConfirmationModal';
import type { Passkey } from './types';
import { userManagementAPI } from './utils';
import './Account.css';

interface PasskeysModalProps {
  initialPasskeys: Passkey[];
  onClose: () => void;
  onRefresh: () => void;
}

export function PasskeysModal({ initialPasskeys, onClose, onRefresh }: PasskeysModalProps) {
  const { t } = useTranslation();
  const [passkeys, setPasskeys] = useState(initialPasskeys);
  const [remove, setRemove] = useState<Passkey | null>(null);
  const [name, setName] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const register = async (event: React.FormEvent) => {
    event.preventDefault();
    if (loading || !name.trim()) return;
    setLoading(true);
    setMessage('');
    setError('');
    try {
      await userManagementAPI.registerPasskey(name);
      setName('');
      setMessage(t('userManagement.passkeyRegisteredSuccessfully'));
      onRefresh();
      try {
        setPasskeys(await userManagementAPI.loadPasskeys());
      } catch {
        setError(t('userManagement.failedToLoadPasskeys'));
      }
    } catch (err) {
      setError(err instanceof Error && err.name === 'NotAllowedError'
        ? t('userManagement.passkeyRegistrationCancelled') : t('userManagement.passkeyRegistrationFailed'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalDialog title={t('userManagement.managePasskeys')} onClose={onClose} busy={loading}>
      <div className="generic-modal-content account-form">
        <p>{t('userManagement.passkeysDescription')}</p>
        {passkeys.length === 0 && <p>{t('userManagement.noPasskeysRegistered')}</p>}
        {passkeys.map((passkey) => (
          <div className="account-row" key={passkey.id}>
            <div className="account-detail">
              <strong>{passkey.name}</strong>
              <small>{t('userManagement.added')} {new Date(passkey.created_at).toLocaleDateString()}</small>
            </div>
            <button
              type="button"
              onClick={() => setRemove(passkey)}
              className="btn-secondary account-danger"
              aria-label={`${t('userManagement.removePasskey')} ${passkey.name}`}
              disabled={loading}
            >
              <TrashIcon width={14} height={14} /> {t('userManagement.remove')}
            </button>
          </div>
        ))}
        {message && <p role="status" className="account-success">{message}</p>}
        {error && <p role="alert" className="account-error">{error}</p>}
        <form onSubmit={register}>
          <label htmlFor="passkey-name" className="branding-label">{t('userManagement.registerNewPasskey')}</label>
          <div className="account-row">
            <input
              type="text" id="passkey-name" maxLength={200} value={name} className="branding-input"
              onChange={(e) => setName(e.target.value)} required disabled={loading}
              placeholder={t('userManagement.passkeyNamePlaceholder')}
            />
            <button type="submit" className="btn-primary" disabled={loading || !name.trim()}>
              {loading ? t('userManagement.registering') : t('userManagement.register')}
            </button>
          </div>
        </form>
        <small>{t('userManagement.passkeysNote')}</small>
      </div>
      {remove && (
        <ConfirmationModal
          title={t('userManagement.removePasskey')}
          confirmText={t('userManagement.remove')}
          message={`${remove.name} — ${t('userManagement.removePasskeyConfirm')}`}
          errorMessage={t('userManagement.failedToRemovePasskey')}
          isDangerous
          onClose={() => setRemove(null)}
          onConfirm={async () => {
            await userManagementAPI.removePasskey(remove.id);
            setPasskeys(keys => keys.filter(key => key.id !== remove.id));
            setError('');
            setMessage(t('userManagement.passkeyRemovedSuccessfully'));
            onRefresh();
          }}
        />
      )}
    </ModalDialog>
  );
}
