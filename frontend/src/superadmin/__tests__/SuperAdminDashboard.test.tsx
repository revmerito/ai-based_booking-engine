import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import SuperAdminDashboard from '@/superadmin/SuperAdminDashboard';

const { get, patch } = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }));
vi.mock('@/core/api/client', () => ({ apiClient: { get, patch, post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock('@/core/contexts/AuthContext', () => ({ useAuth: () => ({ user: { role: 'SUPER_ADMIN', name: 'Asha', email: 'asha@staybooker.test' }, logout: vi.fn(), isLoading: false }) }));
vi.mock('@/core/contexts/ThemeContext', () => ({ useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }) }));

const hotel = { id: 'h1', name: 'Sea View', slug: 'sea-view', is_active: true, settings: { razorpay_key_id: 'rzp_test_1' }, ai_model: null, ai_provider: null };
let access = { tier: 'owner', is_owner: true, is_master: true, permissions: ['*'], allowed_tabs: [] as string[], open_tickets: 2 };

const Address = () => <output>{useLocation().pathname}</output>;
const open = (path: string) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={[path]}><Routes><Route path="/:section/:item?/:tab?" element={<><SuperAdminDashboard /><Address /></>} /></Routes></MemoryRouter>
  </QueryClientProvider>,
);
const address = () => screen.getByRole('status').textContent;

describe('Super Admin console', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    access = { tier: 'owner', is_owner: true, is_master: true, permissions: ['*'], allowed_tabs: [], open_tickets: 2 };
    patch.mockReset().mockResolvedValue({});
    get.mockReset().mockImplementation((url: string) => Promise.resolve(
      url.endsWith('/me/access') ? access : url.endsWith('/hotels') ? [hotel] : url.endsWith('/kyc') ? { status: 'missing', documents: {} } : []));
  });

  it('puts the open hotel and tab in the address', async () => {
    open('/hotels');
    fireEvent.click(await screen.findByText('Sea View', {}, { timeout: 5000 }));
    await waitFor(() => expect(address()).toBe('/hotels/sea-view/features'));
    fireEvent.mouseDown(await screen.findByRole('tab', { name: 'Integrations' }), { button: 0 });
    await waitFor(() => expect(address()).toBe('/hotels/sea-view/integrations'));
  });

  it('opens the tab named in the address', async () => {
    open('/hotels/sea-view/kyc');
    expect(await screen.findByRole('tab', { name: 'KYC', selected: true })).toBeInTheDocument();
  });

  it('says so when the hotel in the address does not exist', async () => {
    open('/hotels/nowhere');
    expect(await screen.findByText(/No hotel with the address/)).toBeInTheDocument();
  });

  it('gives finance only the Razorpay form and sends only those fields', async () => {
    access = { ...access, tier: 'finance', is_owner: false, is_master: false, permissions: ['superadmin.hotels.read', 'superadmin.payments.write'], allowed_tabs: ['hotels', 'finance'] };
    open('/hotels/sea-view/integrations');
    expect(await screen.findByText('Razorpay Payment Gateway')).toBeInTheDocument();
    expect(screen.queryByText('AI Booking Agent Config')).toBeNull();
    for (const hidden of ['Permissions', 'Danger Zone', 'Users']) expect(screen.queryByRole('tab', { name: hidden })).toBeNull();
    expect(screen.queryByText('Login as Owner')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save Integration Settings' }));
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0][1]).toEqual({ settings: { razorpay_key_id: 'rzp_test_1', razorpay_key_secret: '__KEEP__', razorpay_webhook_secret: '__KEEP__' } });
  });

  it('blocks a page the team may not open', async () => {
    access = { ...access, tier: 'sales', is_owner: false, permissions: ['superadmin.hotels.read'], allowed_tabs: ['hotels', 'leads'] };
    open('/finance');
    expect(await screen.findByText('Restricted')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Finance' })).toBeNull();
  });
});
