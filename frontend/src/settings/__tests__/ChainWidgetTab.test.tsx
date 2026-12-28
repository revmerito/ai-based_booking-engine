import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ChainWidgetTab } from '@/settings/components/integration/ChainWidgetTab';

vi.mock('@/core/api/client', () => ({ apiClient: { get: vi.fn().mockResolvedValue({}), put: vi.fn() } }));
vi.mock('@/core/api/publicBooking', () => ({
  publicGet: vi.fn().mockResolvedValue({ properties: [{ hotel_id: 'h1', name: 'Grand One', city: 'Pune' }, { hotel_id: 'h2', name: 'Grand Two' }] }),
}));

describe('ChainWidgetTab', () => {
  it('links to the dashboard host and lists the brand hotels', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('location', { ...window.location, origin: 'https://app.example.com' });
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <ChainWidgetTab chainSlug="grand" chainName="Grand" isChainOwner />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Grand Two')).toBeInTheDocument();
    const link = 'https://app.example.com/book/chain/grand/widget';
    expect(screen.getByDisplayValue(link)).toBeInTheDocument();
    expect(container.querySelector('pre')?.textContent).toContain(link);
    expect(container.innerHTML).not.toContain('widget-loader.js');
    vi.unstubAllGlobals();
  });
});
