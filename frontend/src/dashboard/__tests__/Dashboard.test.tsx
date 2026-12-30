import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DashboardPage } from '@/dashboard/Dashboard';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/core/api/client', () => ({ apiClient: { get } }));
vi.mock('@/core/hooks/useHotelWebSocket', () => ({ useHotelWebSocket: () => {} }));
vi.mock('@/core/contexts/AuthContext', () => ({ useAuth: () => ({ user: { role: 'OWNER' }, hotel: { id: 'h', name: 'Test Inn' } }) }));

const stay = (id: string, balance: number, extra = {}) => ({
  id, booking_number: id, guest_name: `Guest ${id}`, phone: '900', rooms: 1, room_names: ['Deluxe'],
  check_in: '2026-12-30', check_out: '2026-12-31', status: 'confirmed', total: 5000, balance, ...extra,
});
const today = {
  date: '2026-12-30', total_rooms: 10, rooms_booked: 3, rooms_free: 7, arrivals: [stay('A', 3000), stay('B', 0)],
  departures: [stay('A', 3000), stay('C', 500)], arrivals_tomorrow: [], collected_today: 0, collected_yesterday: 1200,
};
const open = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter><DashboardPage /></MemoryRouter>
  </QueryClientProvider>,
);
const serve = (pending: number, day: () => Promise<unknown>) => get.mockImplementation(async (url: string) =>
  url.endsWith('/today') ? day() : url.endsWith('/stats') ? { pending_bookings: pending, today_revenue: 0 } : []);

describe('DashboardPage', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows free rooms, guests and the money to collect, counting one booking once', async () => {
    serve(2, async () => today);
    open();
    expect(await screen.findByText('3 of 10 booked')).toBeInTheDocument();
    expect(screen.getByText('₹3,500')).toBeInTheDocument();
    expect(screen.getByText('Received: ₹0 today, ₹1,200 yesterday')).toBeInTheDocument();
    expect(await screen.findByText('2 bookings are waiting for you to confirm')).toBeInTheDocument();
  });

  it('says nothing about pending bookings when there are none', async () => {
    serve(0, async () => today);
    open();
    await screen.findByText('3 of 10 booked');
    expect(screen.queryByText(/waiting for you/)).not.toBeInTheDocument();
  });

  it('shows an error, never false zeros', async () => {
    serve(0, () => Promise.reject(new Error('down')));
    open();
    expect(await screen.findByText('Could not load today')).toBeInTheDocument();
    expect(screen.queryByText('Rooms free tonight')).not.toBeInTheDocument();
  });
});
