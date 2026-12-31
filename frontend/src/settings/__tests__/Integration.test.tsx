import { afterEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import IntegrationPage from '@/settings/Integration';
import SettingsPage from '@/settings/Settings';
import { apiClient } from '@/core/api/client';

const auth = vi.hoisted(() => ({
  hotel: { id: 'h1', name: 'Grand', slug: 'grand', settings: {} },
  user: { role: 'OWNER' }, refreshHotel: vi.fn(), setHotel: vi.fn(),
}));
vi.mock('@/core/contexts/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('@/core/api/client', () => ({
  API_BASE_URL: '/api/v1',
  ApiClientError: class extends Error {},
  apiClient: {
    get: vi.fn(async (url: string) => (url === '/properties' ? [] : { allowed_domains: '', widget_theme: 'dark', custom_badges: [] })),
    put: vi.fn(async (_: string, body: unknown) => body),
    patch: vi.fn(async () => ({})),
  },
}));

const open = (path: string) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/integration/:tab" element={<IntegrationPage />} />
      <Route path="/settings/:tab" element={<SettingsPage />} />
    </Routes>
  </MemoryRouter>,
);

afterEach(() => { vi.restoreAllMocks(); });

describe('Integration and Settings pages', () => {
  it('opens the booking link for an unknown tab', async () => {
    open('/integration/xyz');
    expect(await screen.findByDisplayValue(/\/book\/grand\/rooms$/)).toBeInTheDocument();
  });

  it('lets an owner set the allowed websites', async () => {
    open('/integration/settings');
    fireEvent.change(await screen.findByLabelText('Website addresses'), { target: { value: 'myhotel.com' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Settings/ }));
    await waitFor(() => expect(auth.refreshHotel).toHaveBeenCalled());
    expect(apiClient.put).toHaveBeenCalledWith('/integration/settings', { allowed_domains: 'myhotel.com' });
  });

  it('follows a colour saved in Integration and does not send it back', async () => {
    const page = () => (
      <MemoryRouter initialEntries={['/settings/branding']}>
        <Routes><Route path="/settings/:tab" element={<SettingsPage />} /></Routes>
      </MemoryRouter>
    );
    const start = auth.hotel;
    auth.hotel = { ...start, primary_color: '#111111' } as typeof start;
    const { rerender } = render(page());
    auth.hotel = { ...start, primary_color: '#222222' } as typeof start;
    rerender(page());
    expect(await screen.findByPlaceholderText('#7C3AED')).toHaveValue('#222222');
    fireEvent.click(screen.getByRole('button', { name: /Save Branding/ }));
    await waitFor(() => expect(apiClient.patch).toHaveBeenCalled());
    expect(vi.mocked(apiClient.patch).mock.calls[0][1]).toMatchObject({ primary_color: undefined });
    vi.mocked(apiClient.patch).mockClear();
    auth.hotel = start;
  });

  it('warns before a new slug breaks links that are already in use', async () => {
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    open('/settings/hotel');
    fireEvent.change(screen.getByLabelText(/URL Slug/), { target: { value: 'grand-two' } });
    expect(screen.getByRole('alert')).toHaveTextContent('grand');
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/ }));
    expect(ask).toHaveBeenCalledOnce();
    expect(apiClient.patch).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/URL Slug/)).toHaveValue('grand');
    fireEvent.change(screen.getByLabelText(/URL Slug/), { target: { value: 'grand-two' } });
    ask.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/ }));
    await waitFor(() => expect(apiClient.patch).toHaveBeenCalled());
  });
});
