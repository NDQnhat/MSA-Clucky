import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  clearTokens,
  driverAuthApi,
  getRefreshToken,
  initStorage,
  saveTokens,
  setUnauthorizedHandler,
} from './api';
import { stopTracking } from './location';
import type { DriverUser } from './types';

interface AuthContextValue {
  user: DriverUser | null;
  loading: boolean;
  apiUrl: string;
  setApiUrlState: (url: string) => void;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<DriverUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [apiUrl, setApiUrlState] = useState('');

  const handleForceLogout = useCallback(() => {
    void stopTracking();
    void clearTokens();
    setUser(null);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(handleForceLogout);
    let active = true;
    (async () => {
      try {
        const stored = await initStorage();
        if (!active) return;
        setApiUrlState(stored.apiUrl);
        if (stored.accessToken) {
          const session = await driverAuthApi.session();
          if (active) setUser(session);
        }
      } catch {
        await clearTokens();
        if (active) setUser(null);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
      setUnauthorizedHandler(null);
    };
  }, [handleForceLogout]);

  const login = useCallback(async (email: string, password: string) => {
    const res = await driverAuthApi.login(email, password);
    await saveTokens(res.accessToken, res.refreshToken);
    setUser(res.user);
  }, []);

  const logout = useCallback(async () => {
    await stopTracking();
    const refresh = getRefreshToken();
    try {
      await driverAuthApi.logout(refresh);
    } catch {
      // Clear local credentials regardless of network failure.
    }
    await clearTokens();
    setUser(null);
  }, []);

  const refreshUser = useCallback(async () => {
    const session = await driverAuthApi.session();
    setUser(session);
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading, apiUrl, setApiUrlState, login, logout, refreshUser }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
