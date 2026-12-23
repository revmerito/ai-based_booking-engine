import { isModuleLocked } from '@/core/lib/moduleLocks';

// Single source of truth for which dashboard sections each hotel role can open.
// Used by the sidebar, the route guard and the superadmin permission editor, so
// a section that is visible is always openable. Keep the Go defaults
// (superadmin-go/internal/admin/hotels.go defaultRolePermissions) in sync.
export const DASHBOARD_SECTIONS = [
  { path: '/dashboard', label: 'Dashboard' },
  { path: '/analytics', label: 'Analytics' },
  { path: '/reports', label: 'BI Report' },
  { path: '/agent', label: 'AI Assistant' },
  { path: '/rooms', label: 'Rooms' },
  { path: '/rates', label: 'Rate Plans' },
  { path: '/rate-shopper', label: 'Rate Shopper' },
  { path: '/availability', label: 'Calendar' },
  { path: '/bookings', label: 'Bookings' },
  { path: '/taxes', label: 'Taxes' },
  { path: '/guests', label: 'Guests' },
  { path: '/payments', label: 'Payments' },
  { path: '/reviews', label: 'Google Reviews' },
  { path: '/channel-settings', label: 'Channel Manager' },
  { path: '/loyalty', label: 'Loyalty & Upsells' },
  { path: '/addons', label: 'Add-on Upsells' },
  { path: '/revenue/pricing', label: 'Dynamic Pricing' },
  { path: '/revenue/recovery', label: 'Guest Recovery' },
  { path: '/integration', label: 'Integration' },
  { path: '/settings', label: 'Settings' },
] as const;

export const DEFAULT_ROLE_PERMISSIONS: Record<string, string[]> = {
  OWNER: DASHBOARD_SECTIONS.map(s => s.path),
  MANAGER: [
    '/dashboard', '/analytics', '/reports', '/rooms', '/rates', '/rate-shopper', '/availability',
    '/bookings', '/taxes', '/guests', '/payments', '/reviews', '/loyalty', '/addons',
    '/revenue/pricing', '/revenue/recovery', '/settings',
  ],
  STAFF: ['/availability', '/bookings', '/guests'],
};

// A granted section also covers its sub-pages (/integration → /integration/search-widget).
const covers = (section: string, path: string) => path === section || path.startsWith(section + '/');

export const rolePermissions = (hotel: any, role?: string): string[] =>
  hotel?.settings?.role_permissions?.[role || ''] || DEFAULT_ROLE_PERMISSIONS[role || 'STAFF'] || [];

// canOpenPath: may this user open this dashboard path for this hotel?
export function canOpenPath(user: any, hotel: any, path: string): boolean {
  if (user?.role === 'SUPER_ADMIN') return true;
  if (isModuleLocked(hotel, path)) return false;
  if (covers('/agent', path) && !hotel?.feature_ai_agent) return false;
  // The owner runs the hotel: everything Staybooker hasn't locked is open.
  if (user?.role === 'OWNER') return true;
  return rolePermissions(hotel, user?.role).some(p => covers(p, path));
}
