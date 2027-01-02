import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const publicGet = vi.fn();
vi.mock('@/core/api/publicBooking', () => ({ publicGet: (...a: unknown[]) => publicGet(...a) }));

import { SocialProofWidget } from '@/guest_booking/components/public/SocialProofWidget';

it("shows the hotel's own badge text with the real booking count", async () => {
  publicGet.mockResolvedValue({ is_enabled: true, bookings_this_month: 12, popular_badge_text: 'Loved by {count} guests' });
  render(<SocialProofWidget hotel={{ slug: 'h', settings: {} } as any} />);
  expect(await screen.findByText('Loved by 12 guests')).toBeInTheDocument();
});
