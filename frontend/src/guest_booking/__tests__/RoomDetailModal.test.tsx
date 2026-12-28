import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, screen } from '@testing-library/react';
import { RoomDetailModal } from '@/guest_booking/components/public/RoomDetailModal';

// Rooms without a rate plan come back with a virtual "Standard Rate" whose
// inclusions are null. Opening the details popup must not take the page down.
describe('RoomDetailModal', () => {
  beforeAll(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  });

  it('opens when inclusions and amenities are null', () => {
    const room = {
      id: 'r1', name: 'Deluxe Room', photos: [], amenities: null, max_occupancy: 3,
      rate_options: [{ id: 'virtual-standard-r1', name: 'Standard Rate', inclusions: null, total_price: 4000, price_per_night: 4000 }],
    } as any;
    render(<RoomDetailModal room={room} open onOpenChange={() => {}} onBook={() => {}} guests="2" formatCurrency={(n) => `INR ${n}`} />);
    expect(screen.getByText('Standard Rate')).toBeInTheDocument();
    expect(screen.getByText('INR 4000')).toBeInTheDocument();
  });
});
