import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EditBookingDialog } from '@/bookings/components/EditBookingDialog';

const { patch, toast } = vi.hoisted(() => ({ patch: vi.fn(), toast: vi.fn() }));
vi.mock('@/core/api/client', () => ({ apiClient: { patch } }));
vi.mock('@/core/hooks/use-toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('@/core/contexts/AuthContext', () => ({ useAuth: () => ({ user: {}, hotel: {} }) }));

const booking = { id: 'b1', status: 'confirmed', check_in: '2027-01-08', check_out: '2027-01-10', total_amount: 8000 };
const open = (onSuccess = vi.fn()) => {
  render(<EditBookingDialog open onOpenChange={vi.fn()} booking={booking} onSuccess={onSuccess} />);
  return onSuccess;
};
const setCheckOut = (value: string) => fireEvent.change(screen.getByLabelText('Check Out'), { target: { value } });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

describe('EditBookingDialog', () => {
  beforeEach(() => vi.clearAllMocks());

  it('warns that the total changes, saves the dates and shows the new total', async () => {
    patch.mockResolvedValue({ total_amount: 12000, paid_amount: 0 });
    const done = open();
    setCheckOut('2027-01-11');
    expect(await screen.findByText(/3 nights: the total will change/)).toBeInTheDocument();
    save();
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(patch).toHaveBeenCalledWith('/bookings/b1', expect.objectContaining({ check_out: '2027-01-11' }));
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ description: 'New total: ₹12,000.' }));
  });

  it('shows why the server refused', async () => {
    patch.mockRejectedValue(new Error('Deluxe: 0 free on 10 Jan 2027'));
    const done = open();
    setCheckOut('2027-01-11');
    save();
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ description: 'Deluxe: 0 free on 10 Jan 2027' })));
    expect(done).not.toHaveBeenCalled();
  });

  it('does not send a check-out before check-in', async () => {
    open();
    setCheckOut('2027-01-08');
    save();
    expect(await screen.findByText('Check-out must be after check-in')).toBeInTheDocument();
    expect(patch).not.toHaveBeenCalled();
  });
});
