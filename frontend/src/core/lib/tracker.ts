/**
 * Visitor analytics for the public booking pages: visits, time on site and the
 * funnel (room view, checkout, booking). Tracking must never disturb a guest,
 * so every failure is silent. Callers pass the hotel's id, not its slug.
 */
import { API_BASE_URL } from '@/core/api/baseUrl';

const SESSION_KEY = 'analytics_session';
const PING_SECONDS = 10;

interface Session { hotelId: string; id: string; sent: string[] }

let memory: Session | null = null; // for browsers that block storage

const read = (): Session | null => {
  try {
    return JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null') ?? memory;
  } catch {
    return memory;
  }
};
const save = (s: Session) => {
  memory = s;
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
  } catch {
    // Storage blocked: the visit lives in memory until a reload.
  }
};

const post = (path: string, body: object) =>
  fetch(`${API_BASE_URL}/analytics/track/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive: true,
  });

// One request per hotel at a time, so simultaneous events share one visit.
let starting: { hotelId: string; session: Promise<Session | null> } | null = null;

const getSession = (hotelId: string): Promise<Session | null> => {
  const current = read();
  if (current?.hotelId === hotelId) return Promise.resolve(current);
  if (starting?.hotelId === hotelId) return starting.session;
  const session = (async () => {
    try {
      // The server records the first page view together with the visit.
      const res = await post(`start?hotel_id=${encodeURIComponent(hotelId)}`, {
        user_agent: navigator.userAgent,
        referrer: document.referrer,
        page_url: window.location.href,
      });
      const id = res.ok && (await res.json()).session_id;
      if (!id) return null;
      const s: Session = { hotelId, id, sent: [] };
      save(s);
      return s;
    } catch {
      return null;
    } finally {
      starting = null;
    }
  })();
  starting = { hotelId, session };
  return session;
};

// Each step counts once per visit: reloads and re-opened rooms don't inflate it.
const trackOnce = async (hotelId: string, eventType: string, ref = '', extra: object = {}) => {
  const session = await getSession(hotelId);
  if (!session) return;
  const key = `${eventType}:${ref}`;
  const latest = read() ?? session;
  if (latest.sent.includes(key)) return;
  save({ ...latest, sent: [...latest.sent, key] });
  try {
    await post('event', { session_id: session.id, event_type: eventType, page_url: window.location.href, ...extra });
  } catch {
    // Silent by design.
  }
};

export const trackRoomView = (hotelId: string, roomTypeId: string) =>
  trackOnce(hotelId, 'room_view', roomTypeId, { room_type_id: roomTypeId });

export const trackCheckoutStarted = (hotelId: string) => trackOnce(hotelId, 'checkout_started');

export const trackBookingComplete = (hotelId: string, bookingRef: string) =>
  trackOnce(hotelId, 'booking_complete', bookingRef, { metadata_json: JSON.stringify({ booking: bookingRef }) });

/** Start (or continue) the visit and report time on site. Returns the stopper. */
export const startTimeTracking = (hotelId: string): (() => void) => {
  getSession(hotelId);
  const timer = setInterval(() => {
    const session = read();
    if (session?.hotelId !== hotelId || document.visibilityState === 'hidden') return;
    post('ping', { session_id: session.id, time_spent_seconds: PING_SECONDS }).catch(() => {});
  }, PING_SECONDS * 1000);

  // pagehide is the event that also fires on phones; the beacon outlives the page.
  const end = () => {
    const session = read();
    if (session?.hotelId !== hotelId) return;
    const body = JSON.stringify({ session_id: session.id, event_type: 'session_end' });
    navigator.sendBeacon?.(`${API_BASE_URL}/analytics/track/event`, new Blob([body], { type: 'application/json' }));
  };
  window.addEventListener('pagehide', end);
  return () => {
    clearInterval(timer);
    window.removeEventListener('pagehide', end);
  };
};
