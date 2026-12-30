import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { addDays } from 'date-fns';
import ChainBookingWidget from '@/guest_booking/ChainBookingWidget';
import ChainChatEmbed from '@/guest_booking/ChainChatEmbed';
import { GuestPreferencesProvider } from '@/core/contexts/GuestPreferencesContext';
import { publicGet } from '@/core/api/publicBooking';
import { calendarThemeCss } from '@/guest_booking/calendarTheme';
import { defaultStay, stayProblem } from '@/guest_booking/dates';
import widgetLoader from '../../../public/widget-v3.js?raw';

vi.mock('@/core/api/publicBooking', () => ({ publicGet: vi.fn() }));

const chain = {
    id: 'c', name: 'Grand', slug: 'grand', primary_color: '#0f4d16', loyalty_enabled: false,
    properties: [
        { hotel_id: 'h1', name: 'Grand One', slug: 'one', currency: 'INR', guest_bot_enabled: true },
        { hotel_id: 'h2', name: 'Grand Two', slug: 'two', currency: 'INR' },
        { hotel_id: 'h3', name: 'Grand Three', slug: 'three', currency: 'INR', min_nights: 3, guest_bot_enabled: true },
    ],
};
const serve = (data: object) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => data })));
const show = (path = '/book/chain/grand/widget') => render(
    <GuestPreferencesProvider>
        <MemoryRouter initialEntries={[path]}>
            <Routes>
                <Route path="/book/chain/:chainSlug/widget" element={<ChainBookingWidget />} />
                <Route path="/book/chain/:chainSlug/chat" element={<ChainChatEmbed />} />
            </Routes>
        </MemoryRouter>
    </GuestPreferencesProvider>,
);

