// Dashboard modules Staybooker staff can lock per hotel from the Super Admin
// console. Stored in hotel.settings.locked_modules; the backend rejects the
// matching APIs too (backend/app/core/auth/deps.py LOCKABLE_MODULE_API_PREFIXES).
export const LOCKABLE_MODULES = [
  { path: '/analytics', label: 'Analytics' },
  { path: '/reports', label: 'BI Report' },
  { path: '/rate-shopper', label: 'Rate Shopper' },
  { path: '/reviews', label: 'Google Reviews' },
  { path: '/channel-settings', label: 'Channel Manager' },
  { path: '/loyalty', label: 'Loyalty & Upsells' },
  { path: '/addons', label: 'Add-on Upsells' },
  { path: '/revenue/pricing', label: 'Dynamic Pricing' },
  { path: '/revenue/recovery', label: 'Guest Recovery' },
] as const;

export const isModuleLocked = (hotel: any, path: string): boolean =>
  Array.isArray(hotel?.settings?.locked_modules) &&
  hotel.settings.locked_modules.some((m: string) => path === m || path.startsWith(m + '/'));
