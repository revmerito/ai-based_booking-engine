import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { expect, it, vi } from 'vitest';

const get = vi.fn();
const post = vi.fn();
vi.mock('@/core/api/client', () => ({
  API_BASE_URL: 'https://api.example.test',
  ApiClientError: class extends Error {},
  apiClient: { get: (...a: unknown[]) => get(...a), post: (...a: unknown[]) => post(...a) },
}));
vi.mock('@/core/contexts/AuthContext', () => ({ useAuth: () => ({ hotel: { id: 'h', slug: 'h' }, user: { role: 'OWNER' }, refreshHotel: vi.fn() }) }));
vi.mock('@/core/lib/hotelPath', () => ({ useHotelPath: () => ({ to: (p: string) => p }) }));
vi.mock('@/components/layout/PageShell', () => ({ PageShell: ({ children }: any) => <div>{children}</div> }));

import Integration from '@/settings/Integration';

it('keeps a new key on screen after the key list reloads', async () => {
  get.mockImplementation(async (url: string) => (url === '/integration/api-keys' ? [] : {}));
  post.mockResolvedValue({ id: 'k', name: 'Site', secret_key: 'one-time-value' });
  render(
    <MemoryRouter initialEntries={['/integration/api-keys']}>
      <Routes><Route path="/integration/:tab" element={<Integration />} /></Routes>
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: /Create API Key/ }));
  fireEvent.change(screen.getByPlaceholderText(/Main Website/), { target: { value: 'Site' } });
  const loads = () => get.mock.calls.filter(([u]) => u === '/integration/api-keys').length;
  const before = loads();
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  await waitFor(() => expect(loads()).toBe(before + 1));
  expect(await screen.findByText('one-time-value')).toBeInTheDocument();
  await new Promise((done) => setTimeout(done, 50));
  expect(screen.getByText('one-time-value')).toBeInTheDocument();
});
