import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/core/api/baseUrl', () => ({ API_BASE_URL: 'https://api.test/api/v1' }));

const calls = (part: string) => vi.mocked(fetch).mock.calls.filter(c => String(c[0]).includes(part));
const events = () => calls('/event').map(c => JSON.parse(String((c[1] as RequestInit).body)));

describe('visitor tracker', () => {
  let tracker: typeof import('@/core/lib/tracker');

  beforeEach(async () => {
    sessionStorage.clear();
    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ session_id: `s${++n}` }))));
    vi.resetModules();
    tracker = await import('@/core/lib/tracker');
  });

  it('starts one visit for simultaneous events, on the shared API address', async () => {
    const stop = tracker.startTimeTracking('h1');
    await Promise.all([tracker.trackRoomView('h1', 'r1'), tracker.trackCheckoutStarted('h1')]);
    stop();
    expect(calls('/start')).toHaveLength(1);
    expect(calls('/start')[0][0]).toBe('https://api.test/api/v1/analytics/track/start?hotel_id=h1');
    expect(events().map(e => [e.session_id, e.event_type])).toEqual([['s1', 'room_view'], ['s1', 'checkout_started']]);
  });

  it('counts each step once per visit', async () => {
    await tracker.trackBookingComplete('h1', 'BK1');
    await tracker.trackBookingComplete('h1', 'BK1');
    await tracker.trackRoomView('h1', 'r1');
    await tracker.trackRoomView('h1', 'r2');
    expect(events().map(e => e.event_type)).toEqual(['booking_complete', 'room_view', 'room_view']);
  });

  it('keeps hotels of a chain apart', async () => {
    await tracker.trackCheckoutStarted('h1');
    await tracker.trackCheckoutStarted('h2');
    expect(calls('/start')).toHaveLength(2);
  });

  it('stays silent when the server refuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    await tracker.trackCheckoutStarted('nope');
    expect(events()).toEqual([]);
    expect(sessionStorage.length).toBe(0);
  });
});
