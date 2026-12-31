import type { GuestSession } from './api-client.ts';

const SESSION_KEY = 'vyora.guest-session.v1';

export function saveGuestSession(session: GuestSession): void {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

export function readGuestSession(): GuestSession | null {
  const raw = sessionStorage.getItem(SESSION_KEY);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as GuestSession;
    if (!value.token || !value.expiresAt || Date.parse(value.expiresAt) <= Date.now()) {
      sessionStorage.removeItem(SESSION_KEY);
      return null;
    }
    return value;
  } catch {
    sessionStorage.removeItem(SESSION_KEY);
    return null;
  }
}

export function clearGuestSession(): void {
  sessionStorage.removeItem(SESSION_KEY);
}
