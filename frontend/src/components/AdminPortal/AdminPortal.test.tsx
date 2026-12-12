import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import AdminPortal from './AdminPortal';
import type { User } from './types';

const auth = vi.hoisted(() => ({
  user: null as User | null,
  isLoading: false,
  logout: vi.fn(),
  checkAuth: vi.fn(),
}));

vi.mock('../../config', () => ({ API_URL: '' }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('../../utils/analytics', () => ({
  trackAdminTabChange: vi.fn(), trackLoginSucceeded: vi.fn(), trackLogout: vi.fn(),
}));
vi.mock('../../utils/logger', () => ({ error: vi.fn() }));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('./LoginForm', () => ({ default: () => <p>Sign in</p> }));
vi.mock('./AlbumsManager', () => ({ default: () => <p>Album editor</p> }));
vi.mock('./Metrics/Metrics', () => ({ default: () => <p>Metrics dashboard</p> }));
vi.mock('./ConfigManagerV2', () => ({
  default: ({ externalLinks }: { externalLinks: { title: string }[] }) => <p>Settings {externalLinks[0]?.title}</p>,
}));
vi.mock('./ConfigManager/sections/ProfileSection', () => ({ ProfileSection: () => <p>Profile</p> }));
vi.mock('./SecuritySetupPrompt', () => ({ default: () => <p>Security setup</p> }));

const admin: User = { id: 42, email: 'admin@example.com', name: 'Admin', role: 'admin' };
const mount = (path: string) => render(<MemoryRouter initialEntries={[path]}><AdminPortal /></MemoryRouter>);

afterEach(() => {
  auth.user = null;
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('shows reset feedback at login and avoids protected requests before authentication', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  mount('/admin/login?message=password-reset-complete');
  await screen.findByText('passwordResetComplete.successMessage');
  expect(fetch).not.toHaveBeenCalled();
});

it('shows access-appropriate content without fetching admin config for a viewer', async () => {
  auth.user = { ...admin, role: 'viewer' };
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  mount('/admin/settings/users');
  await screen.findByText('Profile');
  expect(fetch).not.toHaveBeenCalled();
});

it('preserves direct metrics navigation until configuration is available', async () => {
  auth.user = admin;
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ analytics: { openobserve: { enabled: true } } }));
  vi.stubGlobal('fetch', fetch);
  mount('/admin/metrics');
  await screen.findByText('Metrics dashboard');
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0][0]).toBe('/api/config');
});

it('never initializes settings with an empty list on a failed load and can retry', async () => {
  auth.user = admin;
  let attempts = 0;
  const fetch = vi.fn(async (path: string) => {
    if (path === '/api/config') return Response.json({});
    if (path === '/api/branding') return Response.json({ siteName: 'Gallery' });
    if (path === '/api/external-links' && ++attempts === 1) return new Response(null, { status: 503 });
    return Response.json({ links: [{ title: 'Portfolio', url: '/work' }] });
  });
  vi.stubGlobal('fetch', fetch);
  mount('/admin/settings/links');
  await screen.findByText('adminPortal.failedToLoadConfig');
  expect(screen.queryByText(/^Settings/)).toBeNull();
  fireEvent.click(screen.getByText('common.retry'));
  await screen.findByText('Settings Portfolio');
  expect(attempts).toBe(2);
});

it('keeps the session visible if the server fails to confirm logout', async () => {
  auth.user = { ...admin, role: 'viewer' };
  auth.logout.mockRejectedValueOnce(new Error('Offline'));
  mount('/admin/profile');
  fireEvent.click(screen.getByRole('button', { name: 'adminPortal.logout' }));
  await screen.findByText('adminPortal.logoutFailed');
  expect(screen.getByText('Profile')).toBeTruthy();
  expect(auth.logout).toHaveBeenCalledOnce();
});
