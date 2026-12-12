import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BackupCodesModal, MFASetupModal } from './MFASetupModal';
import { PasskeysModal } from './PasskeysModal';
import { PasswordChangeModal } from './PasswordChangeModal';
import { ConfirmationModal } from './ConfirmationModal';
import type { MFASetupData, Passkey, User, MessageType } from './types';
import { userManagementAPI } from './utils';

interface AccountActionsProps {
  user: User;
  onRefresh: () => void;
  setMessage: (message: MessageType) => void;
}

/** The profile and the signed-in admin's card use the same self-service endpoints. */
export function AccountActions({ user, onRefresh, setMessage }: AccountActionsProps) {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [setup, setSetup] = useState<MFASetupData | null>(null);
  const [passkeys, setPasskeys] = useState<Passkey[] | null>(null);
  const [confirm, setConfirm] = useState<'disable' | 'replace' | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);

  const loadDialog = async (dialog: 'passkeys' | 'mfa') => {
    setLoading(true);
    try {
      if (dialog === 'passkeys') setPasskeys(await userManagementAPI.loadPasskeys());
      else setSetup(await userManagementAPI.startMFASetup());
    } catch {
      setMessage({ type: 'error', text: dialog === 'passkeys'
        ? t('userManagement.failedToLoadPasskeys') : t('userManagement.failedToStartMfaSetup') });
    } finally {
      setLoading(false);
    }
  };

  const hasPassword = user.auth_methods.includes('credentials');
  const canManagePasskeys = hasPassword || user.passkey_count > 0;
  const replaceLabel = t('userManagement.replaceBackupCodes', 'Replace backup codes');
  return (
    <>
      {hasPassword && (
        <>
          <button type="button" className="btn-secondary" disabled={loading} onClick={() => setShowPassword(true)}>
            {t('userManagement.changePassword')}
          </button>
          {user.mfa_enabled ? (
            <>
              <button type="button" className="btn-secondary" disabled={loading} onClick={() => setConfirm('replace')}>
                {replaceLabel}
              </button>
              <button type="button" className="btn-secondary account-danger" disabled={loading} onClick={() => setConfirm('disable')}>
                {t('userManagement.disableMfa')}
              </button>
            </>
          ) : (
            <button type="button" className="btn-primary" disabled={loading} onClick={() => loadDialog('mfa')}>
              {t('userManagement.enableMfa')}
            </button>
          )}
        </>
      )}
      {canManagePasskeys && (
        <button type="button" className="btn-secondary" disabled={loading} onClick={() => loadDialog('passkeys')}>
          {t('userManagement.managePasskeys')}
        </button>
      )}
      {showPassword && (
        <PasswordChangeModal onClose={() => setShowPassword(false)} onComplete={() => {
          setShowPassword(false);
          setMessage({ type: 'success', text: t('userManagement.passwordChangedSuccessfully') });
        }} />
      )}
      {setup && (
        <MFASetupModal mfaSetup={setup} onClose={() => setSetup(null)} onComplete={() => {
          setSetup(null);
          setMessage({ type: 'success', text: t('userManagement.mfaEnabledSuccessfully') });
          onRefresh();
        }} />
      )}
      {passkeys && <PasskeysModal initialPasskeys={passkeys} onClose={() => setPasskeys(null)} onRefresh={onRefresh} />}
      {confirm === 'disable' && (
        <ConfirmationModal
          title={t('userManagement.disableMfa')}
          message={t('userManagement.disableMfaConfirm')}
          confirmText={t('userManagement.disableMfa')}
          errorMessage={t('userManagement.failedToDisableMfa')}
          isDangerous requirePassword
          onClose={() => setConfirm(null)}
          onConfirm={async password => {
            await userManagementAPI.disableMFA(password);
            setMessage({ type: 'success', text: t('userManagement.mfaDisabledSuccessfully') });
            onRefresh();
          }}
        />
      )}
      {confirm === 'replace' && (
        <ConfirmationModal
          title={replaceLabel}
          message={t('userManagement.replaceBackupCodesConfirm', 'Your existing backup codes will stop working immediately.')}
          confirmText={replaceLabel}
          errorMessage={t('login.networkError')}
          isDangerous requirePassword
          onClose={() => setConfirm(null)}
          onConfirm={async password => {
            const { backupCodes } = await userManagementAPI.replaceBackupCodes(password);
            setCodes(backupCodes);
          }}
        />
      )}
      {codes && <BackupCodesModal codes={codes} onClose={() => setCodes(null)} />}
    </>
  );
}
