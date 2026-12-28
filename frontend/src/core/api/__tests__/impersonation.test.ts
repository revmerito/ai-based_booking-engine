import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/core/lib/supabase', () => ({ supabase: { auth: { refreshSession: vi.fn() } } }));

import { acceptImpersonation, impersonationToken, impersonationUrl } from '@/core/api/impersonation';
import { tokenStorage, tryRefreshToken } from '@/core/api/client';
import { supabase } from '@/core/lib/supabase';

const token = (claims: object) => `h.${btoa(JSON.stringify(claims))}.s`;
const inMinutes = (n: number) => Math.floor(Date.now() / 1000) + n * 60;
const arrive = (value: string) => {
  window.history.replaceState(null, '', new URL(impersonationUrl('http://localhost', value)).href.replace('http://localhost', ''));
  acceptImpersonation();
};

describe('Login As', () => {
  beforeEach(() => { sessionStorage.clear(); localStorage.clear(); });

  it('uses the hotel token in this tab and leaves the signed-in session alone', async () => {
    localStorage.setItem('hotel_access_token', 'own-session');
    const hotel = token({ impersonation: true, exp: inMinutes(30) });
    arrive(hotel);
    expect(tokenStorage.getAccessToken()).toBe(hotel);
    expect(localStorage.getItem('hotel_access_token')).toBe('own-session');
    expect(window.location.href).not.toContain('impersonate');
    expect(await tryRefreshToken()).toBe(false);
    expect(supabase.auth.refreshSession).not.toHaveBeenCalled();
  });

  it.each([
    ['expired', token({ impersonation: true, exp: inMinutes(-1) })],
    ['ordinary', token({ exp: inMinutes(30) })],
    ['broken', 'nonsense'],
  ])('refuses an %s token but still cleans the address bar', (_name, value) => {
    arrive(value);
    expect(impersonationToken()).toBeNull();
    expect(window.location.hash).toBe('');
  });
});
