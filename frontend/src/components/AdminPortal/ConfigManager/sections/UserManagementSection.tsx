import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { API_URL } from '../../../../config';
import {
  trackUserInvited, trackUserDeleted, trackUserRoleChanged, trackMFAReset, trackPasswordResetSent,
} from '../../../../utils/analytics';
import { ConfirmationModal, type Confirmation } from './UserManagement/ConfirmationModal';
import { NewUserModal } from './UserManagement/NewUserModal';
import { UserCard, type AdminActions } from './UserManagement/UserCard';
import { InviteLinkModal } from './UserManagement/InviteLinkModal';
import { userManagementAPI } from './UserManagement/utils';
import type { User, NewUserState, MessageType } from './UserManagement/types';

interface UserManagementSectionProps {
  setMessage: (message: MessageType) => void;
  setActionButtons: (buttons: React.ReactNode) => void;
}

export default function UserManagementSection({ setMessage, setActionButtons }: UserManagementSectionProps) {
  const { t } = useTranslation();
  const [users, setUsers] = useState<User[]>([]);
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [failed, setFailed] = useState(false);
  const [smtpConfigured, setSmtpConfigured] = useState<boolean | null>(null);
  const [dismissFailed, setDismissFailed] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [showNewUser, setShowNewUser] = useState(false);
  const [invite, setInvite] = useState<{ inviteUrl: string; userEmail: string } | null>(null);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++generation.current;
    setFailed(false);
    try {
      const [me, accounts] = await Promise.all([userManagementAPI.fetchCurrentUser(), userManagementAPI.loadUsers()]);
      if (id !== generation.current) return;
      setCurrentUser(me);
      setUsers(accounts);
    } catch {
      if (id === generation.current) setFailed(true);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    const controller = new AbortController();
    const checkSmtp = async () => {
      try {
        const response = await fetch(`${API_URL}/api/config`, { credentials: 'include', signal: controller.signal });
        if (!response.ok) throw new Error();
        const config = await response.json();
        setSmtpConfigured(config.email?.enabled === true);
        setBannerDismissed(Boolean(config.environment?.features?.smtpBannerDismissed || config.smtpBannerDismissed));
      } catch {
        if (!controller.signal.aborted) setSmtpConfigured(false);
      }
    };
    checkSmtp();
    window.addEventListener('smtp-config-updated', checkSmtp);
    return () => {
      controller.abort();
      window.removeEventListener('smtp-config-updated', checkSmtp);
    };
  }, []);

  // Send only the feature flag to avoid overwriting concurrent settings changes.
  const dismissBanner = useCallback(async () => {
    setDismissFailed(false);
    try {
      const response = await fetch(`${API_URL}/api/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ environment: { features: { smtpBannerDismissed: true } } }),
      });
      if (!response.ok) throw new Error();
      setBannerDismissed(true);
    } catch {
      setDismissFailed(true);
    }
  }, []);

  const showBanner = smtpConfigured === false && !bannerDismissed;
  useEffect(() => {
    if (currentUser?.role !== 'admin' || smtpConfigured === null) {
      setActionButtons(null);
      return;
    }
    setActionButtons(showBanner ? (
      <>
        <Link className="btn-primary" to="/admin/settings/email">{t('userManagement.setupSmtp')}</Link>
        <button type="button" className="btn-secondary" onClick={dismissBanner}>{t('common.dismiss')}</button>
      </>
    ) : (
      <button type="button" className="btn-primary" onClick={() => setShowNewUser(true)}>
        {t('userManagement.inviteUser')}
      </button>
    ));
    return () => setActionButtons(null);
  }, [currentUser, smtpConfigured, showBanner, t, setActionButtons, dismissBanner]);

  const showInvite = (userEmail: string, inviteUrl: string) => setInvite({ userEmail, inviteUrl });

  const inviteUser = async (newUser: NewUserState) => {
    const { emailSent, inviteUrl } = await userManagementAPI.inviteUser(newUser);
    trackUserInvited(newUser.email, newUser.role);
    if (!emailSent && inviteUrl) showInvite(newUser.email, inviteUrl);
    else setMessage(emailSent
      ? { type: 'success', text: t('userManagement.invitationSentSuccessfully') }
      : { type: 'error', text: t('userManagement.userCreatedEmailFailed') });
    refresh();
  };

  const actions: AdminActions = {
    showInvite,
    resend: user => setConfirm({
      title: t('userManagement.resendInvite'),
      message: `${user.email} — ${t('userManagement.resendInviteConfirm')}`,
      confirmText: t('userManagement.resendInvite'),
      errorMessage: t('userManagement.failedToResendInvite'),
      onConfirm: async () => {
        const { emailSent, inviteUrl } = await userManagementAPI.resendInvite(user.id);
        if (!emailSent && inviteUrl) showInvite(user.email, inviteUrl);
        else setMessage(emailSent
          ? { type: 'success', text: t('userManagement.invitationResentSuccessfully') }
          : { type: 'error', text: t('userManagement.invitationUpdatedEmailFailed') });
        refresh();
      },
    }),
    resetMFA: user => setConfirm({
      title: t('userManagement.resetMfa'),
      message: `${user.email} — ${t('userManagement.resetMfaConfirm')}`,
      confirmText: t('userManagement.disableMfa'),
      errorMessage: t('userManagement.failedToResetMfa'),
      isDangerous: true,
      onConfirm: async () => {
        await userManagementAPI.resetMFA(user.id);
        trackMFAReset(user.email, user.id);
        setMessage({ type: 'success', text: t('userManagement.mfaReset') });
        refresh();
      },
    }),
    sendReset: user => setConfirm({
      title: t('userManagement.sendPasswordReset'),
      message: t('userManagement.sendPasswordResetConfirm', { email: user.email }),
      confirmText: t('userManagement.sendPasswordReset'),
      errorMessage: t('userManagement.failedToSendPasswordReset'),
      onConfirm: async () => {
        await userManagementAPI.sendPasswordReset(user.id);
        trackPasswordResetSent(user.email, user.id);
        setMessage({ type: 'success', text: t('userManagement.passwordResetSent') });
      },
    }),
    remove: user => setConfirm({
      title: t('userManagement.deleteUser'),
      message: `${user.email} — ${t('userManagement.deleteUserConfirm')}`,
      confirmText: t('userManagement.deleteUser'),
      errorMessage: t('userManagement.failedToDelete'),
      isDangerous: true,
      onConfirm: async () => {
        await userManagementAPI.deleteUser(user.id);
        trackUserDeleted(user.email, user.id);
        setMessage({ type: 'success', text: t('userManagement.userDeleted') });
        refresh();
      },
    }),
    updateRole: (user, role) => setConfirm({
      title: t('userManagement.changeRole'),
      message: t('userManagement.changeRoleConfirm', { email: user.email, role: t(`userManagement.${role}`) }),
      confirmText: t('userManagement.changeRole'),
      errorMessage: t('userManagement.failedToChangeRole'),
      onConfirm: async () => {
        await userManagementAPI.updateUserRole(user.id, role);
        trackUserRoleChanged(user.email, user.id, user.role, role);
        setMessage({ type: 'success', text: t('userManagement.roleChanged') });
        refresh();
      },
    }),
  };

  return (
    <div data-section="user-management">
      {showBanner && currentUser?.role === 'admin' && (
        <div className="managed-user-card" style={{ marginBottom: '1rem' }}>
          <strong>{t('userManagement.emailNotConfigured')}</strong>
          {dismissFailed && <p role="alert" className="account-error">{t('login.networkError')}</p>}
          <p>{t('userManagement.setupSmtpDescriptionDismissible')}</p>
        </div>
      )}
      {failed && (
        <p role="alert" className="account-error">
          {t('userManagement.failedToLoadUsers')}{' '}
          <button type="button" className="btn-secondary" onClick={refresh}>{t('common.retry')}</button>
        </p>
      )}
      {!currentUser && !failed && <p role="status">{t('userManagement.loadingUsers')}</p>}
      {currentUser && users.length === 0 && <p>{t('userManagement.noUsersFound')}</p>}
      <div className="account-list">
        {currentUser && users.map(user => (
          <UserCard key={user.id} user={user} currentUser={currentUser}
            setMessage={setMessage} adminActions={actions} onRefresh={refresh} />
        ))}
      </div>
      {showNewUser && (
        <NewUserModal smtpConfigured={!!smtpConfigured} onClose={() => setShowNewUser(false)} onSubmit={inviteUser} />
      )}
      {confirm && <ConfirmationModal {...confirm} onClose={() => setConfirm(null)} />}
      {invite && <InviteLinkModal {...invite} onClose={() => setInvite(null)} />}
    </div>
  );
}
