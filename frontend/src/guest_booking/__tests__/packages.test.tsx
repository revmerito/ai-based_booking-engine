import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const publicGet = vi.fn();
vi.mock('@/core/api/publicBooking', () => ({ publicGet: (...a: unknown[]) => publicGet(...a) }));

import { PackageCard } from '@/guest_booking/components/public/booking/RoomCard';
import { FlexibleDatesStrip } from '@/guest_booking/components/public/booking/FlexibleDatesStrip';
import { PolicyConsent } from '@/guest_booking/components/public/checkout/PolicyConsent';

const plan = { id: 'p', name: 'Gaming stay', total_price: 66000, inclusions: [], is_package: true, is_refundable: false, image_url: 'gone.jpg' };
const card = (props = {}) => render(
  <PackageCard room={{ id: 'r', name: 'Luxury Room', photos: [] } as any} plan={plan as any} formatCurrency={n => `INR ${n}`} themeColor="#111"
    handleSelectRate={vi.fn()} setSelectedRoom={vi.fn()} setIsModalOpen={vi.fn()} getImageUrl={u => u || ''} taxesIncluded={false} {...props} />);

describe('PackageCard', () => {
  it('states only what the hotel set', () => {
    card();
    expect(screen.getByText('Luxury Room')).toBeInTheDocument();
    expect(screen.getByText('Non-refundable')).toBeInTheDocument();
    expect(screen.getByText('Taxes calculated at checkout')).toBeInTheDocument();
    expect(screen.queryByText(/limited time|best price|modification/i)).toBeNull();
  });
  it('falls back to the room photos when the package photo is missing', () => {
    card();
    fireEvent.error(screen.getByAltText('Gaming stay'));
    expect(screen.queryByAltText('Gaming stay')).toBeNull();
    expect(screen.getByText('No Photos Available')).toBeInTheDocument();
  });
});

it('nearby dates show package prices on the Packages tab', async () => {
  publicGet.mockResolvedValue([{ available_rooms: 2, rate_options: [{ total_price: 66000, is_package: true }, { total_price: 9, is_package: false }] }]);
  render(<FlexibleDatesStrip packages hotelSlug="h" checkIn="2099-01-10" checkOut="2099-01-12" adults={2} children={0} rooms={1}
    advancePurchaseDays={0} formatCurrency={n => `INR ${n}`} themeColor="#111" onPick={vi.fn()} />);
  expect(await screen.findAllByText('INR 66000')).toHaveLength(7);
});

describe('PolicyConsent', () => {
  it('is hidden when the hotel has no policies', () => {
    expect(render(<PolicyConsent settings={{}} />).container).toBeEmptyDOMElement();
  });
  it('opens the hotel text', () => {
    render(<PolicyConsent settings={{ terms_conditions: 'No smoking.' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Terms' }));
    expect(screen.getByText('No smoking.')).toBeInTheDocument();
  });
});
