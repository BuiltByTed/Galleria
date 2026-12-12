import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ModalDialog } from './ModalDialog';
import { MFASetupModal } from './ConfigManager/sections/UserManagement/MFASetupModal';
import { userManagementAPI } from './ConfigManager/sections/UserManagement/utils';
import type { MFASetupData } from './ConfigManager/sections/UserManagement/types';

interface SecuritySetupPromptProps {
  userId: number;
  onComplete: () => void;
  onDismiss: () => void;
}

export default function SecuritySetupPrompt({ userId, onComplete, onDismiss }: SecuritySetupPromptProps) {
  const { t } = useTranslation();
  const [dontAskAgain, setDontAskAgain] = useState(false);
  const [mfaSetup, setMfaSetup] = useState<MFASetupData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleDismiss = () => {
    if (dontAskAgain) {
      try {
        localStorage.setItem(`security-setup-dismissed:${userId}`, 'true');
      } catch {
        // Browsers can deny access to storage. Dismiss for this session anyway.
      }
    }
    onDismiss();
  };

  const startSetup = async () => {
    setLoading(true);
    setError('');
    try {
      setMfaSetup(await userManagementAPI.startMFASetup());
    } catch {
      setError(t('userManagement.failedToStartMfaSetup'));
    } finally {
      setLoading(false);
    }
  };

  if (mfaSetup) {
    return <MFASetupModal mfaSetup={mfaSetup} onClose={() => setMfaSetup(null)} onComplete={onComplete} />;
  }

  return (
    <ModalDialog title={t('securitySetup.title').replace(/^🔐\s*/u, '')} busy={loading} onClose={handleDismiss}>
      <div className="generic-modal-content account-form">
        <p>{t('securitySetup.description')}</p>
        <section>
          <h3>{t('securitySetup.mfaTitle').replace(/^✓\s*/u, '')}</h3>
          <ul>
            <li>{t('securitySetup.mfaBenefit1')}</li>
            <li>{t('securitySetup.mfaBenefit2')}</li>
            <li>{t('securitySetup.mfaBenefit3')}</li>
          </ul>
        </section>
        <section>
          <h3>{t('securitySetup.passkeysTitle').replace(/^🔑\s*/u, '')}</h3>
          <ul>
            <li>{t('securitySetup.passkeysBenefit1')}</li>
            <li>{t('securitySetup.passkeysBenefit2')}</li>
            <li>{t('securitySetup.passkeysBenefit3')}</li>
          </ul>
        </section>
        <label className="account-row">
          <input type="checkbox" checked={dontAskAgain} onChange={e => setDontAskAgain(e.target.checked)} />
          {t('securitySetup.dontAskAgain')}
        </label>
        {error && <p className="account-error" role="alert">{error}</p>}
        <div className="account-submit">
          <button type="button" onClick={handleDismiss} className="btn-secondary" disabled={loading}>
            {t('securitySetup.maybeLater')}
          </button>
          <button type="button" onClick={startSetup} className="btn-primary" disabled={loading}>
            {loading ? t('securitySetup.starting') : t('securitySetup.setUpMfaNow')}
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}
