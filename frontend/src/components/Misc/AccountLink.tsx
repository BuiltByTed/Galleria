import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { API_URL } from '../../config';
import { PasswordInput } from '../AdminPortal/PasswordInput';
import { CheckmarkIcon, EmailIcon, ErrorCircleIcon, LockIcon } from '../icons';
import './Account.css';

type Action = 'invite' | 'password-reset';

export default function AccountLink({ action }: { action: Action }) {
  const { token = '' } = useParams<{ token: string }>();
  // A new link must never inherit another recipient's identity or form fields.
  return <AccountLinkForm key={token} token={token} action={action} />;
}

function AccountLinkForm({ token, action }: { token: string; action: Action }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const invite = action === 'invite';
  const namespace = invite ? 'inviteSignup' : 'passwordResetComplete';
  const endpoint = `${API_URL}/api/auth-extended/${action}/${encodeURIComponent(token)}`;
  const [validation, setValidation] = useState<'checking' | 'valid' | 'invalid' | 'failed'>('checking');
  const [retry, setRetry] = useState(0);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState('');
  const submission = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const options: RequestInit = {
      signal: controller.signal, credentials: 'include',
      cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error',
    };
    async function validate() {
      // Both link types are generated from 32 random bytes as hex.
      if (!/^[a-f0-9]{64}$/i.test(token)) {
        setValidation('invalid');
        return;
      }
      if (invite) {
        try {
          const status = await fetch(`${API_URL}/api/auth/status`, options);
          if (status.ok && (await status.json())?.authenticated === true && !controller.signal.aborted) {
            navigate('/admin', { replace: true });
            return;
          }
        } catch {
          // The invitation endpoint still validates the link independently.
        }
      }
      if (controller.signal.aborted) return;
      try {
        const response = await fetch(endpoint, options);
        if (controller.signal.aborted) return;
        if (!response.ok) {
          setValidation([400, 404, 410].includes(response.status) ? 'invalid' : 'failed');
          return;
        }
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (data?.valid !== true || typeof data.email !== 'string' || !data.email.trim()) {
          setValidation('invalid');
          return;
        }
        setEmail(data.email);
        setValidation('valid');
      } catch {
        if (!controller.signal.aborted) setValidation('failed');
      }
    }
    void validate();
    return () => {
      controller.abort();
      submission.current?.abort();
    };
  }, [endpoint, invite, navigate, retry, token]);

  useEffect(() => {
    if (!success) return;
    const destination = invite ? '/admin?message=signup-complete' : '/admin?message=password-reset-complete';
    const timer = window.setTimeout(() => navigate(destination, { replace: true }), invite ? 0 : 2000);
    return () => window.clearTimeout(timer);
  }, [invite, navigate, success]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting || validation !== 'valid') return;
    if (invite && !name.trim()) return setError(t('inviteSignup.nameRequired'));
    if (password.length < 8) return setError(t(`${namespace}.passwordMinLength`));
    if (new TextEncoder().encode(password).length > 72) {
      return setError(t('oobe.errorPasswordTooLong', 'Password must be at most 72 bytes.'));
    }
    if (password !== confirmPassword) return setError(t(`${namespace}.passwordsDoNotMatch`));

    setError('');
    setSubmitting(true);
    const controller = new AbortController();
    submission.current = controller;
    const failed = t(invite ? 'inviteSignup.failedToComplete' : 'passwordResetComplete.failedToReset');
    try {
      const response = await fetch(`${endpoint}/complete`, {
        method: 'POST', credentials: 'include', referrerPolicy: 'no-referrer',
        redirect: 'error', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(invite ? { name: name.trim(), password } : { password }),
      });
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok || data?.success !== true) {
        setError(typeof data?.error === 'string' ? data.error : failed);
        return;
      }
      setPassword('');
      setConfirmPassword('');
      setSuccess(true);
    } catch {
      if (!controller.signal.aborted) setError(failed);
    } finally {
      if (!controller.signal.aborted) setSubmitting(false);
    }
  }

  if (validation === 'checking' || (success && invite)) {
    return (
      <div className="account-page" role="status">
        <p>{success ? t('passwordResetComplete.redirecting') : t(`${namespace}.validating`)}</p>
      </div>
    );
  }

  if (validation !== 'valid') {
    return (
      <div className="account-page">
        <div className="account-card" role="alert">
          <ErrorCircleIcon width={32} height={32} />
          {validation === 'failed' ? (
            <>
              <h1>{t(`${namespace}.failedToValidate`)}</h1>
              <button type="button" className="account-action" onClick={() => {
                setValidation('checking');
                setRetry(retry + 1);
              }}>{t('common.retry')}</button>
            </>
          ) : (
            <>
              <h1>{t(invite ? 'inviteSignup.invalidInvitation' : 'passwordResetComplete.invalidResetLink')}</h1>
              <p>{t(invite ? 'inviteSignup.invalidInvitationLink' : 'passwordResetComplete.invalidOrExpired')}</p>
              <Link replace className="account-action" to={invite ? '/' : '/reset-password'}>
                {t(invite ? 'inviteSignup.goToHomepage' : 'passwordResetComplete.requestNewLink')}
              </Link>
            </>
          )}
        </div>
      </div>
    );
  }

  if (success) {
    return (
      <div className="account-page">
        <div className="account-card" role="status">
          <CheckmarkIcon width={32} height={32} />
          <h1>{t('passwordResetComplete.success')}</h1>
          <p>{t('passwordResetComplete.successMessage')}</p>
          <p>{t('passwordResetComplete.redirecting')}</p>
          <Link replace to="/admin">{t('passwordResetComplete.signIn')}</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="account-page">
      <div className="account-card">
        {invite ? <EmailIcon width={32} height={32} /> : <LockIcon width={32} height={32} />}
        <h1>{t(invite ? 'inviteSignup.completeRegistration' : 'passwordResetComplete.setNewPassword')}</h1>
        <p>{t(`${namespace}.description`)}</p>
        <p className="account-note">
          {t(invite ? 'inviteSignup.signingUpAs' : 'passwordResetComplete.resettingPasswordFor')}
          <strong>{email}</strong>
        </p>
        <form onSubmit={handleSubmit} aria-busy={submitting}>
          {invite && (
            <div>
              <label htmlFor="account-name">{t('inviteSignup.fullName')}</label>
              <input id="account-name" autoComplete="name" type="text" value={name}
                onChange={e => setName(e.target.value)} placeholder={t('inviteSignup.yourName')}
                maxLength={200} required disabled={submitting} />
            </div>
          )}
          <div>
            <label htmlFor="new-password">{t(invite ? 'inviteSignup.password' : 'passwordResetComplete.newPassword')}</label>
            <PasswordInput id="new-password" autoComplete="new-password" value={password}
              onChange={e => setPassword(e.target.value)} required disabled={submitting} />
            <small>{t(`${namespace}.passwordMinLengthHint`)}</small>
          </div>
          <div>
            <label htmlFor="confirm-password">{t(invite ? 'inviteSignup.confirmPassword' : 'passwordResetComplete.confirmNewPassword')}</label>
            <PasswordInput id="confirm-password" autoComplete="new-password" value={confirmPassword}
              onChange={e => setConfirmPassword(e.target.value)} required disabled={submitting} />
          </div>
          {error && <p role="alert">{error}</p>}
          <button type="submit" className="account-action" disabled={submitting}>
            {invite
              ? t(submitting ? 'inviteSignup.creatingAccount' : 'inviteSignup.completeRegistration')
              : t(submitting ? 'passwordResetComplete.resetting' : 'passwordResetComplete.resetPassword')}
          </button>
        </form>
        <p>{t(invite ? 'inviteSignup.alreadyHaveAccount' : 'passwordResetComplete.rememberPassword')}{' '}
          <Link replace to="/admin">{t(`${namespace}.signIn`)}</Link>
        </p>
      </div>
    </div>
  );
}
