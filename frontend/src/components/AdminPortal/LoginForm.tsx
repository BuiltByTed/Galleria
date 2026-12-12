import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';
import { API_URL } from '../../config';
import { GoogleLogoIcon, HomeIcon, LockIcon } from '../icons/';
import { PasswordInput } from './PasswordInput';
import './LoginForm.css';

interface LoginFormProps {
  availableAuthMethods: {
    google: boolean;
    passkey: boolean;
    password: boolean;
  };
  onLoginSuccess: () => void | Promise<void>;
}

export default function LoginForm(props: LoginFormProps) {
  const { pathname } = useLocation();
  // A route change (including history navigation) must discard passwords and MFA state.
  return <LoginScreen key={pathname} {...props} pathname={pathname} />;
}

function LoginScreen({ availableAuthMethods, onLoginSuccess, pathname }: LoginFormProps & { pathname: string }) {
  const { t } = useTranslation();
  const passwordOnly = availableAuthMethods.password && !availableAuthMethods.google && !availableAuthMethods.passkey;
  const passwordForm = passwordOnly || (pathname === '/admin/login/password' && availableAuthMethods.password);
  const passkeyForm = pathname === '/admin/login/passkey' && availableAuthMethods.passkey;
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [mfaToken, setMfaToken] = useState('');
  const [requiresMFA, setRequiresMFA] = useState(false);
  const [backupMode, setBackupMode] = useState(false);
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  const validCode = backupMode ? /^[A-F0-9]{8}$/.test(mfaToken) : /^\d{6}$/.test(mfaToken);
  const handleCredentialsLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (request.current || (requiresMFA && !validCode)) return;
    request.current = new AbortController();
    const { signal } = request.current;
    setLoginError(null);
    setLoginLoading(true);
    try {
      const res = await fetch(`${API_URL}/api/auth-extended/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        signal,
        body: JSON.stringify({
          username: username.trim(),
          password,
          mfaToken: backupMode ? `${mfaToken.slice(0, 4)}-${mfaToken.slice(4)}` : mfaToken || undefined,
        }),
      });
      const data = await res.json();
      if (signal.aborted) return;
      if (!res.ok) {
        setMfaToken('');
        if (data.requiresMFA) {
          setRequiresMFA(true);
        } else {
          setLoginError(data.error || t('login.loginFailed'));
        }
        return;
      }
      setPassword('');
      setMfaToken('');
      setRequiresMFA(false);
      setBackupMode(false);
      await onLoginSuccess();
    } catch {
      if (!signal.aborted) setLoginError(t('login.networkError'));
    } finally {
      request.current = null;
      setLoginLoading(false);
    }
  };

  const handlePasskeyLogin = async () => {
    if (request.current) return;
    request.current = new AbortController();
    const { signal } = request.current;
    setLoginError(null);
    setLoginLoading(true);
    try {
      // Discoverable credentials are selected on the device. No identifier is needed.
      const optionsRes = await fetch(`${API_URL}/api/auth-extended/passkey/auth-options`, {
        method: 'POST',
        credentials: 'include',
        signal,
      });
      if (!optionsRes.ok) throw new Error(t('login.failedToGetAuthOptions'));
      const { sessionId, ...optionsJSON } = await optionsRes.json();
      const { startAuthentication } = await import('@simplewebauthn/browser');
      if (signal.aborted) return;
      const credential = await startAuthentication({ optionsJSON });
      if (signal.aborted) return;
      const verifyRes = await fetch(`${API_URL}/api/auth-extended/passkey/auth-verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        signal,
        body: JSON.stringify({ credential, sessionId }),
      });
      if (!verifyRes.ok) {
        const data = await verifyRes.json();
        setLoginError(data.error || t('login.passkeyAuthFailed'));
        return;
      }
      if (!signal.aborted) await onLoginSuccess();
    } catch (err) {
      if (signal.aborted) return;
      setLoginError(err instanceof Error && err.name === 'NotAllowedError'
        ? t('login.authCancelled') : t('login.passkeyAuthFailed'));
    } finally {
      request.current = null;
      setLoginLoading(false);
    }
  };

  return (
    <div className="auth-section account-login">
      <div className="auth-card">
        <div className="auth-icon" aria-hidden="true">
          <LockIcon width="36" height="36" />
        </div>
        <h2>{requiresMFA ? t('login.mfaRequired') : t('login.signInToGalleria')}</h2>
        {loginError && <div role="alert" className="login-error">{loginError}</div>}
        <div className="auth-actions">
          {passwordForm ? (
            <form onSubmit={handleCredentialsLogin} className="auth-form-full">
              {!requiresMFA ? (
                <>
                  <div className="auth-input-group">
                    <label htmlFor="login-username" className="auth-input-label">
                      {t('login.usernameOrEmail', 'Username or email')}
                    </label>
                    <input
                      type="text"
                      id="login-username"
                      name="username"
                      className="auth-input"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      required
                      autoComplete="username"
                      autoCapitalize="none"
                      spellCheck={false}
                      disabled={loginLoading}
                      autoFocus
                    />
                  </div>
                  <div className="auth-input-group">
                    <label htmlFor="login-password" className="auth-input-label">{t('login.password')}</label>
                    <PasswordInput
                      id="login-password"
                      className="auth-input"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required
                      autoComplete="current-password"
                      disabled={loginLoading}
                    />
                  </div>
                  <button type="submit" className="btn-login btn-login-full" disabled={loginLoading || !username.trim()}>
                    {loginLoading ? t('login.signingIn') : t('login.signIn')}
                  </button>
                  <Link to="/reset-password" className="login-link">{t('auth.forgotPassword')}</Link>
                </>
              ) : (
                <>
                  <p className="auth-description">
                    {!backupMode && t('login.mfaEnterCode')} <strong>{username}</strong>
                  </p>
                  <input type="text" name="username" value={username} autoComplete="username" readOnly hidden />
                  <div className="auth-input-group">
                    <label htmlFor="login-code" className="auth-input-label">
                      {backupMode ? t('login.backupCode', 'Backup code') : t('login.authenticationCode')}
                    </label>
                    <input
                      key={backupMode ? 'backup' : 'totp'}
                      type="text"
                      id="login-code"
                      className="auth-input mfa-token-input"
                      name={backupMode ? 'backup' : 'totp'}
                      value={mfaToken}
                      onChange={(e) => setMfaToken(backupMode
                        ? e.target.value.toUpperCase().replace(/[\s-]/g, '').slice(0, 8)
                        : e.target.value.replace(/\D/g, '').slice(0, 6))}
                      placeholder={backupMode ? 'XXXX-XXXX' : '000000'}
                      inputMode={backupMode ? 'text' : 'numeric'}
                      spellCheck={false}
                      required
                      autoComplete="one-time-code"
                      disabled={loginLoading}
                      autoFocus
                    />
                  </div>
                  <button type="submit" className="btn-login btn-login-full" disabled={loginLoading || !validCode}>
                    {loginLoading ? t('login.verifying') : t('login.verifyAndSignIn')}
                  </button>
                  <button type="button" className="login-link" disabled={loginLoading} onClick={() => {
                    setBackupMode(!backupMode);
                    setMfaToken('');
                    setLoginError(null);
                  }}>
                    {backupMode ? t('login.useAuthenticator', 'Use an authenticator code') : t('login.useBackupCode', 'Use a backup code')}
                  </button>
                </>
              )}
            </form>
          ) : (
            <>
              {!passkeyForm && availableAuthMethods.google && (
                <a href={`${API_URL}/api/auth/google`} className="btn-login btn-login-google">
                  <GoogleLogoIcon width="20" height="20" />
                  {t('login.signInWithGoogle')}
                </a>
              )}
              {availableAuthMethods.passkey && (
                <button type="button" onClick={handlePasskeyLogin} disabled={loginLoading} className="btn-login btn-login-passkey">
                  {loginLoading ? t('login.authenticating') : t('login.signInWithPasskey')}
                </button>
              )}
              {!passkeyForm && availableAuthMethods.password && (
                <Link to="/admin/login/password" className="btn-login btn-login-password">
                  {t('login.signInWithPassword')}
                </Link>
              )}
              {!Object.values(availableAuthMethods).some(Boolean) && (
                <>
                  <p role="alert">{t('login.networkError')}</p>
                  <button type="button" className="btn-login" onClick={() => window.location.reload()}>
                    {t('common.retry')}
                  </button>
                </>
              )}
            </>
          )}
          {passwordOnly && requiresMFA && (
            <button type="button" className="login-link" disabled={loginLoading} onClick={() => {
              setPassword('');
              setMfaToken('');
              setLoginError(null);
              setBackupMode(false);
              setRequiresMFA(false);
            }}>{t('common.back')}</button>
          )}
          {!passwordOnly && (passwordForm || passkeyForm) && <Link to="/admin/login" className="login-link">{t('common.back')}</Link>}
        </div>
        <div className="auth-return-link">
          <Link to="/" className="login-link">
            <HomeIcon width="18" height="18" />
            {t('login.returnToGallery')}
          </Link>
        </div>
      </div>
    </div>
  );
}
