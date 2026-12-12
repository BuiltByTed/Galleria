import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ModalDialog } from '../../../ModalDialog';

interface InviteLinkModalProps {
  inviteUrl: string;
  userEmail: string;
  onClose: () => void;
}

export function InviteLinkModal({ inviteUrl, userEmail, onClose }: InviteLinkModalProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      setFailed(false);
    } catch {
      setCopied(false);
      setFailed(true);
      field.current?.focus();
      field.current?.select();
    }
  };

  return (
    <ModalDialog title={t('userManagement.invitationLink')} onClose={onClose}>
      <div className="generic-modal-content account-form">
        <strong>{userEmail}</strong>
        <p>{t('userManagement.shareLinkWithUser')}</p>
        <textarea
          ref={field}
          className="branding-input"
          aria-label={t('userManagement.invitationLink')}
          readOnly rows={4} value={inviteUrl}
          spellCheck={false} onFocus={event => event.currentTarget.select()}
        />
        {failed && <p role="alert" className="account-error">{t('login.copyFailed', 'Copy failed. Select the text and copy it manually.')}</p>}
        <div className="account-submit">
          <button type="button" className="btn-secondary" onClick={onClose}>{t('common.close')}</button>
          <button type="button" onClick={copy} className="btn-primary" aria-live="polite">
            {copied ? t('userManagement.copiedToClipboard') : t('userManagement.copyLink')}
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}