describe('chain widget', () => {
    const postMessage = vi.fn();
    const sent = (type: string) => postMessage.mock.calls.map(c => c[0]).filter(m => m.type === type);
    beforeEach(() => {
        postMessage.mockClear();
        vi.mocked(publicGet).mockImplementation(async (path: string) => {
            if (path.includes('/calendar')) return {};
            return path.includes('/one/') ? [{ rate_options: [{ price_per_night: 4500 }, { price_per_night: 4000 }] }] : [];
        });
        vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
        vi.stubGlobal('parent', { postMessage });
        vi.stubGlobal('open', vi.fn());
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ height: 180, bottom: 400 } as DOMRect);
        Element.prototype.scrollIntoView = vi.fn();
    });
    afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

    it('makes a plain iframe grow when the hotel list opens', async () => {
        serve(chain);
        show();
        const picker = await screen.findByText('Select a hotel');
        const heights = () => sent('RESIZE_SEARCH_WIDGET').map(m => m.height);
        await waitFor(() => expect(heights()).toEqual([180]));
        fireEvent.click(picker);
        await waitFor(() => expect(heights()).toContain(424));
    });

    it('asks the loader to lay the pickers over the page', async () => {
        window.history.replaceState(null, '', '/?loader=1');
        serve({ ...chain, widget_layout: 'ota' });
        show();
        fireEvent.click(await screen.findByText('Select a hotel'));
        await waitFor(() => expect(sent('RESIZE_OVERLAY').at(-1)).toMatchObject({ open: true, sheet: false }));
        await waitFor(() => expect(sent('WIDGET_HEIGHT').at(-1)).toMatchObject({ height: 424, baseHeight: 180 }));
        expect(sent('WIDGET_READY')[0].layout).toBe('ota');
        expect(sent('RESIZE_SEARCH_WIDGET')).toEqual([]);
    });

    it('lists the price, sold out or the stay rule of each hotel', async () => {
        serve(chain);
        show();
        fireEvent.click(await screen.findByText('Select a hotel'));
        const row = (name: string) => screen.getByText(name).closest('button')!;
        await waitFor(() => expect(row('Grand One')).toHaveTextContent('from₹4,000'));
        await waitFor(() => expect(row('Grand Two')).toHaveTextContent('Sold out'));
        expect(row('Grand Three')).toHaveTextContent('Minimum 3 nights');
    });

    it('opens the rooms of the chosen hotel, but not for a stay it refuses', async () => {
        serve(chain);
        show();
        fireEvent.click(await screen.findByText('Select a hotel'));
        fireEvent.click(await screen.findByText('Grand Three'));
        expect(await screen.findByText(/Grand Three: minimum 3 nights/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Search' }));
        expect(window.open).not.toHaveBeenCalled();
        expect(await screen.findByText('Select dates')).toBeInTheDocument();
        fireEvent.click(screen.getAllByText('Grand Three')[0]);
        fireEvent.click(await screen.findByText('Grand One'));
        fireEvent.click(await screen.findByRole('button', { name: 'Search' }));
        expect(vi.mocked(window.open).mock.calls[0][0]).toContain('/book/one/rooms?check_in=');
    });

    it('promises member savings only with an active program', async () => {
        serve(chain);
        const first = show();
        await screen.findByText('Select a hotel');
        expect(screen.queryByText(/Members save more/)).toBeNull();
        first.unmount();
        serve({ ...chain, loyalty_enabled: true });
        show();
        expect(await screen.findByText(/Members save more/)).toBeInTheDocument();
    });

    it('compact shows the lowest price and opens the hotel list', async () => {
        serve({ ...chain, widget_layout: 'far' });
        show();
        expect(await screen.findByText('₹4,000')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /Book Now/ }));
        fireEvent.click(await screen.findByText('Grand One'));
        expect(vi.mocked(window.open).mock.calls[0][0]).toContain('/book/one/rooms');
    });

    it('never shows made-up hotels when loading fails, and can retry', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
        show();
        const retry = await screen.findByText('Try again');
        serve(chain);
        fireEvent.click(retry);
        expect(await screen.findByText('Select a hotel')).toBeInTheDocument();
    });

    it('chat asks for the hotel first and can go back to the list', async () => {
        vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
            ok: true, json: async () => url.includes('/chain/') ? chain : { hotel_name: 'Grand One', guest_bot_enabled: true },
        })));
        show('/book/chain/grand/chat');
        fireEvent.click(await screen.findByRole('button', { name: 'Chat with us' }));
        const list = screen.getByRole('dialog');
        expect(within(list).queryByText('Grand Two')).toBeNull(); // no guest bot in its plan
        fireEvent.click(within(list).getByText('Grand One'));
        expect(await screen.findByText(/I'm the Grand One concierge/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Choose another hotel' }));
        expect(await screen.findByText('Grand Three')).toBeInTheDocument();
        expect(sent('CHAT_OPEN').length).toBeGreaterThan(0);
    });

    it('chat disappears when no hotel has it', async () => {
        serve({ ...chain, properties: [chain.properties[1]] });
        show('/book/chain/grand/chat');
        await waitFor(() => expect(sent('CHAT_DISABLED')).toHaveLength(1));
    });
});

it('the loader embeds the bar and the chat of a chain from one tag', () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div id="hotelier-booking-widget" data-chain-slug="grand"></div>';
    new Function(widgetLoader)();
    vi.runAllTimers();
    vi.useRealTimers();
    const sources = Array.from(document.getElementsByTagName('iframe')).map(f => new URL(f.src).pathname + new URL(f.src).search);
    expect(sources).toEqual(['/book/chain/grand/widget?loader=1', '/book/chain/grand/chat']);
    document.body.innerHTML = '';
});

describe('stay rules', () => {
    it('names the rule a stay breaks', () => {
        const today = new Date();
        expect(stayProblem(today, addDays(today, 1), {})).toBeNull();
        expect(stayProblem(today, addDays(today, 2), { min_nights: 3 })).toBe('Minimum 3 nights');
        expect(stayProblem(today, addDays(today, 2), { advance_purchase_days: 1 })).toBe('Book 1 day ahead');
        const first = defaultStay({ advance_purchase_days: 2 });
        expect(stayProblem(first.from, first.to, { advance_purchase_days: 2 })).toBeNull();
    });
});

it('calendar theme follows the setting and stays readable', () => {
    expect(calendarThemeCss('light', '#0f4d16', '#000000')).toBe('');
    expect(calendarThemeCss('theme', '#0f4d16', '#f5f0e0')).toContain('color: #0f172a');
    expect(calendarThemeCss('dark', '#0f4d16', '#ffffff')).toContain('background-color: #0f172a');
});
