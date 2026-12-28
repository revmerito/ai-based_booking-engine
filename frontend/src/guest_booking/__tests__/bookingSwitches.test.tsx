import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { format } from 'date-fns';

const publicGet = vi.fn();
const post = vi.fn();
vi.mock('@/core/api/publicBooking', () => ({ publicGet: (...a: unknown[]) => publicGet(...a) }));
vi.mock('@/core/api/client', () => ({ apiClient: { post: (...a: unknown[]) => post(...a) } }));

import { FlexibleDatesStrip } from '@/guest_booking/components/public/booking/FlexibleDatesStrip';
import { CheckoutSummary } from '@/guest_booking/components/public/checkout/CheckoutSummary';
import { BookingCheckoutContext } from '@/guest_booking/BookingCheckoutContext';
import { validatePromo } from '@/guest_booking/promo';
import { parseDay } from '@/guest_booking/dates';

const room = (price: number, extra = {}) => [{ available_rooms: 2, rate_options: [{ total_price: price }], ...extra }];

describe('FlexibleDatesStrip', () => {
  beforeEach(() => { publicGet.mockReset(); });
  const show = (props = {}) => {
    const onPick = vi.fn();
    render(<FlexibleDatesStrip hotelSlug="h" checkIn="2099-01-10" checkOut="2099-01-12" adults={2} children={0} rooms={1}
      advancePurchaseDays={0} formatCurrency={n => `INR ${n}`} themeColor="#d11026" onPick={onPick} {...props} />);
    return onPick;
  };

  it('prices the same stay three days either side and searches the picked one', async () => {
    publicGet.mockImplementation((url: string) =>
      url.includes('check_in=2099-01-09') ? Promise.resolve(room(3000))
        : url.includes('check_in=2099-01-11') ? Promise.resolve([])
          : url.includes('check_in=2099-01-12') ? Promise.reject(new Error('down'))
            : Promise.resolve(room(4000)));
    const onPick = show();
    const cheaper = (await screen.findByText('INR 3000')).closest('button')!;
    expect(publicGet).toHaveBeenCalledTimes(7);
    expect(publicGet.mock.calls.some(([u]) => u.includes('check_in=2099-01-13&check_out=2099-01-15'))).toBe(true);
    expect((await screen.findByText('Sold out')).closest('button')).toBeDisabled();
    expect((await screen.findByText('See rooms')).closest('button')).toBeEnabled();
    fireEvent.click(cheaper);
    expect(onPick.mock.calls[0].map((d: Date) => format(d, 'yyyy-MM-dd'))).toEqual(['2099-01-09', '2099-01-11']);
  });

  it('never offers a past date', async () => {
    publicGet.mockResolvedValue(room(4000));
    const today = new Date();
    show({ checkIn: format(today, 'yyyy-MM-dd'), checkOut: format(new Date(today.getTime() + 864e5), 'yyyy-MM-dd') });
    await waitFor(() => expect(publicGet).toHaveBeenCalledTimes(4));
  });
});

describe('promo code', () => {
  it('reports a wrong code with the reason', async () => {
    post.mockResolvedValue({ valid: false, message: 'Invalid coupon code' });
    expect(await validatePromo('NOPE', 'h1')).toEqual({ code: 'NOPE', valid: false, message: 'Invalid coupon code' });
  });

  const summary = (settings: object, appliedPromo: string | null = null) => render(
    <BookingCheckoutContext.Provider value={{
      hotel: { settings }, room: { name: 'Deluxe', photos: [] }, promoCode: '', appliedPromo, themeColor: '#d11026', nights: 1,
      state: { rooms: [{ name: 'Deluxe', total_price: 1 }], checkInDate: new Date(), checkOutDate: new Date(), guests: 2 },
      formatCurrency: (n: number) => `${n}`, getNormalizedColor: () => '#d11026', currentAddons: [], allAddons: [],
      subtotalAmount: 1, taxAmount: 0, finalTotal: 1, discountAmount: 0, roomsTotal: 1, addonsTotal: 0,
    } as any}><CheckoutSummary /></BookingCheckoutContext.Provider>);

  it('shows the box at checkout only when the hotel allows codes', () => {
    summary({}).unmount();
    summary({ widget_show_promo: false });
    expect(screen.queryByPlaceholderText('ENTER CODE')).toBeNull();
  });
  it('keeps an already applied coupon visible', () => {
    summary({ widget_show_promo: false }, 'LOYAL-1');
    expect(screen.getByPlaceholderText('ENTER CODE')).toBeInTheDocument();
  });
});

it('parseDay keeps the calendar day in every timezone', () => {
  expect(format(parseDay('2027-01-10'), 'yyyy-MM-dd HH:mm')).toBe('2027-01-10 00:00');
});
