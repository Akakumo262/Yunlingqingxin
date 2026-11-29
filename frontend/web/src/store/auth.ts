import { create } from 'zustand';
import type { Me } from '@yunling/contracts';

interface AuthState {
  /** 只放内存，不落 localStorage；刷新即重新登录 */
  token: string | null;
  refreshToken: string | null;
  me: Me | null;
  setSession: (token: string, me: Me, refreshToken?: string | null) => void;
  setToken: (token: string, refreshToken?: string | null) => void;
  logout: () => void;
}

export const useAuth = create<AuthState>((set) => ({
  token: null,
  refreshToken: null,
  me: null,
  setToken: (token, refreshToken) =>
    set((s) => ({ token, refreshToken: refreshToken !== undefined ? refreshToken : s.refreshToken })),
  setSession: (token, me, refreshToken) =>
    set((s) => ({ token, me, refreshToken: refreshToken !== undefined ? refreshToken : s.refreshToken })),
  logout: () => set({ token: null, refreshToken: null, me: null }),
}));
