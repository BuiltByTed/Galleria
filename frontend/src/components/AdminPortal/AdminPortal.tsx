import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../config';
import { useAuth } from '../../contexts/AuthContext';
import { fetchWithRateLimitCheck } from '../../utils/fetchWrapper';
import { trackLoginSucceeded, trackLogout, trackAdminTabChange } from '../../utils/analytics';
import { getActiveTab } from '../../utils/adminHelpers';
import { error as logError } from '../../utils/logger';
import { LogoutIcon, ImageIcon, BarChartIcon, SettingsIcon, UserIcon } from '../icons/';
import packageJson from '../../../../package.json';
import './AdminPortal.css';
import type { User, ExternalLink, BrandingConfig, Album, AlbumFolder } from './types';
import AlbumsManager from './AlbumsManager';
import ConfigManagerV2 from './ConfigManagerV2';
import { ProfileSection } from './ConfigManager/sections/ProfileSection';
import SecuritySetupPrompt from './SecuritySetupPrompt';
import LoginForm from './LoginForm';

const Metrics = lazy(() => import('./Metrics/Metrics'));

interface Message {
  type: 'success' | 'error';
  text: string;
}

type SetMessage = (message: Message) => void;

function shouldPrompt(user: User) {
  if (user.mfa_enabled || user.passkey_enabled || !user.auth_methods?.includes('credentials')
    || user.auth_methods.includes('google')) return false;
  try {
    return localStorage.getItem(`security-setup-dismissed:${user.id}`) !== 'true';
  } catch {
    return true;
  }
}

async function readApi<T,>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetchWithRateLimitCheck(`${API_URL}/api/${path}`, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error(`Failed to fetch ${path} (${response.status})`);
  return response.json();
}

