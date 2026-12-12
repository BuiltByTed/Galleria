export interface User {
  id: number;
  email: string;
  name: string;
  role: string;
  is_active: boolean;
  mfa_enabled: boolean;
  passkey_count: number;
  auth_methods: string[];
  status?: string;
}

export interface Passkey {
  id: string;
  name: string;
  created_at: string;
}

export interface MFASetupData {
  qrCode: string;
  secret: string;
  backupCodes: string[];
  setupToken: string;
}

export interface NewUserState {
  email: string;
  role: string;
}

export interface MessageType {
  type: "success" | "error";
  text: string;
}
