import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { startAuthentication } from '@simplewebauthn/browser';
import LoginForm from './LoginForm';

vi.mock('../../config', () => ({ API_URL: '' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@simplewebauthn/browser', () => ({ startAuthentication: vi.fn(async () => ({ id: 'test' })) }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

function login(path: string) {
  const onLoginSuccess = vi.fn();
  render(
    <MemoryRouter initialEntries={[path]}>
      <LoginForm availableAuthMethods={{ google: false, password: true, passkey: true }} onLoginSuccess={onLoginSuccess} />
    </MemoryRouter>
  );
  return onLoginSuccess;
}

it('allows a single-use backup code after the server requests MFA', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ requiresMFA: true }, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ success: true }));
  vi.stubGlobal('fetch', fetch);
  const onSuccess = login('/admin/login/password');
  expect(screen.getByRole('link', { name: 'auth.forgotPassword' }).getAttribute('href')).toBe('/reset-password');
  fireEvent.change(screen.getByLabelText('login.usernameOrEmail'), { target: { value: 'test' } });
  fireEvent.change(screen.getByLabelText('login.password'), { target: { value: 'password' } });
  fireEvent.click(screen.getByRole('button', { name: 'login.signIn' }));
  fireEvent.click(await screen.findByRole('button', { name: 'login.useBackupCode' }));
  fireEvent.change(screen.getByLabelText('login.backupCode'), { target: { value: 'ab12-cd34' } });
  fireEvent.click(screen.getByRole('button', { name: 'login.verifyAndSignIn' }));
  await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ username: 'test', password: 'password', mfaToken: 'AB12-CD34' });
});

it('discards passwords and the challenge when leaving the login screen', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ requiresMFA: true }, { status: 401 })));
  login('/admin/login/password');
  fireEvent.change(screen.getByLabelText('login.usernameOrEmail'), { target: { value: 'test' } });
  fireEvent.change(screen.getByLabelText('login.password'), { target: { value: 'password' } });
  fireEvent.click(screen.getByRole('button', { name: 'login.signIn' }));
  await screen.findByLabelText('login.authenticationCode');
  fireEvent.click(screen.getByRole('link', { name: 'common.back' }));
  fireEvent.click(screen.getByRole('link', { name: 'login.signInWithPassword' }));
  expect((screen.getByLabelText('login.password') as HTMLInputElement).value).toBe('');
});

it('uses discoverable passkeys without an email and keeps session cookies for both requests', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ sessionId: 'session', challenge: 'test' }))
    .mockResolvedValueOnce(Response.json({ success: true }));
  vi.stubGlobal('fetch', fetch);
  const onSuccess = login('/admin/login/passkey');
  fireEvent.click(screen.getByRole('button', { name: 'login.signInWithPasskey' }));
  await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
  expect(startAuthentication).toHaveBeenCalledWith({ optionsJSON: { challenge: 'test' } });
  expect(fetch.mock.calls[0][1].body).toBeUndefined();
  expect(fetch.mock.calls.map(call => call[1].credentials)).toEqual(['include', 'include']);
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ credential: { id: 'test' }, sessionId: 'session' });
});

it('opens the form directly for password-only accounts and lets them leave MFA', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ requiresMFA: true }, { status: 401 })));
  render(
    <MemoryRouter initialEntries={['/admin/login']}>
      <LoginForm availableAuthMethods={{ google: false, password: true, passkey: false }} onLoginSuccess={vi.fn()} />
    </MemoryRouter>
  );
  expect(screen.queryByText('login.signInWithPassword')).toBeNull();
  expect(screen.queryByText('common.back')).toBeNull();
  fireEvent.change(screen.getByLabelText('login.usernameOrEmail'), { target: { value: 'test' } });
  fireEvent.change(screen.getByLabelText('login.password'), { target: { value: 'password' } });
  fireEvent.click(screen.getByRole('button', { name: 'login.signIn' }));
  await screen.findByLabelText('login.authenticationCode');
  fireEvent.click(screen.getByRole('button', { name: 'common.back' }));
  expect((screen.getByLabelText('login.password') as HTMLInputElement).value).toBe('');
  expect(screen.queryByLabelText('login.authenticationCode')).toBeNull();
});
