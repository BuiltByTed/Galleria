import type { MFASetupData, NewUserState, Passkey, User } from './types';
import { API_URL } from '../../../../../config';

interface Invitation {
  emailSent: boolean;
  inviteUrl?: string;
}

async function request<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const res = await fetch(`${API_URL}/api/auth-extended/${path}`, {
    method,
    credentials: 'include',
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : '');
  return data;
}

export const userManagementAPI = {
  async fetchCurrentUser(): Promise<User> {
    const res = await fetch(`${API_URL}/api/auth/status`, { credentials: 'include' });
    if (!res.ok) throw new Error('Failed to load current user');
    const { authenticated, user } = await res.json();
    if (!authenticated || !user?.id || !user.email) throw new Error('Not authenticated');
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      mfa_enabled: user.mfa_enabled,
      passkey_count: user.passkey_count || 0,
      auth_methods: user.auth_methods || [],
      is_active: true,
      status: 'active',
    };
  },

  async loadUsers(): Promise<User[]> {
    const { users } = await request<{ users: User[] }>('users');
    return users;
  },

  getInviteLink(userId: number) {
    return request<{ inviteUrl: string }>(`users/${userId}/invite-link`);
  },

  inviteUser(newUser: NewUserState) {
    return request<Invitation>('invite', 'POST', newUser);
  },

  resendInvite(userId: number) {
    return request<Invitation>(`invite/resend/${userId}`, 'POST');
  },

  resetMFA(userId: number) {
    return request(`users/${userId}/reset-mfa`, 'POST');
  },

  sendPasswordReset(userId: number) {
    return request(`users/${userId}/send-password-reset`, 'POST');
  },

  deleteUser(userId: number) {
    return request(`users/${userId}`, 'DELETE');
  },

  startMFASetup() {
    return request<MFASetupData>('mfa/setup', 'POST');
  },

  completeMFASetup(setupToken: string, token: string) {
    return request('mfa/verify-setup', 'POST', { setupToken, token });
  },

  disableMFA(password: string) {
    return request('mfa/disable', 'POST', { password });
  },

  replaceBackupCodes(password: string) {
    return request<{ backupCodes: string[] }>('mfa/backup-codes', 'POST', { password });
  },

  async loadPasskeys(): Promise<Passkey[]> {
    const { passkeys } = await request<{ passkeys: Passkey[] }>('passkey/list');
    return passkeys;
  },

  async registerPasskey(name: string) {
    const { startRegistration } = await import('@simplewebauthn/browser');
    const optionsJSON = await request<Parameters<typeof startRegistration>[0]['optionsJSON']>(
      'passkey/register-options', 'POST'
    );
    const credential = await startRegistration({ optionsJSON });
    await request('passkey/register-verify', 'POST', { credential, name: name.trim() });
  },

  removePasskey(passkeyId: string) {
    return request(`passkey/${encodeURIComponent(passkeyId)}`, 'DELETE');
  },

  changePassword(currentPassword: string, newPassword: string) {
    return request<{ requiresReauth: boolean }>('change-password', 'POST', { currentPassword, newPassword });
  },

  updateUserRole(userId: number, role: string) {
    return request(`users/${userId}/role`, 'PATCH', { role });
  },
};
