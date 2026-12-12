import { createContext, useContext } from 'react';
import type { AuthStatus, User } from '../components/AdminPortal/types';

interface AuthContextType {
  isAuthenticated: boolean;
  isLoading: boolean;
  user: User | null;
  availableAuthMethods: AuthStatus['availableAuthMethods'];
  checkAuth: () => Promise<AuthStatus>;
  logout: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
