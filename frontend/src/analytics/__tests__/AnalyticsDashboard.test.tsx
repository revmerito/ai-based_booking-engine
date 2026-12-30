import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

let onEvent: (e: { type: string }) => void = () => {};
vi.mock('@/core/api/client', () => ({ apiClient: { get: vi.fn() } }));
vi.mock('@/core/hooks/useHotelWebSocket', () => ({
  useHotelWebSocket: (o: { onEvent: typeof onEvent }) => { onEvent = o.onEvent; },
}));
vi.mock('@/core/hooks/useMoney', () => ({ useMoney: () => ({ currency: 'INR', money: (n: number) => `₹${n}`, shortMoney: String }) }));
vi.mock('@/core/contexts/AuthContext', () => ({ useAuth: () => ({ user, hotel: {} }) }));
let user = { role: 'OWNER' };

import { apiClient } from '@/core/api/client';
import { AnalyticsDashboard } from '@/analytics/AnalyticsDashboard';

const sample = {
  total_visitors: 14, total_bookings: 2, conversion_rate: 7.14, revenue_total: 12000, avg_daily_rate: 4000,
  rev_par: 12.9, occupancy_rate: 0.3, device_stats: [], chart_data: [], total_rooms: 10,
  previous: { revenue: 5000, bookings: 2, visitors: 0, occupancy: 0 },
  occupancy_forecast: Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-${20 + i}`, occupancy: 0, rooms: i ? 0 : 3 })),
  funnel_data: [{ stage: 'Visitors', count: 14 }, { stage: 'Booked', count: 1 }],
  geo_stats: [{ country: 'IN', code: 'in', visitors: 13, percentage: 93 }, { country: 'Unknown', code: '', visitors: 1, percentage: 7 }],
  cancellations_count: 1, cancellation_rate: 33.3, lost_revenue: 24000,
};
const feed = [
  { session_id: 'a', has_booked: false, country: 'IN', browser: 'Chrome', started_at: '2020-01-05T06:00:00Z' },
  { session_id: 'b', has_booked: true, country: null, browser: null, started_at: new Date().toISOString() },
];

let dashboard: () => Promise<unknown>;
const dashboardCalls = () => vi.mocked(apiClient.get).mock.calls.filter(c => String(c[0]).startsWith('/analytics/dashboard'));

const open = (path = '/analytics') => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/analytics" element={<AnalyticsDashboard />} />
        <Route path="/analytics/:tab" element={<AnalyticsDashboard />} />
      </Routes>
    </MemoryRouter>
  </QueryClientProvider>,
);

describe('AnalyticsDashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    user = { role: 'OWNER' };
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    dashboard = async () => sample;
    vi.mocked(apiClient.get).mockImplementation(((url: string) => {
      if (url.startsWith('/analytics/dashboard')) return dashboard();
      if (url.endsWith('/live/active')) return Promise.resolve({ active_visitors: 3 });
      if (url.endsWith('/live/feed')) return Promise.resolve(feed);
      return Promise.reject(new Error('down'));
    }) as never);
  });

  it('opens with the result in one sentence, compared with the days before', async () => {
    open();
    expect((await screen.findByText(/In the last 30 days you got/)).textContent)
      .toBe('In the last 30 days you got 2 bookings worth ₹12000.');
    expect(screen.getByText('Up from ₹5000 in the 30 days before')).toBeInTheDocument();
    expect(screen.getByText('Same as the 30 days before')).toBeInTheDocument();
    expect(screen.queryByText(/from 0/)).not.toBeInTheDocument(); // nothing before: no comparison
    expect(screen.getByText('1 of them booked online')).toBeInTheDocument();
    expect(await screen.findByText('3 on your site now')).toBeInTheDocument();
  });

  it('gives next steps that lead to the right page, only if the user may open it', async () => {
    const { unmount } = open();
    expect(await screen.findByText('67 of 70 room nights are empty in the next 7 days')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Change prices' })).toHaveAttribute('href', '/availability');
    unmount();
    user = { role: 'STAFF' };
    open();
    expect(await screen.findByText('67 of 70 room nights are empty in the next 7 days')).toBeInTheDocument();
    expect(screen.getByText('Fewer than one visitor a day')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Add to website' })).not.toBeInTheDocument();
  });

  it('loads every tab from one request', async () => {
    open('/analytics/cancellations');
    expect(await screen.findByText('₹24000')).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Website visitors' }), { button: 0 });
    expect(await screen.findByText(/^\S+ India$/)).toBeInTheDocument();
    expect(screen.getByText('🌐 Unknown')).toBeInTheDocument();
    for (const tab of ['Money & rooms', 'AI assistant', 'Overview']) {
      fireEvent.mouseDown(screen.getByRole('tab', { name: tab }), { button: 0 });
      expect(screen.getByRole('tab', { name: tab })).toHaveAttribute('data-state', 'active');
    }
    expect(dashboardCalls()).toHaveLength(1);
  });

  it('opens Overview for an unknown tab address', async () => {
    open('/analytics/foo');
    expect(await screen.findByText('Where guests stop')).toBeInTheDocument();
  });

  it('shows the day for older visits', async () => {
    open('/analytics/traffic');
    expect(await screen.findByText(/^5 Jan, /)).toBeInTheDocument();
    expect(screen.getByText(/Opened your booking page from India/)).toBeInTheDocument();
  });

  it('shows a failure with a retry instead of an endless spinner', async () => {
    dashboard = () => Promise.reject(new Error('Server is down'));
    open('/analytics/traffic');
    expect(await screen.findByText('Server is down')).toBeInTheDocument();
    dashboard = async () => sample;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/^\S+ India$/)).toBeInTheDocument();
  });

  it('refreshes on a booking event, and keeps the last numbers if that fails', async () => {
    open();
    await screen.findByText('Where guests stop');
    act(() => onEvent({ type: 'rates_updated' }));
    expect(dashboardCalls()).toHaveLength(1);
    dashboard = () => Promise.reject(new Error('blip'));
    act(() => onEvent({ type: 'booking_created' }));
    await waitFor(() => expect(dashboardCalls()).toHaveLength(2));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't refresh");
    expect(screen.getByText('Where guests stop')).toBeInTheDocument();
  });
});
