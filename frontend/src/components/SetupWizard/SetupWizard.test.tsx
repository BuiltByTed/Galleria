import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import SetupWizard from './SetupWizard';
import translations from '../../i18n/locales/en.json';

vi.mock('../../config', () => ({ API_URL: '' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    ready: true,
    i18n: { language: 'en' },
    t: (key: string, fallback?: string) => key.split('.').reduce<unknown>((value, part) =>
      (value as Record<string, unknown>)?.[part], translations) || fallback || key,
  }),
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('asks for a local username by default and requires email only after Google opt-in', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ setupComplete: false, checks: {} }) }));
  const { container } = render(<SetupWizard />);
  fireEvent.change(await screen.findByLabelText(/Site Name/), { target: { value: 'Test Gallery' } });
  fireEvent.click(screen.getByRole('button', { name: /Next: Create Account/ }));
  const username = screen.getByLabelText(/Username/);
  expect(username.getAttribute('type')).toBe('text');
  expect(container.querySelector('input[type="email"]')).toBeNull();
  fireEvent.change(username, { target: { value: 'photographer' } });
  fireEvent.click(container.querySelector('input[value="google"]')!);
  expect(container.querySelector('#loginIdentifier')?.getAttribute('type')).toBe('email');
  expect(screen.getByText(`${window.location.origin}/api/auth/google/callback`)).toBeTruthy();
  fireEvent.click(container.querySelector('input[value="password"]')!);
  expect((screen.getByLabelText(/Username/) as HTMLInputElement).value).toBe('photographer');
  fireEvent.change(screen.getByLabelText(/Full Name/), { target: { value: 'Test Admin' } });
  fireEvent.change(container.querySelector('#adminPassword')!, { target: { value: 'test-password-123' } });
  fireEvent.change(container.querySelector('#adminPasswordConfirm')!, { target: { value: 'test-password-123' } });
  fireEvent.click(screen.getByRole('button', { name: /Next: Customize/ }));
  expect(screen.getByRole('button', { name: /Complete Setup/ })).toBeTruthy();
});

it('does not unlock setup when a status error contains setupComplete: false', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ setupComplete: false }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ setupComplete: false }));
  vi.stubGlobal('fetch', fetcher);
  render(<SetupWizard />);
  fireEvent.click(await screen.findByRole('button', { name: 'Try Again' }));
  expect(await screen.findByLabelText(/Site Name/)).toBeTruthy();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('validates password bytes and retries an optional upload before initializing with the chosen colors', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ setupComplete: false }))
    .mockResolvedValueOnce(Response.json({ error: 'invalid image' }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ success: true }));
  vi.stubGlobal('fetch', fetcher);
  render(<SetupWizard />);
  fireEvent.change(await screen.findByLabelText(/Site Name/), { target: { value: ' Gallery ' } });
  fireEvent.click(screen.getByRole('button', { name: /Next: Create Account/ }));
  fireEvent.change(screen.getByLabelText(/Username/), { target: { value: 'photographer' } });
  fireEvent.change(screen.getByLabelText(/Full Name/), { target: { value: 'Example' } });

  function enterPassword(value: string) {
    fireEvent.change(screen.getByLabelText(/^Password \*/), { target: { value } });
    fireEvent.change(screen.getByLabelText(/Confirm Password/), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: /Next: Customize/ }));
  }
  enterPassword('é'.repeat(37));
  expect(screen.getByRole('alert').textContent).toContain('72 bytes');
  enterPassword('é'.repeat(36));

  fireEvent.change(screen.getByLabelText(/Primary/), { target: { value: '#ffabcd' } });
  fireEvent.change(screen.getByLabelText(/Secondary/), { target: { value: '#654321' } });
  fireEvent.change(screen.getByLabelText('Choose Image'), {
    target: { files: [new File(['bad image'], 'avatar.png', { type: 'image/png' })] },
  });
  fireEvent.click(screen.getByRole('button', { name: /Complete Setup/ }));
  expect((await screen.findByRole('alert')).textContent).toEqual('Upload failed');
  expect(fetcher).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  fireEvent.click(screen.getByRole('button', { name: /Complete Setup/ }));
  expect(await screen.findByRole('heading', { name: 'Setup Complete!' })).toBeTruthy();
  expect(fetcher.mock.calls[2][0]).toBe('/api/setup/initialize');
  expect(JSON.parse(fetcher.mock.calls[2][1].body)).toMatchObject({
    siteName: 'Gallery', adminUsername: 'photographer', authMethod: 'password',
    primaryColor: '#ffabcd', secondaryColor: '#654321', language: 'en',
  });
});

it('uses Google sign-in directly and omits credentials belonging to the other method', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ setupComplete: false }))
    .mockResolvedValueOnce(Response.json({ success: true, requiresRestart: false }));
  vi.stubGlobal('fetch', fetcher);
  render(<SetupWizard />);
  fireEvent.change(await screen.findByLabelText(/Site Name/), { target: { value: 'Gallery' } });
  fireEvent.click(screen.getByRole('button', { name: /Next: Create Account/ }));
  fireEvent.change(screen.getByLabelText(/Username/), { target: { value: 'photographer' } });
  fireEvent.change(screen.getByLabelText(/^Password \*/), { target: { value: 'unused-password' } });
  fireEvent.click(screen.getByRole('radio', { name: /Google OAuth/ }));
  fireEvent.change(screen.getByLabelText(/Your Email Address/), { target: { value: 'guest@example.com' } });
  fireEvent.change(screen.getByLabelText(/Google Client ID/), { target: { value: 'client' } });
  fireEvent.change(screen.getByLabelText(/Google Client Secret/), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: /Next: Customize/ }));
  fireEvent.click(screen.getByRole('button', { name: /Complete Setup/ }));
  const signIn = await screen.findByRole('link', { name: 'Sign in' });
  expect(signIn.getAttribute('href')).toBe('/api/auth/google');
  expect(fetcher).toHaveBeenCalledTimes(2);
  const submitted = JSON.parse(fetcher.mock.calls[1][1].body);
  expect(submitted).toMatchObject({ authMethod: 'google', authorizedEmail: 'guest@example.com' });
  expect(submitted).not.toHaveProperty('adminUsername');
  expect(submitted).not.toHaveProperty('adminPassword');
});
