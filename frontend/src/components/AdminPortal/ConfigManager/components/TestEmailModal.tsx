/**
 * Test Email Modal
 * Allows admin to send a test email to verify SMTP configuration
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ModalDialog } from '../../ModalDialog';
import { API_URL } from '../../../../config';


interface TestEmailModalProps {
  onClose: () => void;
}

export const TestEmailModal: React.FC<TestEmailModalProps> = ({ onClose }) => {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const handleSendTest = async () => {
    if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)) {
      setResult({ type: 'error', message: t('testEmailModal.invalidEmail') });
      return;
    }

    setLoading(true);
    setResult(null);

    try {
      const res = await fetch(`${API_URL}/api/config/test-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email }),
      });

      await res.json(); // Consume response

      if (res.ok) {
        setResult({
          type: 'success',
          message: t('testEmailModal.successMessage'),
        });
      } else {
        setResult({
          type: 'error',
          message: t('testEmailModal.errorMessage'),
        });
      }
    } catch {
      setResult({
        type: 'error',
        message: t('testEmailModal.errorMessageDetail'),
      });
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalDialog title={t('testEmailModal.title')} onClose={onClose} maxWidth={500} busy={loading}>
      <form className="generic-modal-content" onSubmit={event => {
        event.preventDefault();
        if (!loading) handleSendTest();
      }}>
        <p style={{ marginBottom: '1.5rem', color: '#d1d5db', fontSize: '0.95rem' }}>
          {t('testEmailModal.description')}
        </p>

        <div style={{ marginBottom: '1.5rem' }}>
          <label htmlFor="test-email" className="branding-label">{t('testEmailModal.emailLabel')}</label>
          <input
            id="test-email" type="email" required maxLength={254}
            value={email}
            onChange={(e) => { setEmail(e.target.value); setResult(null); }}
            placeholder="your@email.com"
            className="branding-input"
            style={{ width: '100%' }}
            disabled={loading}
          />
        </div>

        {result && (
          <div role="status"
            style={{
              padding: '1rem',
              borderRadius: '6px',
              marginBottom: '1.5rem',
              background: result.type === 'success'
                ? 'rgba(74, 222, 128, 0.1)'
                : 'rgba(239, 68, 68, 0.1)',
              border: `1px solid ${result.type === 'success' ? 'rgba(74, 222, 128, 0.3)' : 'rgba(239, 68, 68, 0.3)'}`,
              color: result.type === 'success' ? '#4ade80' : '#ef4444',
              fontSize: '0.9rem',
            }}
          >
            {result.type === 'success' ? '✓ ' : '⚠ '}
            {result.message}
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem' }}>
          <button type="button" onClick={onClose} className="btn-secondary" disabled={loading}>
            {t('testEmailModal.close')}
          </button>
          <button
            type="submit"
            className="btn-primary"
            disabled={loading || !email}
          >
            {loading ? t('testEmailModal.sending') : t('testEmailModal.sendButton')}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
};

