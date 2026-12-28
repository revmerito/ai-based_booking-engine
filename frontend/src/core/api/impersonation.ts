// "Login As": Staybooker staff open a hotel's dashboard from the Super Admin console.
//
// The console and the dashboard are on different subdomains, which do not share
// localStorage, so the short-lived token travels in the URL fragment (browsers
// never send it to a server) and is removed from the address bar at once.
// It is kept in sessionStorage: it belongs to this one tab, and any hotel
// session signed in elsewhere in the browser is left alone.

const TOKEN_KEY = 'impersonation_token';
const HASH_PREFIX = '#impersonate=';

const claims = (token: string): { impersonation?: boolean; exp?: number } | null => {
  try {
    return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    return null;
  }
};

/** Only a live token made for "Login As" is accepted; the API checks its signature. */
const isUsable = (token: string): boolean => {
  const payload = claims(token);
  return payload?.impersonation === true && (payload.exp ?? 0) * 1000 > Date.now();
};

export const impersonationUrl = (appOrigin: string, token: string): string =>
  `${appOrigin}/dashboard${HASH_PREFIX}${token}`;

/** Move the token from the address bar into this tab. */
export const acceptImpersonation = (): void => {
  const { hash, pathname, search } = window.location;
  if (!hash.startsWith(HASH_PREFIX)) return;
  const token = hash.slice(HASH_PREFIX.length);
  window.history.replaceState(null, '', pathname + search);
  if (isUsable(token)) sessionStorage.setItem(TOKEN_KEY, token);
};

export const impersonationToken = (): string | null => sessionStorage.getItem(TOKEN_KEY);

/** Leave the hotel and go back to the Super Admin console. */
export const endImpersonation = (): void => {
  sessionStorage.removeItem(TOKEN_KEY);
  const { hostname, origin } = window.location;
  window.location.href = hostname.startsWith('app.') ? `${origin.replace('//app.', '//superadmin.')}/hotels` : '/';
};

acceptImpersonation();
