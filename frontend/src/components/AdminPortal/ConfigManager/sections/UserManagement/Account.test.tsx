import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { startRegistration } from '@simplewebauthn/browser';
import SecuritySetupPrompt from '../../../SecuritySetupPrompt';
import { ProfileSection } from '../ProfileSection';
import UserManagementSection from '../UserManagementSection';
import { useState } from 'react';

vi.mock('../../../../../config', () => ({ API_URL: '' }));
vi.mock('../../../../../utils/analytics', () => ({
  trackUserInvited: vi.fn(), trackUserDeleted: vi.fn(), trackUserRoleChanged: vi.fn(),
  trackMFAReset: vi.fn(), trackPasswordResetSent: vi.fn(),
}));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@simplewebauthn/browser', () => ({ startRegistration: vi.fn(async () => ({ id: 'generated' })) }));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

const user = {
  id: 1, role: 'viewer', name: 'Photographer', email: 'viewer@example.com', auth_methods: ['credentials'],
  is_active: true, passkey_count: 0, mfa_enabled: false,
};
const admin = { ...user, id: 2, role: 'admin', email: 'admin@example.com' };
const setup = { secret: 'secret', setupToken: 'token', qrCode: 'qr', backupCodes: ['AB12-34CD'] };

function directory() {
  function Mounted() {
    const [buttons, setButtons] = useState<React.ReactNode>(null);
    return <MemoryRouter>{buttons}<UserManagementSection setMessage={vi.fn()} setActionButtons={setButtons} /></MemoryRouter>;
  }
  return render(<Mounted />);
}

it('lets a viewer enroll, verifies with only the setup token and TOTP, then displays recovery codes', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ authenticated: true, user }))
    .mockResolvedValueOnce(Response.json(setup))
    .mockResolvedValueOnce(Response.json({ success: true }))
    .mockResolvedValueOnce(Response.json({ authenticated: true, user: { ...user, mfa_enabled: true } }));
  vi.stubGlobal('fetch', fetch);
  render(<ProfileSection setMessage={vi.fn()} />);
  fireEvent.click(await screen.findByText('userManagement.enableMfa'));
  fireEvent.change(await screen.findByLabelText('userManagement.enterVerificationCode'), { target: { value: '123 456' } });
  expect(screen.queryByText(setup.backupCodes[0])).toBeNull();
  fireEvent.click(within(screen.getByRole('dialog')).getByText('userManagement.enableMfa'));
  await screen.findByText(setup.backupCodes[0]);
  expect(fetch.mock.calls[2][0]).toBe('/api/auth-extended/mfa/verify-setup');
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ token: '123456', setupToken: 'token' });
  fireEvent.click(screen.getByText('common.close'));
  await screen.findByText('userManagement.disableMfa');
  expect(screen.queryByText(setup.backupCodes[0])).toBeNull();
});

it('clears password fields after cancellation and rejects a password above the bcrypt byte limit locally', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ authenticated: true, user }));
  vi.stubGlobal('fetch', fetch);
  render(<ProfileSection setMessage={vi.fn()} />);
  fireEvent.click(await screen.findByText('userManagement.changePassword'));
  fireEvent.change(screen.getByLabelText('userManagement.currentPassword'), { target: { value: 'current' } });
  for (const key of ['newPassword', 'confirmNewPassword']) {
    fireEvent.change(screen.getByLabelText(`userManagement.${key}`), { target: { value: 'ü'.repeat(37) } });
  }
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'userManagement.changePassword' }));
  await screen.findByText('userManagement.passwordMaxBytes');
  expect(fetch).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText('common.cancel'));
  fireEvent.click(screen.getByText('userManagement.changePassword'));
  expect((screen.getByLabelText('userManagement.currentPassword') as HTMLInputElement).value).toBe('');
});

it('uses SimpleWebAuthn registration options and keeps the passkey manager open while refreshing', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ authenticated: true, user }))
    .mockResolvedValueOnce(Response.json({ passkeys: [] }))
    .mockResolvedValueOnce(Response.json({ challenge: 'challenge' }))
    .mockResolvedValueOnce(Response.json({ success: true }))
    .mockResolvedValueOnce(Response.json({ authenticated: true, user: { ...user, passkey_count: 1 } }))
    .mockResolvedValueOnce(Response.json({ passkeys: [{ id: 'generated', name: 'Mobile', created_at: '2026-01-02' }] }));
  vi.stubGlobal('fetch', fetch);
  render(<ProfileSection setMessage={vi.fn()} />);
  fireEvent.click(await screen.findByText('userManagement.managePasskeys'));
  fireEvent.change(await screen.findByLabelText('userManagement.registerNewPasskey'), { target: { value: ' Mobile ' } });
  fireEvent.click(screen.getByText('userManagement.register'));
  await screen.findByText('Mobile');
  expect(startRegistration).toHaveBeenCalledWith({ optionsJSON: { challenge: 'challenge' } });
  expect(JSON.parse(fetch.mock.calls[3][1].body)).toEqual({ name: 'Mobile', credential: { id: 'generated' } });
  fireEvent.click(screen.getByText('userManagement.remove'));
  fireEvent.click(screen.getByText('common.cancel'));
  expect(fetch).toHaveBeenCalledTimes(6);
});

