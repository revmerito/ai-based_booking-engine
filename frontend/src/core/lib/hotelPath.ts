import { useCallback } from 'react';
import { useLocation, useParams } from 'react-router-dom';

// Dashboard links carry the hotel: /hibiscus/rooms. The name in the link only
// says which hotel to open. It never grants access: the API decides that from
// the login (see HotelGate and backend/app/core/auth/deps.py).

type HotelRef = { id?: string; slug?: string | null } | null | undefined;

// First words of the app's other addresses. A hotel with such a slug is
// linked by its id, so it can never take over a real page.
const RESERVED = new Set([
  'login', 'signup', 'request-access', 'forgot-password', 'reset-password',
  'book', 'r', 'api', 'assets', 'admin', 'superadmin', 'chain',
  'dashboard', 'rooms', 'rates', 'rate-shopper', 'availability', 'analytics', 'reports', 'bookings',
  'guests', 'payments', 'addons', 'taxes', 'channel-settings', 'settings', 'integration', 'reviews',
  'loyalty', 'revenue', 'agent',
]);

/** The hotel's part of a dashboard link, or '' when no hotel is loaded. */
export const hotelKey = (hotel: HotelRef): string => {
  const slug = (hotel?.slug || '').toLowerCase();
  return /^[a-z0-9][a-z0-9_-]*$/.test(slug) && !RESERVED.has(slug) ? slug : hotel?.id || '';
};

export const isHotelLink = (hotel: HotelRef, segment: string): boolean => {
  const wanted = segment.toLowerCase();
  return !!wanted && (wanted === hotelKey(hotel) || wanted === hotel?.id?.toLowerCase());
};

/** Full link to a dashboard page of a hotel: ('/rooms', hotel) → '/hibiscus/rooms'. */
export const hotelLink = (hotel: HotelRef, path: string): string => {
  const key = hotelKey(hotel);
  return key ? `/${key}${path}` : path;
};

/**
 * The page part of an address, '/hibiscus/Rooms/' → '/rooms'. Role and lock
 * checks compare this, so it is normalised the way the router matches: any
 * letter case, percent-encoding and trailing slashes open the same page.
 */
export const pagePath = (pathname: string, hotelSlug?: string): string => {
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    // Not valid encoding: no page matches it either.
  }
  path = path.toLowerCase().replace(/\/{2,}/g, '/');
  if (hotelSlug) path = path.replace(/^\/[^/]*/, '');
  return path.replace(/\/+$/, '') || '/';
};

/** Links and the current page, relative to the hotel in the address bar. */
export const useHotelPath = () => {
  const { hotelSlug } = useParams();
  const { pathname } = useLocation();
  const to = useCallback((path: string) => (hotelSlug ? `/${hotelSlug}${path}` : path), [hotelSlug]);
  return { page: pagePath(pathname, hotelSlug), to };
};
