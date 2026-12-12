import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ModalDialog } from '../../../ModalDialog';
import type { MFASetupData } from './types';
import { userManagementAPI } from './utils';
import './Account.css';

export function BackupCodesModal({ codes, onClose }: { codes: string[]; onClose: () => void }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      setCopied(true);
      setFailed(false);
    } catch {
      setFailed(true);
      setCopied(false);
    }
  };
  return (
    <ModalDialog title={t('login.backupCodes', 'Backup codes')} onClose={onClose} maxWidth={500}>
      <div className="generic-modal-content account-form">
        <p>{t('login.saveBackupCodes', 'Save these single-use backup codes somewhere safe. You won’t see them again.')}</p>
        <div className="account-secret account-codes" dir="ltr">
          {codes.map(code => <code key={code}>{code}</code>)}
        </div>
        {failed && <p className="account-error" role="alert">{t('login.copyFailed', 'Copy failed. Select the text and copy it manually.')}</p>}
        <div className="account-submit">
          <button className="btn-secondary" type="button" onClick={copy} aria-live="polite">
            {copied ? t('userManagement.copiedToClipboard') : t('userManagement.copy')}
          </button>
          <button className="btn-primary" type="button" onClick={onClose}>{t('common.close')}</button>
        </div>
      </div>
    </ModalDialog>
  );
}

interface MFASetupModalProps {
  mfaSetup: MFASetupData;
  onClose: () => void;
  onComplete: () => void;
}

export function MFASetupModal({ mfaSetup, onClose, onComplete }: MFASetupModalProps) {
  const { t } = useTranslation();
  const [token, setToken] = useState('');
  const [loading, setLoading] = useState(false);
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState('');

  const verify = async (event: React.FormEvent) => {
    event.preventDefault();
    if (loading || token.length !== 6) return;
    setLoading(true);
    setError('');
    try {
      await userManagementAPI.completeMFASetup(mfaSetup.setupToken, token);
      setVerified(true);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t('userManagement.invalidVerificationCode'));
      setToken('');
    } finally {
      setLoading(false);
    }
  };

  if (verified) return <BackupCodesModal codes={mfaSetup.backupCodes} onClose={onComplete} />;

  return (
    <ModalDialog title={t('userManagement.enableTwoFactorAuthentication')} onClose={onClose} busy={loading}>
      <form onSubmit={verify} className="generic-modal-content account-form">
        <p>{t('userManagement.scanQrCodeDescription')}</p>
        <img src={mfaSetup.qrCode} alt={t('userManagement.mfaQrCode')} className="account-qr" />
        <code className="account-secret" dir="ltr">{mfaSetup.secret}</code>
        <div>
          <label className="branding-label" htmlFor="setup-code">{t('userManagement.enterVerificationCode')}</label>
          <input
            id="setup-code"
            type="text"
            inputMode="numeric"
            value={token}
            onChange={(e) => setToken(e.target.value.replace(/\D/g, '').slice(0, 6))}
            placeholder="000000"
            className="branding-input account-token"
            autoComplete="one-time-code"
            required
            disabled={loading}
          />
        </div>
        {error && <p className="account-error" role="alert">{error}</p>}
        <div className="account-submit">
          <button type="button" onClick={onClose} className="btn-secondary" disabled={loading}>{t('common.cancel')}</button>
          <button type="submit" className="btn-primary" disabled={loading || token.length !== 6}>
            {loading ? t('userManagement.verifying') : t('userManagement.enableMfa')}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}