// A late response must never replace a newer edit or a subsequent reload.
function useAdminData<T,>(load: (signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const reload = useCallback(async () => {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setFailed(false);
    try {
      const value = await load(request.signal);
      if (!request.signal.aborted) setData(value);
    } catch (err) {
      if (request.signal.aborted) return;
      logError('Failed to load admin data:', err);
      setFailed(true);
    }
  }, [load]);

  useEffect(() => {
    void reload();
    return () => pending.current?.abort();
  }, [reload]);

  return { data, setData, failed, reload };
}

function Loading() {
  const { t } = useTranslation();
  return (
    <div role="status" className="loading-container">
      <div className="loading-spinner" />
      <p>{t('adminPortal.loadingSettings')}</p>
    </div>
  );
}

function Retry({ retry, message }: { retry: () => void; message: string }) {
  const { t } = useTranslation();
  return (
    <div role="alert" className="admin-retry">
      <span>{message}</span>
      <button type="button" onClick={retry} className="btn-secondary">{t('common.retry')}</button>
    </div>
  );
}

async function readAlbums(signal: AbortSignal) {
  const data = await readApi<{ albums: Album[]; folders: AlbumFolder[] } | (Album | string)[]>('albums', signal);
  // Existing gallery installations may serve the older flat list.
  if (Array.isArray(data)) {
    return {
      albums: data.map(album => typeof album === 'string' ? { name: album, published: true } : album),
      folders: [],
    };
  }
  if (!Array.isArray(data.albums) || !Array.isArray(data.folders)) throw new Error('Invalid album response');
  return data;
}

function AdminAlbums({ user, setMessage }: { user: User; setMessage: SetMessage }) {
  const { t } = useTranslation();
  const { data, reload, failed } = useAdminData(readAlbums);

  useEffect(() => {
    const onAlbumsUpdated = (event: Event) => {
      if (!(event as CustomEvent).detail?.skipReload) void reload();
    };
    window.addEventListener('albums-updated', onAlbumsUpdated);
    return () => window.removeEventListener('albums-updated', onAlbumsUpdated);
  }, [reload]);

  return (
    <>
      {failed && <Retry retry={reload} message={t('common.networkError')} />}
      {!data && !failed && <Loading />}
      {data && (
        <AlbumsManager
          albums={data.albums}
          folders={data.folders}
          loadAlbums={reload}
          setMessage={setMessage}
          userRole={user.role}
        />
      )}
    </>
  );
}

async function readLinks(signal: AbortSignal) {
  const data = await readApi<{ links: ExternalLink[] }>('external-links', signal);
  if (!Array.isArray(data.links)) throw new Error('Invalid links response');
  return data.links;
}

async function readBranding(signal: AbortSignal) {
  const data = await readApi<BrandingConfig>('branding', signal);
  if (typeof data.siteName !== 'string') throw new Error('Invalid branding response');
  return data;
}

function AdminSettings({ setMessage }: { setMessage: SetMessage }) {
  const { t } = useTranslation();
  const branding = useAdminData(readBranding);
  const links = useAdminData(readLinks);
  // Initialize each editable snapshot from the saved data, never an empty placeholder.
  const retry = () => {
    if (branding.failed) void branding.reload();
    if (links.failed) void links.reload();
  };

  return (
    <>
      {(branding.failed || links.failed) && <Retry retry={retry} message={t('adminPortal.failedToLoadConfig')} />}
      {branding.data && links.data ? (
        <ConfigManagerV2
          setMessage={setMessage}
          branding={branding.data}
          setBranding={branding.setData}
          loadBranding={branding.reload}
          externalLinks={links.data}
          setExternalLinks={links.setData}
        />
      ) : !branding.failed && !links.failed && <Loading />}
    </>
  );
}

async function readMetricsEnabled(signal: AbortSignal) {
  const config = await readApi<{ analytics?: { openobserve?: { enabled?: boolean } } }>('config', signal);
  return config.analytics?.openobserve?.enabled === true;
}

async function noMetrics() {
  return false;
}

function AdminWorkspace({ user, setMessage }: { user: User; setMessage: SetMessage }) {
  const { t } = useTranslation();
  const { logout } = useAuth();
  const { pathname } = useLocation();
  const [loggingOut, setLoggingOut] = useState(false);
  const activeTab = getActiveTab(pathname);
  const admin = user.role === 'admin';
  const { data: metricsEnabled, failed, reload } = useAdminData(admin ? readMetricsEnabled : noMetrics);

  useEffect(() => {
    if (!admin) return;
    window.addEventListener('config-updated', reload);
    return () => window.removeEventListener('config-updated', reload);
  }, [admin, reload]);

  useEffect(() => {
    trackAdminTabChange(activeTab);
  }, [activeTab]);

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      await logout();
    } catch (err) {
      logError('Logout error:', err);
      setMessage({ type: 'error', text: t('adminPortal.logoutFailed', 'Sign-out failed. Please try again.') });
      setLoggingOut(false);
      return;
    }
    trackLogout();
    window.location.replace('/');
  };

  if (activeTab === 'profile' && admin) return <Navigate to="/admin/settings" replace />;
  if (activeTab === 'config' && !admin) return <Navigate to="/admin/profile" replace />;
  if (activeTab === 'metrics' && (!admin || metricsEnabled === false)) return <Navigate to="/admin/albums" replace />;

  const tabs = [
    { key: 'albums', path: '/admin/albums', label: t('adminPortal.albums'), Icon: ImageIcon },
    ...(metricsEnabled || activeTab === 'metrics'
      ? [{ key: 'metrics', path: '/admin/metrics', label: t('adminPortal.metrics'), Icon: BarChartIcon }]
      : []),
    admin
      ? { key: 'config', path: '/admin/settings', label: t('adminPortal.settings'), Icon: SettingsIcon }
      : { key: 'profile', path: '/admin/profile', label: t('adminPortal.profile'), Icon: UserIcon },
  ];

  return (
    <>
      <div className="admin-header">
        <nav className="admin-tabs">
          {tabs.map(({ key, path, label, Icon }) => (
            <Link
              key={key}
              to={path}
              className={`tab-button${activeTab === key ? ' active' : ''}`}
              aria-current={activeTab === key ? 'page' : undefined}
            >
              <Icon width="19" height="19" />
              {label}
            </Link>
          ))}
        </nav>
        <button
          type="button"
          className="btn-logout"
          disabled={loggingOut}
          onClick={handleLogout}
          aria-label={t('adminPortal.logout')}
          title={t('adminPortal.logout')}
        >
          <LogoutIcon width="18" height="18" />
          <span>{t('adminPortal.logout')}</span>
        </button>
      </div>

      {activeTab === 'metrics' && (
        failed ? <Retry retry={reload} message={t('adminPortal.failedToLoadConfig')} /> :
          <Suspense fallback={<Loading />}>{metricsEnabled ? <Metrics /> : <Loading />}</Suspense>
      )}
      {activeTab === 'albums' && <AdminAlbums user={user} setMessage={setMessage} />}
      {activeTab === 'config' && <AdminSettings setMessage={setMessage} />}
      {activeTab === 'profile' && (
        <div className="admin-content">
          <ProfileSection setMessage={setMessage} />
        </div>
      )}

      <div className="galleria-footer">
        <span className="footer-text">
          <a href="https://galleria.website" target="_blank" rel="noopener noreferrer" className="footer-galleria-link">
            Galleria
          </a>
          {' '}v{packageJson.version}
        </span>
      </div>
    </>
  );
}

