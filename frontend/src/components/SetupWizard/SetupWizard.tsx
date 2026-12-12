import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../config';
import { PasswordInput } from '../AdminPortal/PasswordInput';
import { SUPPORTED_LANGUAGES } from '../LanguageSwitcher.languages';
import { CheckmarkIcon, UploadIcon } from '../icons';
import type { SetupStatus } from './types';
import './SetupWizard.css';

export default function SetupWizard() {
  const { t, i18n, ready } = useTranslation();
  const [loading, setLoading] = useState(true);
  const [setupStatus, setSetupStatus] = useState<SetupStatus | null>(null);
  const [retry, setRetry] = useState(0);
  const [step, setStep] = useState(1);
  const [error, setError] = useState('');
  const [siteName, setSiteName] = useState('');
  const [metaDescription, setMetaDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [avatarPreview, setAvatarPreview] = useState('');
  const [showLogo, setShowLogo] = useState(true);
  const [primaryColor, setPrimaryColor] = useState('#4ade80');
  const [secondaryColor, setSecondaryColor] = useState('#22c55e');
  const [authMethod, setAuthMethod] = useState<'google' | 'password'>('password');
  const [authorizedEmail, setAuthorizedEmail] = useState('');
  const [adminUsername, setAdminUsername] = useState('');
  const [adminName, setAdminName] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [adminPasswordConfirm, setAdminPasswordConfirm] = useState('');
  const [googleClientId, setGoogleClientId] = useState('');
  const [googleClientSecret, setGoogleClientSecret] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const google = authMethod === 'google';
  const destination = google ? `${API_URL}/api/auth/google` : '/admin';
  const language = i18n.resolvedLanguage || i18n.language?.split('-')[0] || 'en';

  useEffect(() => {
    const controller = new AbortController();
    async function checkStatus() {
      setLoading(true);
      try {
        const response = await fetch(`${API_URL}/api/setup/status`, {
          signal: controller.signal, cache: 'no-store',
        });
        if (!response.ok) return;
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (data?.setupComplete === true) {
          if (window.location.pathname !== '/') window.location.replace('/');
          else window.location.reload();
        } else if (data?.setupComplete === false) {
          setSetupStatus(data);
        }
      } catch {
        // Keep the form locked until the API confirms this is an unconfigured site.
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void checkStatus();
    return () => controller.abort();
  }, [retry]);

  useEffect(() => {
    if (step > 1) heading.current?.focus();
    if (step !== 4) return;
    const timer = window.setTimeout(() => window.location.replace(destination), 2000);
    return () => window.clearTimeout(timer);
  }, [step, destination]);

  useEffect(() => {
    if (!avatarFile) return;
    const reader = new FileReader();
    reader.onload = () => setAvatarPreview(String(reader.result));
    reader.readAsDataURL(avatarFile);
    return () => reader.abort();
  }, [avatarFile]);

  function handleAvatarChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    // The selected file is held in state. Reset so it can be selected again after removal.
    e.target.value = '';
    setAvatarPreview('');
    if (!file.type.startsWith('image/') || !file.size || file.size > 5 * 1024 * 1024) {
      setAvatarFile(null);
      setError(t('oobe.errorInvalidAvatar', 'Choose an image up to 5 MB.'));
      return;
    }
    setAvatarFile(file);
    setError('');
  }

  function accountError() {
    if (google) {
      if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(authorizedEmail.trim())) return t('oobe.errorInvalidEmail');
      if (!googleClientId.trim() || !googleClientSecret.trim()) return t('oobe.errorRequiredField');
    } else {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{2,63}$/.test(adminUsername.trim())) {
        return t('oobe.errorInvalidUsername', 'Use 3–64 letters, numbers, dots, underscores or hyphens. Start with a letter or number.');
      }
      if (!adminName.trim()) return t('oobe.errorRequiredField');
      if (adminPassword.length < 8) return t('oobe.errorPasswordTooShort');
      if (new TextEncoder().encode(adminPassword).length > 72) {
        return t('oobe.errorPasswordTooLong', 'Password must be at most 72 bytes.');
      }
      if (adminPassword !== adminPasswordConfirm) return t('oobe.errorPasswordMismatch');
    }
    return '';
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting || step === 4) return;
    setError('');
    const name = siteName.trim();
    if (!name) return setError(t('oobe.errorRequiredField'));
    if (step === 1) return setStep(2);
    const validationError = accountError();
    if (validationError) return setError(validationError);
    if (step === 2) return setStep(3);

    setSubmitting(true);
    try {
      // Setup routes lock after initialization. Give users the option to retry
      // a failed upload or remove the file and proceed without one.
      if (avatarFile) {
        const formData = new FormData();
        formData.append('avatar', avatarFile);
        const upload = await fetch(`${API_URL}/api/setup/upload-avatar`, {
          method: 'POST', body: formData, redirect: 'error',
        });
        if (!upload.ok || !(await upload.json()).success) {
          setError(t('albumsManager.uploadFailed'));
          return;
        }
      }

      const response = await fetch(`${API_URL}/api/setup/initialize`, {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          siteName: name, authMethod, primaryColor, secondaryColor, language,
          metaDescription: metaDescription.trim() || t('oobe.siteDescriptionPlaceholder', { siteName: name }),
          ...(google ? {
            authorizedEmail: authorizedEmail.trim(),
            googleClientId: googleClientId.trim(),
            googleClientSecret: googleClientSecret.trim(),
          } : {
            adminUsername: adminUsername.trim(),
            adminName: adminName.trim(),
            adminPassword,
          }),
        }),
      });

      const data = await response.json();
      if (!response.ok || data?.success !== true) {
        setError(typeof data?.error === 'string' ? data.error : t('oobe.setupError'));
        return;
      }
      setAdminPassword('');
      setAdminPasswordConfirm('');
      setGoogleClientSecret('');
      setStep(4);
    } catch {
      setError(t('common.networkError'));
    } finally {
      setSubmitting(false);
    }
  }

  if (loading || !ready || !setupStatus) {
    return (
      <main className="setup-wizard">
        {loading || !ready ? (
          <p role="status">{ready ? t('common.checkingSetupStatus') : t('common.loading')}</p>
        ) : (
          <div className="setup-status" role="alert">
            <h1>{t('oobe.setupError')}</h1>
            <p>{t('app.unableToConnect')}</p>
            <button type="button" onClick={() => setRetry(retry + 1)}>{t('oobe.tryAgain')}</button>
          </div>
        )}
      </main>
    );
  }

  const steps = [t('oobe.step1Title'), t('oobe.step2Title'), t('oobe.step3Title'), t('oobe.step4Title')];
  const titles = [t('oobe.basicInfoHeading'), t('oobe.accountHeading'), t('oobe.customizeHeading'), t('oobe.completeHeading')];
  const descriptions = [t('oobe.basicInfoDescription'), t('oobe.accountDescription'), t('oobe.customizeDescription'), t('oobe.completeDescription')];

  return (
    <main className="setup-wizard" lang={language}>
      <div className="setup-container">
        <div className="setup-sidebar">
          <div className="setup-brand">
            {showLogo && <img src="/icon-192.png" alt="" width="38" height="38" onError={() => setShowLogo(false)} />}
            <h1>Galleria</h1>
          </div>
          <p>{t('oobe.subtitle')}</p>
          <ol className="setup-progress">
            {steps.map((title, index) => (
              <li key={index} aria-current={step === index + 1 ? 'step' : undefined}
                className={step > index + 1 ? 'is-complete' : undefined}>
                <span className="setup-step-number" aria-hidden="true">{step > index + 1 ? <CheckmarkIcon width={16} height={16} /> : index + 1}</span>
                <span className="setup-step-label">{title}</span>
              </li>
            ))}
          </ol>
          <div className="setup-language">
            <label htmlFor="setup-language">{t('oobe.language')}</label>
            <select id="setup-language" aria-label={t('oobe.language')} value={language} disabled={submitting || step === 4}
              onChange={e => void i18n.changeLanguage(e.target.value).catch(() => setError(t('common.networkError')))}>
              {SUPPORTED_LANGUAGES.map(({ code, name }) => <option key={code} lang={code} value={code}>{name}</option>)}
            </select>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="setup-form" aria-busy={submitting}>
          <h2 ref={heading} tabIndex={-1}>{titles[step - 1]}</h2>
          <p>{descriptions[step - 1]}</p>

          {step === 1 && (
            <>
              <div>
                <label htmlFor="siteName">{t('oobe.siteNameLabel')} *</label>
                <input id="siteName" type="text" value={siteName} onChange={e => setSiteName(e.target.value)}
                  placeholder={t('oobe.siteNamePlaceholder')} required maxLength={200} aria-describedby="siteNameHint" autoFocus />
                <small id="siteNameHint">{t('oobe.siteNameHint')}</small>
              </div>
              <div>
                <label htmlFor="metaDescription">{t('oobe.siteDescriptionLabel')}</label>
                <textarea id="metaDescription" value={metaDescription} onChange={e => setMetaDescription(e.target.value)}
                  placeholder={siteName ? t('oobe.siteDescriptionPlaceholder', { siteName }) : t('oobe.siteDescriptionDefaultPlaceholder')}
                  rows={3} maxLength={500} aria-describedby="descriptionHint" />
                <small id="descriptionHint">{t('oobe.siteDescriptionHint')}</small>
              </div>
            </>
          )}

          {step === 2 && (
            <>
              <fieldset>
                <legend>{t('oobe.authMethodHint')}</legend>
                <div className="setup-row">
                  <label className="setup-choice">
                    <input type="radio" name="authMethod" value="password" checked={!google}
                      onChange={() => { setAuthMethod('password'); setError(''); }} />
                    <span>{t('oobe.authMethodPassword')}
                      <small>{t('oobe.authMethodUsernameDescription', 'Sign in with a username and password')}</small>
                    </span>
                  </label>
                  <label className="setup-choice">
                    <input type="radio" name="authMethod" value="google" checked={google}
                      onChange={() => { setAuthMethod('google'); setError(''); }} />
                    <span>{t('oobe.authMethodGoogle')}<small>{t('oobe.authMethodGoogleDescription')}</small></span>
                  </label>
                </div>
              </fieldset>

              <div className={google ? undefined : 'setup-row'}>
                <div>
                  <label htmlFor="loginIdentifier">{google ? t('oobe.emailLabel') : t('oobe.usernameLabel', 'Username')} *</label>
                  <input id="loginIdentifier" type={google ? 'email' : 'text'} name={google ? 'email' : 'username'}
                    autoComplete="username" autoCapitalize="none" spellCheck={false} required maxLength={google ? 254 : 64}
                    value={google ? authorizedEmail : adminUsername} aria-describedby="loginHint"
                    onChange={e => google ? setAuthorizedEmail(e.target.value) : setAdminUsername(e.target.value)}
                    placeholder={google ? 'john@example.com' : 'photographer'} />
                  <small id="loginHint">{google ? t('oobe.emailHint') : t('oobe.usernameHint', 'Choose a local username. No email address is needed.')}</small>
                </div>
                {!google && (
                  <div>
                    <label htmlFor="adminName">{t('oobe.fullNameLabel')} *</label>
                    <input type="text" id="adminName" value={adminName} onChange={e => setAdminName(e.target.value)}
                      placeholder="John Doe" autoComplete="name" required maxLength={200} aria-describedby="adminNameHint" />
                    <small id="adminNameHint">{t('oobe.fullNameHint')}</small>
                  </div>
                )}
              </div>
              {!google ? (
                <div className="setup-row">
                  <div>
                    <label htmlFor="adminPassword">{t('oobe.passwordLabel')} *</label>
                    <PasswordInput id="adminPassword" autoComplete="new-password" value={adminPassword}
                      onChange={e => setAdminPassword(e.target.value)} required />
                    <small>{t('oobe.passwordHint')}</small>
                  </div>
                  <div>
                    <label htmlFor="adminPasswordConfirm">{t('oobe.confirmPasswordLabel')} *</label>
                    <PasswordInput id="adminPasswordConfirm" autoComplete="new-password" value={adminPasswordConfirm}
                      onChange={e => setAdminPasswordConfirm(e.target.value)} required />
                  </div>
                </div>
              ) : (
                <>
                  <div className="setup-instructions">
                    <strong>{t('oobe.googleInstructions')}</strong>
                    <ol>
                      <li>{t('oobe.googleStep1')} <a href="https://console.cloud.google.com" target="_blank" rel="noopener noreferrer">{t('oobe.googleCloudConsole')}</a></li>
                      <li>{t('oobe.googleStep2')}</li>
                      <li>{t('oobe.googleStep4')}</li>
                      <li>{t('oobe.googleStep5')} <code>{API_URL || window.location.origin}/api/auth/google/callback</code></li>
                      <li>{t('oobe.googleStep6')}</li>
                    </ol>
                  </div>
                  <div>
                    <label htmlFor="googleClientId">{t('oobe.googleClientIdLabel')} *</label>
                    <input type="text" id="googleClientId" value={googleClientId} onChange={e => setGoogleClientId(e.target.value)}
                      placeholder="xxxxx.apps.googleusercontent.com" required autoComplete="off" spellCheck={false} />
                  </div>
                  <div>
                    <label htmlFor="googleClientSecret">{t('oobe.googleClientSecretLabel')} *</label>
                    <input type="password" id="googleClientSecret" value={googleClientSecret} onChange={e => setGoogleClientSecret(e.target.value)}
                      placeholder="GOCSPX-xxxxx" autoComplete="off" required />
                  </div>
                </>
              )}
            </>
          )}

          {step === 3 && (
            <>
              <fieldset disabled={submitting}>
                <legend>{t('oobe.colorsLabel')}</legend>
                <div className="setup-row">
                  <label className="setup-choice">
                    <input type="color" value={primaryColor} onChange={e => setPrimaryColor(e.target.value)} />
                    <span>{t('oobe.primaryColorLabel')}<small>{primaryColor.toUpperCase()}</small></span>
                  </label>
                  <label className="setup-choice">
                    <input type="color" value={secondaryColor} onChange={e => setSecondaryColor(e.target.value)} />
                    <span>{t('oobe.secondaryColorLabel')}<small>{secondaryColor.toUpperCase()}</small></span>
                  </label>
                </div>
                <small>{t('oobe.colorsHint')}</small>
              </fieldset>
              <fieldset disabled={submitting}>
                <legend>{t('oobe.avatarOptional')}</legend>
                <div className="setup-avatar">
                  {avatarPreview && <img src={avatarPreview} alt="" width="60" height="60" />}
                  <input type="file" id="avatar" accept="image/*" onChange={handleAvatarChange} aria-describedby="avatarHint" />
                  <label htmlFor="avatar"><UploadIcon />{avatarFile ? t('oobe.imageSelected') : t('oobe.chooseImage')}</label>
                  {avatarFile && (
                    <button type="button" onClick={() => { setAvatarFile(null); setAvatarPreview(''); setError(''); }}>
                      {t('oobe.remove')}
                    </button>
                  )}
                </div>
                <small id="avatarHint">{t('oobe.avatarHint')}</small>
              </fieldset>
            </>
          )}

          {error && <div className="setup-message" role="alert">{error}</div>}

          {step === 4 ? (
            <div className="setup-success" role="status">
              <CheckmarkIcon width={48} height={48} />
              <p>{t('oobe.completeSubtext')}</p>
              <a href={destination}>{t('passwordReset.signIn')}</a>
            </div>
          ) : (
            <div className="setup-actions">
              {step > 1 && <button type="button" disabled={submitting} onClick={() => { setError(''); setStep(step - 1); }}>
                {step === 2 ? t('oobe.backToBasicInfo') : t('oobe.backToAccount')}
              </button>}
              <button type="submit" disabled={submitting || !siteName.trim()}>
                {step === 1 ? t('oobe.nextCreateAccount') : step === 2 ? t('oobe.nextCustomize') :
                  submitting ? t('oobe.settingUp') : t('oobe.completeSetup')}
              </button>
            </div>
          )}
        </form>
        <div className="setup-help">
          <a href={`https://galleria.website/${language === 'tl' ? 'fil' : language}/docs/`} target="_blank" rel="noopener noreferrer">
            {t('oobe.documentation', 'Documentation')}
          </a>
        </div>
      </div>
    </main>
  );
}
