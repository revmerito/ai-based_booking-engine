import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hotelKey, hotelLink, pagePath } from '@/core/lib/hotelPath';
import { DashboardLayout } from '../DashboardLayout';

const auth = vi.hoisted(() => ({ value: {} as any }));
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/core/contexts/AuthContext', () => ({ useAuth: () => auth.value }));
vi.mock('@/core/api/client', () => ({ apiClient: api }));
const impersonating = vi.hoisted(() => ({ token: null as string | null }));
vi.mock('@/core/api/impersonation', () => ({ impersonationToken: () => impersonating.token, endImpersonation: vi.fn() }));
vi.mock('../AppHeader', () => ({ AppHeader: () => null }));

const hibiscus = { id: 'h1', name: 'Hibiscus', slug: 'hibiscus', feature_ai_agent: true, settings: {} };
const hills = { id: 'h2', name: 'Hills', slug: 'hills', feature_ai_agent: true, settings: {} };

const Where = () => {
  const l = useLocation();
  return <p data-testid="where">{l.pathname + l.search + l.hash}</p>;
};
const Page = ({ name }: { name: string }) => <p>{name} page of {auth.value.hotel?.name}</p>;
const pages = (
  <>
    <Route path="dashboard" element={<Page name="Dashboard" />} />
    <Route path="agent" element={<Page name="Agent" />} />
    <Route path="settings/:tab" element={<Page name="Settings" />} />
    <Route path="loyalty" element={<Page name="Loyalty" />} />
  </>
);
const ui = (at: string) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={[at]}>
      <Where />
      <Link to="/hills/agent">other</Link>
      <Routes>
        <Route path="/login" element={<p>Login</p>} />
        <Route element={<DashboardLayout />}>{pages}</Route>
        <Route path="/:hotelSlug" element={<DashboardLayout />}>{pages}</Route>
      </Routes>
    </MemoryRouter>
  </QueryClientProvider>
);
const where = () => screen.getByTestId('where').textContent;

beforeEach(() => {
  window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as any;
  impersonating.token = null;
  api.get.mockReset().mockImplementation(async (path: string) => (path === '/properties' ? [hibiscus, hills] : hibiscus));
  api.post.mockReset().mockResolvedValue({});
  auth.value = {
    user: { role: 'OWNER', is_active: true }, hotel: hibiscus, isAuthenticated: true, isLoading: false, logout: vi.fn(),
    refreshHotel: vi.fn(async () => { auth.value = { ...auth.value, hotel: hills }; return true; }),
  };
});

describe('hotel links', () => {
  it('builds links from the slug, or the id when the slug would hide a page', () => {
    expect(hotelLink(hibiscus, '/agent')).toBe('/hibiscus/agent');
    for (const slug of ['book', 'login', 'settings', 'a b', 'x/y', '', null]) expect(hotelKey({ id: 'h9', slug })).toBe('h9');
    expect(hotelLink(null, '/agent')).toBe('/agent');
  });

  it('finds the page however the address is written', () => {
    for (const p of ['/hibiscus/agent', '/Hibiscus/AGENT/', '/hibiscus/%61gent', '/hibiscus//agent'])
      expect(pagePath(p, 'hibiscus')).toBe('/agent');
    expect(pagePath('/Agent')).toBe('/agent');
  });
});

describe('dashboard address', () => {
  it.each([
    ['/agent', '/hibiscus/agent'],
    ['/settings/taxes?a=1#b', '/hibiscus/settings/taxes?a=1#b'],
    ['/loyalty?tab=offers', '/hibiscus/loyalty?tab=offers'],
    ['/h1/agent', '/hibiscus/agent'],
    ['/HIBISCUS/agent', '/hibiscus/agent'],
  ])('%s becomes %s', async (old, link) => {
    render(ui(old));
    await waitFor(() => expect(where()).toBe(link));
    expect(screen.getByText(/page of Hibiscus/)).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('opens another hotel of this login, never showing the old one under its link', async () => {
    let finish!: () => void;
    api.post.mockReturnValue(new Promise<void>((done) => { finish = done; }));
    const view = render(ui('/hills/agent'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/properties/switch/h2', {}));
    expect(screen.queryByText(/page of/)).toBeNull();
    await act(async () => finish());
    view.rerender(ui('/hills/agent'));
    expect(await screen.findByText('Agent page of Hills')).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('does not open a hotel that is not on this login', async () => {
    render(ui('/someone-else/agent'));
    expect(await screen.findByText('This hotel is not on your login')).toBeInTheDocument();
    expect(screen.queryByText(/page of/)).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('keeps staff "Login As" in its one hotel', async () => {
    impersonating.token = 'x';
    render(ui('/hills/agent'));
    expect(await screen.findByText('This hotel is not on your login')).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('shows nothing when the API refuses to open the hotel', async () => {
    api.post.mockRejectedValue(new Error('403'));
    render(ui('/hills/agent'));
    expect(await screen.findByText('Could not open this hotel')).toBeInTheDocument();
    expect(screen.queryByText(/page of/)).toBeNull();
  });

  it.each(['/hibiscus/agent', '/hibiscus/AGENT', '/hibiscus/%61gent/'])('still checks the role for %s', async (at) => {
    auth.value.user = { role: 'STAFF', is_active: true };
    render(ui(at));
    expect(await screen.findByText('Permission Required')).toBeInTheDocument();
    expect(screen.queryByText(/page of/)).toBeNull();
  });

  it('still respects a locked module', async () => {
    auth.value.hotel = { ...hibiscus, settings: { locked_modules: ['/loyalty'] } };
    render(ui('/hibiscus/loyalty'));
    expect(await screen.findByText('Permission Required')).toBeInTheDocument();
  });

  it('follows a changed slug', async () => {
    const view = render(ui('/hibiscus/agent'));
    auth.value = { ...auth.value, hotel: { ...hibiscus, slug: 'hibiscus-stays' } };
    act(() => screen.getByText('other').focus());
    view.rerender(ui('/hibiscus/agent'));
    await waitFor(() => expect(where()).toBe('/hibiscus-stays/agent'));
    expect(api.post).not.toHaveBeenCalled();
  });

  it('pauses when another tab opened another hotel', async () => {
    render(ui('/hibiscus/agent'));
    api.get.mockResolvedValue(hills);
    act(() => { window.dispatchEvent(new CustomEvent('hotel-changed-elsewhere')); });
    expect(await screen.findByText('Another hotel is open in a different tab')).toBeInTheDocument();
    expect(screen.queryByText(/page of/)).toBeNull();
  });

  it('asks for a login first', async () => {
    auth.value = { ...auth.value, isAuthenticated: false, user: null, hotel: null };
    render(ui('/hibiscus/agent'));
    expect(await screen.findByText('Login')).toBeInTheDocument();
    expect(api.get).not.toHaveBeenCalled();
  });
});
