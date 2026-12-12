import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ModalDialog } from '../../../ModalDialog';
import type { NewUserState } from './types';

interface NewUserModalProps {
  smtpConfigured: boolean;
  onClose: () => void;
  onSubmit: (user: NewUserState) => Promise<void>;
}

export function NewUserModal({ smtpConfigured, onClose, onSubmit }: NewUserModalProps) {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('viewer');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (loading || !email.trim()) return;
    setLoading(true);
    setError('');
    try {
      await onSubmit({ email: email.trim(), role });
      onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t('userManagement.failedToInvite'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalDialog title={t('userManagement.inviteUser')} busy={loading} onClose={onClose} maxWidth={500}>
      <form className="generic-modal-content account-form" onSubmit={submit}>
        <p>{smtpConfigured ? t('userManagement.invitationEmailDescription') : t('userManagement.linkOnlyModeDescription')}</p>
        <div>
          <label className="branding-label" htmlFor="invite-email">{t('userManagement.email')}</label>
          <input className="branding-input" type="email" id="invite-email" required value={email}
            disabled={loading} onChange={e => setEmail(e.target.value)} placeholder="user@example.com" />
        </div>
        <div>
          <label className="branding-label" htmlFor="invite-role">{t('userManagement.role')}</label>
          <select className="branding-input" id="invite-role" value={role} disabled={loading} onChange={e => setRole(e.target.value)}>
            {['viewer', 'manager', 'admin'].map(role => <option key={role} value={role}>{t(`userManagement.${role}`)}</option>)}
          </select>
        </div>
        {error && <p role="alert" className="account-error">{error}</p>}
        <div className="account-submit">
          <button type="button" className="btn-secondary" disabled={loading} onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className="btn-primary" disabled={loading || !email.trim()}>
            {smtpConfigured
              ? t(loading ? 'userManagement.sending' : 'userManagement.sendInvitation')
              : t(loading ? 'userManagement.creating' : 'userManagement.createInviteLink')}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}