it('requires confirmation for role changes and prevents self-deletion', async () => {
  const fetch = vi.fn(async (url: string) => {
    if (url === '/api/auth/status') return Response.json({ authenticated: true, user: admin });
    if (url === '/api/auth-extended/users') return Response.json({ users: [admin, user] });
    return Response.json({ email: { enabled: true } });
  });
  vi.stubGlobal('fetch', fetch);
  directory();
  const select = await screen.findByRole('combobox');
  expect(screen.getAllByText('common.delete')).toHaveLength(1);
  fireEvent.change(select, { target: { value: 'admin' } });
  expect(fetch).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByRole('button', { name: 'userManagement.changeRole' }));
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/auth-extended/users/1/role',
    expect.objectContaining({ method: 'PATCH', body: '{"role":"admin"}' })));
});

it('saves only the nested SMTP banner flag and offers an explicit manual invite link', async () => {
  const fetch = vi.fn(async (url: string) => {
    if (url === '/api/auth/status') return Response.json({ authenticated: true, user: admin });
    if (url === '/api/auth-extended/users') return Response.json({ users: [admin] });
    if (url === '/api/auth-extended/invite') return Response.json({ inviteUrl: 'https://galleria.test/invite/sample', emailSent: false });
    return Response.json({ email: { enabled: false } });
  });
  vi.stubGlobal('fetch', fetch);
  directory();
  fireEvent.click(await screen.findByText('common.dismiss'));
  fireEvent.click(await screen.findByText('userManagement.inviteUser'));
  expect(fetch).toHaveBeenCalledWith('/api/config', expect.objectContaining({
    method: 'PUT', body: '{"environment":{"features":{"smtpBannerDismissed":true}}}',
  }));
  fireEvent.change(screen.getByLabelText('userManagement.email'), { target: { value: 'new@example.com' } });
  fireEvent.click(screen.getByText('userManagement.createInviteLink'));
  const field = await screen.findByDisplayValue('https://galleria.test/invite/sample');
  fireEvent.click(screen.getByText('userManagement.copyLink'));
  await screen.findByText('login.copyFailed');
  expect(document.activeElement).toBe(field);
});

it('requires the current password to replace backup codes and clears the modal after use', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ authenticated: true, user: { ...user, mfa_enabled: true } }))
    .mockResolvedValueOnce(Response.json({ backupCodes: ['1234-ABCD'] }));
  vi.stubGlobal('fetch', fetch);
  render(<ProfileSection setMessage={vi.fn()} />);
  fireEvent.click(await screen.findByText('userManagement.replaceBackupCodes'));
  const modal = within(screen.getByRole('dialog'));
  const submit = modal.getByRole('button', { name: 'userManagement.replaceBackupCodes' });
  expect((submit as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(modal.getByLabelText('userManagement.password'), { target: { value: 'test' } });
  fireEvent.click(submit);
  await screen.findByText('1234-ABCD');
  expect(fetch.mock.calls[1][0]).toBe('/api/auth-extended/mfa/backup-codes');
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ password: 'test' });
  fireEvent.click(screen.getByText('common.close'));
  expect(screen.queryByText('1234-ABCD')).toBeNull();
});

it('dismisses the first login prompt even if browser storage is unavailable', () => {
  const onDismiss = vi.fn();
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage disabled', 'SecurityError');
  });
  try {
    render(<SecuritySetupPrompt userId={7} onComplete={vi.fn()} onDismiss={onDismiss} />);
    fireEvent.click(screen.getByLabelText('securitySetup.dontAskAgain'));
    fireEvent.click(screen.getByText('securitySetup.maybeLater'));
    expect(setItem).toHaveBeenCalledWith('security-setup-dismissed:7', 'true');
    expect(onDismiss).toHaveBeenCalledOnce();
  } finally {
    setItem.mockRestore();
  }
});
