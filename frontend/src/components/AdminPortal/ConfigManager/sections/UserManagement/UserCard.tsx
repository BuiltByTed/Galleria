import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AccountActions } from './AccountActions';
import type { User, MessageType } from './types';
import { userManagementAPI } from './utils';
import './Account.css';

export interface AdminActions {
  resend: (user: User) => void;
  remove: (user: User) => void;
  resetMFA: (user: User) => void;
  sendReset: (user: User) => void;
  updateRole: (user: User, role: string) => void;
  showInvite: (email: string, inviteUrl: string) => void;
}

interface UserCardProps {
  user: User;
  currentUser: User;
  adminActions?: AdminActions;
  setMessage: (message: MessageType) => void;
  onRefresh: () => void;
}

export function UserCard({ user, currentUser, adminActions, setMessage, onRefresh }: UserCardProps) {
  const { t } = useTranslation();
  const [copying, setCopying] = useState(false);
  const self = user.id === currentUser.id;
  const admin = !self && currentUser.role === 'admin' && adminActions;
  const pending = user.status === 'invited' || user.status === 'invite_expired';

  const copyInvite = async () => {
    if (!admin) return;
    setCopying(true);
    try {
      const { inviteUrl } = await userManagementAPI.getInviteLink(user.id);
      try {
        await navigator.clipboard.writeText(inviteUrl);
        setMessage({ type: 'success', text: t('userManagement.copiedToClipboard') });
      } catch {
        admin.showInvite(user.email, inviteUrl);
      }
    } catch {
      setMessage({ type: 'error', text: t('userManagement.failedToLoadInvite', 'Could not load the invitation link.') });
    } finally {
      setCopying(false);
    }
  };

  return (
    <article className="managed-user-card">
      <div className="account-identity">
        <span className="account-avatar" aria-hidden="true">{(user.name || user.email).trim().charAt(0).toUpperCase()}</span>
        <div>
          <h4>{user.name || user.email}</h4>
          {user.name && <p>{user.email}</p>}
        </div>
        {self && <span className="account-badge active">{t('userManagement.you')}</span>}
        {pending && (
          <span className="account-badge warning">
            {user.status === 'invited' ? t('userManagement.invited') : t('userManagement.inviteExpired')}
          </span>
        )}
      </div>
      <div className="account-row">
        {admin ? (
          <select
            className="account-role"
            aria-label={`${t('userManagement.changeRole')} · ${user.email}`}
            value={user.role}
            onChange={event => admin.updateRole(user, event.target.value)}
          >
            {['admin', 'manager', 'viewer'].map(role => (
              <option key={role} value={role}>{t(`userManagement.${role}`)}</option>
            ))}
          </select>
        ) : <span className="account-badge">{t(`userManagement.${user.role}`)}</span>}
        {user.auth_methods.filter(method => method !== 'passkey').map(method => (
          <span className="account-badge" key={method}>
            {method === 'credentials' ? t('userManagement.password') : method === 'google' ? 'Google' : method}
          </span>
        ))}
        {user.mfa_enabled && <span className="account-badge active">MFA</span>}
        {user.passkey_count > 0 && (
          <span className="account-badge active">
            {user.passkey_count} {user.passkey_count === 1 ? t('userManagement.passkey') : t('userManagement.passkeys')}
          </span>
        )}
      </div>
      <div className="account-actions">
        {self && <AccountActions user={user} setMessage={setMessage} onRefresh={onRefresh} />}
        {admin && (
          <>
            {pending && <button type="button" className="btn-secondary" onClick={() => admin.resend(user)}>
              {t('userManagement.resendInvite')}
            </button>}
            {user.status === 'invited' && <button type="button" className="btn-secondary" disabled={copying} onClick={copyInvite}>
              {t('userManagement.copyInviteLink')}
            </button>}
            {!pending && user.auth_methods.includes('credentials') && (
              <button type="button" className="btn-secondary" onClick={() => admin.sendReset(user)}>
                {t('userManagement.sendPasswordReset')}
              </button>
            )}
            {!pending && user.mfa_enabled && (
              <button type="button" className="btn-secondary account-danger" onClick={() => admin.resetMFA(user)}>
                {t('userManagement.resetMfa')}
              </button>
            )}
            <button type="button" className="btn-secondary account-danger" onClick={() => admin.remove(user)}>
              {t('common.delete')}
            </button>
          </>
        )}
      </div>
    </article>
  );
}