export default function AdminPortal() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { user, isLoading, availableAuthMethods, checkAuth } = useAuth();
  const [messages, setMessages] = useState<(Message & { id: number })[]>([]);
  const [promptFor, setPromptFor] = useState<number | null>(null);
  const messageTimers = useRef(new Set<number>());
  const lastNotice = useRef<string | null>(null);
  const loginPath = location.pathname.startsWith('/admin/login');

  const removeMessage = useCallback((id: number) => {
    window.clearTimeout(id);
    messageTimers.current.delete(id);
    setMessages(prev => prev.filter(message => message.id !== id));
  }, []);

  const addMessage = useCallback((message: Message) => {
    const id = window.setTimeout(() => removeMessage(id), 5000);
    messageTimers.current.add(id);
    setMessages(prev => [{ ...message, id }, ...prev]);
  }, [removeMessage]);

  useEffect(() => {
    const timers = messageTimers.current;
    return () => {
      for (const id of timers) window.clearTimeout(id);
      timers.clear();
    };
  }, []);

  useEffect(() => {
    if (isLoading) return;
    if (user && loginPath) {
      navigate('/admin/albums', { replace: true });
    } else if (!user && !loginPath) {
      navigate({ pathname: '/admin/login', search: location.search }, { replace: true });
    }
  }, [user, loginPath, isLoading, location.search, navigate]);

  useEffect(() => {
    if (!loginPath || isLoading || lastNotice.current === location.key) return;
    const params = new URLSearchParams(location.search);
    const message = params.get('message');
    if (message !== 'signup-complete' && message !== 'password-reset-complete') return;
    lastNotice.current = location.key;
    addMessage({
      type: 'success',
      text: message === 'signup-complete'
        ? t('inviteSignup.success', 'Account created. You can now sign in.')
        : t('passwordResetComplete.successMessage'),
    });
    params.delete('message');
    navigate({ pathname: location.pathname, search: params.toString() }, { replace: true });
  }, [addMessage, isLoading, location, loginPath, navigate, t]);

  const handleLoginSuccess = async () => {
    const next = await checkAuth();
    if (!next.authenticated || !next.user) throw new Error('Unable to verify sign-in');
    if (shouldPrompt(next.user)) setPromptFor(next.user.id);
    trackLoginSucceeded();
  };

  return (
    <div className="admin-portal">
      <div className="admin-container">
        {isLoading ? <Loading /> : user ? (
          <AdminWorkspace key={`${user.id}:${user.role}`} user={user} setMessage={addMessage} />
        ) : (
          <LoginForm
            availableAuthMethods={availableAuthMethods ?? { google: false, passkey: false, password: false }}
            onLoginSuccess={handleLoginSuccess}
          />
        )}
        {user && promptFor === user.id && (
          <SecuritySetupPrompt
            userId={user.id}
            onComplete={async () => {
              setPromptFor(null);
              await checkAuth();
            }}
            onDismiss={() => setPromptFor(null)}
          />
        )}
        <div className="toast-container">
          {messages.map(message => (
            <div key={message.id} role={message.type === 'error' ? 'alert' : 'status'} className={`toast toast-${message.type}`}>
              <div className="toast-content">
                <span className="toast-icon" aria-hidden="true">{message.type === 'success' ? '✓' : '⚠'}</span>
                <span className="toast-text">{message.text}</span>
                <button type="button" className="toast-close" onClick={() => removeMessage(message.id)} aria-label={t('common.dismiss')}>
                  ×
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
