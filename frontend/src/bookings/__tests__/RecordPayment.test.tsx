import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RecordPayment } from '@/bookings/components/RecordPayment';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
let role = 'OWNER';
vi.mock('@/core/api/client', () => ({ apiClient: { post } }));
vi.mock('@/core/contexts/AuthContext', () => ({ useAuth: () => ({ user: { role }, hotel: {} }) }));

const booking = { id: 'b1', status: 'confirmed', total_amount: 5000, paid_amount: 2000 };

describe('RecordPayment', () => {
  beforeEach(() => { vi.clearAllMocks(); role = 'OWNER'; post.mockResolvedValue({}); });

  it('records the balance with the chosen mode', async () => {
    const done = vi.fn();
    render(<RecordPayment booking={booking} onRecorded={done} />);
    fireEvent.change(screen.getByLabelText('Paid by'), { target: { value: 'upi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(post).toHaveBeenCalledWith('/payments', {
      booking_id: 'b1', amount: 3000, currency: 'INR', status: 'completed', payment_method: 'upi',
    });
  });

  it('refuses more than is due', () => {
    render(<RecordPayment booking={booking} onRecorded={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Amount received'), { target: { value: '3001' } });
    expect(screen.getByRole('button', { name: 'Record payment' })).toBeDisabled();
    expect(screen.getByText('Only ₹3,000 is due.')).toBeInTheDocument();
  });

  it('offers no form for staff, paid or cancelled bookings', () => {
    const { unmount } = render(<RecordPayment booking={{ ...booking, paid_amount: 5000 }} onRecorded={vi.fn()} />);
    expect(screen.getByText('Fully paid')).toBeInTheDocument();
    unmount();
    const second = render(<RecordPayment booking={{ ...booking, status: 'cancelled' }} onRecorded={vi.fn()} />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    second.unmount();
    role = 'STAFF';
    render(<RecordPayment booking={booking} onRecorded={vi.fn()} />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
