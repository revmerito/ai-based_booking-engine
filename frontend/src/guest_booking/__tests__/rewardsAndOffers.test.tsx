import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const api = vi.hoisted(() => ({
  quote: vi.fn(), loyalty: vi.fn(), requestCode: vi.fn(), verifyCode: vi.fn(), book: vi.fn(),
}));
vi.mock('@/core/api/publicBooking', () => ({
  publicGet: (url: string) => Promise.resolve(url.endsWith('/addons') ? [] : { name: 'Hotel', settings: { room_tax_rate: 0, payment_mode: 'property_only' } }),
  quotePublicBooking: api.quote,
  postLoyaltyCheck: api.loyalty,
  requestGuestCode: api.requestCode,
  verifyGuestCode: api.verifyCode,
  createPublicBooking: api.book,
  createRazorpayOrder: vi.fn(),
  verifyRazorpayPayment: vi.fn(),
  PriceChangedError: class extends Error {},
}));
vi.mock('@/core/api/client', () => ({
  apiClient: { get: () => Promise.resolve({ loyalty_enabled: true, loyalty_program_name: 'Gold Club' }), post: vi.fn() },
}));
vi.mock('@/core/contexts/GuestPreferencesContext', () => ({
  useCurrencyConverter: () => ({ formatBaseCurrency: (n: number) => `INR ${n}` }),
}));
vi.mock('@/guest_booking/components/public/SocialProofWidget', () => ({ SocialProofWidget: () => null }));

import BookingCheckout from '@/guest_booking/BookingCheckout';
import { BookingCartSheet } from '@/guest_booking/components/public/booking/BookingCartSheet';

const room = { id: 'r1', hotel_id: 'h1', name: 'Deluxe', photos: [], price_per_night: 1000, total_price: 4000, rate_plan_id: 'p1', booking_adults: 2 };
const plain = { total_amount: 4000, discount_amount: 0, promo_code: '', points_used: 0, points_discount: 0 };

function checkout() {
  render(
    <MemoryRouter initialEntries={[{ pathname: '/book/hotel/checkout', state: {
      checkInDate: '2099-01-10', checkOutDate: '2099-01-14', guests: '2', rooms: [room], totalRoomPrice: 4000,
      claimedOffers: ['o1'], guest_prefill: { email: 'asha@example.com' },
    } }]}>
      <Routes><Route path="/book/:hotelSlug/checkout" element={<BookingCheckout />} /></Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  Object.values(api).forEach(f => f.mockReset());
  sessionStorage.clear();
  api.quote.mockResolvedValue(plain);
  api.loyalty.mockResolvedValue({ points_balance: 0 });
  api.requestCode.mockResolvedValue({});
  api.verifyCode.mockResolvedValue({ verified: true });
});

describe('checkout price', () => {
  it('shows the stay offer the server will apply', async () => {
    api.quote.mockResolvedValue({ ...plain, total_amount: 3400, discount_amount: 600, promo_code: 'STAY_OFFER_o1' });
    checkout();
    expect(await screen.findByText('Stay offer')).toBeInTheDocument();
    expect(screen.getByText('-INR 600')).toBeInTheDocument();
    expect(screen.getByText('INR 3400')).toBeInTheDocument();
    expect(api.quote.mock.calls[0][0]).toMatchObject({ claimed_offer_ids: ['o1'], rooms: [{ room_type_id: 'r1', adults: 2 }] });
  });

  it('keeps its own total when no quote is available', async () => {
    api.quote.mockRejectedValue(new Error('down'));
    checkout();
    await waitFor(() => expect(api.quote).toHaveBeenCalled());
    expect(screen.getAllByText('INR 4000').length).toBeGreaterThan(0);
  });
});

describe('loyalty at checkout', () => {
  it('emails a code only when asked, then redeems points at the hotel’s own value', async () => {
    api.loyalty.mockResolvedValueOnce({ points_balance: 0, needs_verification: true })
      .mockResolvedValue({ points_balance: 100, point_value: 0.5 });
    checkout();
    const ask = await screen.findByRole('button', { name: 'Email me a code' }, { timeout: 3000 });
    expect(screen.getByText('Gold Club')).toBeInTheDocument();
    expect(api.requestCode).not.toHaveBeenCalled();
    fireEvent.click(ask);
    await waitFor(() => expect(api.requestCode).toHaveBeenCalledWith('h1', 'asha@example.com'));
    fireEvent.change(screen.getByLabelText('Verification code'), { target: { value: '123456' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verify' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));

    api.quote.mockResolvedValue({ ...plain, total_amount: 3950, points_used: 100, points_discount: 50 });
    fireEvent.click(await screen.findByLabelText('Use my points to save INR 50'));
    expect(await screen.findByText('-INR 50')).toBeInTheDocument();
    expect(await screen.findByText('INR 3950')).toBeInTheDocument();
    await waitFor(() => expect(api.quote.mock.calls.at(-1)![0]).toMatchObject({ redeem_points: 100, guest: { email: 'asha@example.com' } }));
  });

  it('says why a wrong code was refused', async () => {
    api.loyalty.mockResolvedValue({ points_balance: 0, needs_verification: true });
    api.verifyCode.mockRejectedValue(new Error('Verification code is invalid or expired'));
    checkout();
    fireEvent.click(await screen.findByRole('button', { name: 'Email me a code' }, { timeout: 3000 }));
    await screen.findByText(/We emailed a 6-digit code/);
    fireEvent.change(screen.getByLabelText('Verification code'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(await screen.findByText('Verification code is invalid or expired')).toBeInTheDocument();
  });
});

describe('cart', () => {
  it('shows the discounted total and carries the proven email to checkout', async () => {
    api.quote.mockResolvedValue({ ...plain, total_amount: 3400, discount_amount: 600, promo_code: 'STAY_OFFER_o1' });
    const navigate = vi.fn();
    const plan = { id: 'p1', name: 'Room only', price_per_night: 1000, total_price: 4000 };
    render(<BookingCartSheet cart={[{ id: 'c', room, ratePlan: plan, addons: [], adults: 2, children: 0 }] as never}
      setCart={vi.fn()} isCartSheetOpen setIsCartSheetOpen={vi.fn()} themeColor="#d11026" formatCurrency={n => `INR ${n}`}
      navigate={navigate} hotelSlug="hotel" checkInDate={new Date(2099, 0, 10)} checkOutDate={new Date(2099, 0, 14)}
      adults={2} children={0} hotel={{ settings: {} } as never} loyaltyEmail="asha@example.com" />);
    expect(await screen.findByText('Stay offer')).toBeInTheDocument();
    expect(screen.getAllByText('INR 3400').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByText('Proceed to Secure Checkout'));
    expect(navigate.mock.calls[0][1].state.guest_prefill).toEqual({ email: 'asha@example.com' });
  });
});
