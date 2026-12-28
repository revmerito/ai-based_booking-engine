import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ChainOnboardingDialog } from '@/superadmin/components/ChainOnboardingDialog';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/core/api/client', () => ({ apiClient: { post } }));

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const provisioned = () => post.mock.calls.filter(c => c[0] === '/superadmin/hotels/provision').map(c => c[1]);

describe('ChainOnboardingDialog', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    post.mockReset().mockImplementation((url: string, body: { owner_email: string }) =>
      Promise.resolve(url.endsWith('/chains') ? { id: 'c9' } : { owner_email: body.owner_email }));
  });

  it('creates the login once and adds every hotel to it', async () => {
    render(<ChainOnboardingDialog onClose={() => {}} />);
    type('Chain / brand name', 'Grand');
    type('Owner name', 'Asha');
    type('Owner email', 'asha@grand.test');
    type('Hotel 1 name', 'Grand One');
    fireEvent.click(screen.getByText('Add another hotel'));
    type('Hotel 2 name', 'Grand Two');
    type('Hotel 2 city', 'Pune');
    fireEvent.click(screen.getByRole('button', { name: 'Create chain' }));
    expect(await screen.findByText('Grand is ready')).toBeInTheDocument();
    const [one, two] = provisioned();
    expect(one).toMatchObject({ hotel_name: 'Grand One', chain_id: 'c9', owner_name: 'Asha' });
    expect(one.password).toBeTruthy();
    expect(two).toMatchObject({ hotel_name: 'Grand Two', city: 'Pune', chain_id: 'c9', owner_email: 'asha@grand.test', existing_owner: true });
    expect(two).not.toHaveProperty('password');
  });

  it('asks only for hotels when the chain already has an owner', async () => {
    render(<ChainOnboardingDialog chain={{ id: 'c1', name: 'Grand', admins: [{ email: 'employee@staybooker.test', role: 'SUPER_ADMIN' }, { email: 'owner@grand.test', role: 'OWNER' }] }} onClose={() => {}} />);
    expect(screen.queryByLabelText('Owner email')).toBeNull();
    expect(screen.queryByLabelText('Password')).toBeNull();
    type('Hotel 1 name', 'Grand Three');
    fireEvent.click(screen.getByRole('button', { name: 'Add hotels' }));
    await screen.findByText('Grand is ready');
    expect(post).toHaveBeenCalledTimes(1);
    expect(provisioned()[0]).toMatchObject({ chain_id: 'c1', owner_email: 'owner@grand.test', existing_owner: true });
  });

  it('continues after a failure without creating anything twice', async () => {
    let fail = true;
    post.mockImplementation((url: string, body: { hotel_name: string; owner_email: string }) => {
      if (url.endsWith('/chains')) return Promise.resolve({ id: 'c9' });
      if (body.hotel_name === 'B' && fail) { fail = false; return Promise.reject(new Error('Try again')); }
      return Promise.resolve({ owner_email: body.owner_email });
    });
    render(<ChainOnboardingDialog onClose={() => {}} />);
    type('Chain / brand name', 'Grand');
    type('Owner name', 'Asha');
    type('Owner email', 'asha@grand.test');
    type('Hotel 1 name', 'A');
    fireEvent.click(screen.getByText('Add another hotel'));
    type('Hotel 2 name', 'B');
    fireEvent.click(screen.getByRole('button', { name: 'Create chain' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('B: Try again');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByText('Grand is ready');
    expect(post.mock.calls.filter(c => c[0].endsWith('/chains'))).toHaveLength(1);
    expect(provisioned().map(b => b.hotel_name)).toEqual(['A', 'B', 'B']);
  });
});
