import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { DASHBOARD_SECTIONS } from '@/core/lib/rolePermissions';
import { SidebarProvider } from '@/components/ui/sidebar';
import { AppSidebar } from '../AppSidebar';

const auth = vi.hoisted(() => ({ value: {} as any }));
vi.mock('@/core/contexts/AuthContext', () => ({ useAuth: () => auth.value }));

beforeAll(() => {
  window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as any;
});
const show = (role: string, at: string) => {
  auth.value = { user: { name: 'A B', role }, hotel: { name: 'H', feature_ai_agent: true, settings: {} }, logout: vi.fn() };
  render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path="/:hotelSlug/*" element={<SidebarProvider><AppSidebar /></SidebarProvider>} />
      </Routes>
    </MemoryRouter>,
  );
};
const hrefs = () => screen.getAllByRole('link').map((l) => l.getAttribute('href'));

describe('AppSidebar', () => {
  it('is short, and still reaches every dashboard section', () => {
    show('OWNER', '/hibiscus/dashboard');
    const groups = screen.getAllByRole('button', { expanded: false });
    expect(hrefs().length + groups.length).toBeLessThanOrEqual(8);
    const seen = new Set(hrefs());
    for (const group of groups) {
      fireEvent.click(group);
      hrefs().forEach((h) => seen.add(h));
    }
    expect([...seen].sort()).toEqual(DASHBOARD_SECTIONS.map((s) => `/hibiscus${s.path}`).sort());
  });

  it('opens the group of the page on screen, sub-pages included', () => {
    show('OWNER', '/hibiscus/settings/branding');
    expect(screen.getByRole('button', { expanded: true })).toHaveTextContent('Settings');
    expect(screen.getByRole('link', { name: 'Hotel Settings' })).toHaveAttribute('data-active', 'true');
  });

  it('shows staff only what they may open', () => {
    show('STAFF', '/hibiscus/bookings');
    expect(hrefs()).toEqual(['/hibiscus/bookings', '/hibiscus/availability', '/hibiscus/guests']);
    expect(screen.queryByText('Rooms & Rates')).toBeNull();
  });
});
