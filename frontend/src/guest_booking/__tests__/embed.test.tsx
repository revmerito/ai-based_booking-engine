import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { embedAllowed } from '@/guest_booking/embed';
import { ChatWidget } from '@/guest_booking/components/public/ChatWidget';
import { ChatWidgetTab } from '@/settings/components/integration/ChatWidgetTab';
import { ApiKeysTab } from '@/settings/components/integration/ApiKeysTab';
import chatLoader from '../../../public/chat-loader.js?raw';
import widgetLoader from '../../../public/widget-v3.js?raw';

const config = (extra: object) => vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, json: async () => ({ hotel_name: 'Grand', primary_color: '#123456', ...extra }),
})));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); document.body.innerHTML = ''; document.head.innerHTML = ''; });

describe('embedAllowed', () => {
    it('follows the allowed websites list', () => {
        expect(embedAllowed('', 'https://any.com')).toBe(true);
        expect(embedAllowed('grand.com', 'https://www.grand.com')).toBe(true);
        expect(embedAllowed('www.grand.com, other.com', 'https://rooms.grand.com')).toBe(true);
        expect(embedAllowed('grand.com', 'https://notgrand.com')).toBe(false);
        expect(embedAllowed('grand.com', window.location.origin)).toBe(true);
    });
});

describe('guest chat', () => {
    it('is hidden when the plan has no guest bot', async () => {
        config({ guest_bot_enabled: false });
        render(<ChatWidget hotelSlug="grand" />);
        await waitFor(() => expect(fetch).toHaveBeenCalled());
        await new Promise(r => setTimeout(r, 20));
        expect(screen.queryByRole('button')).toBeNull();
    });

    it('shows once the hotel settings are known', async () => {
        config({ guest_bot_enabled: true });
        render(<ChatWidget hotelSlug="grand" />);
        expect(screen.queryByRole('button')).toBeNull();
        expect(await screen.findByRole('button', { name: 'Chat with the hotel' })).toBeInTheDocument();
    });
});

describe('guest chat answers', () => {
    const answer = async (response: object) => {
        Element.prototype.scrollIntoView = vi.fn();
        const fetchMock = vi.fn(async (url: string) => url.includes('widget-config')
            ? { ok: true, status: 200, json: async () => ({ hotel_name: 'Grand', guest_bot_enabled: true }) }
            : response);
        vi.stubGlobal('fetch', fetchMock);
        render(<ChatWidget hotelSlug="grand" defaultOpen />);
        fireEvent.change(await screen.findByLabelText('Message'), { target: { value: 'Room for 9 May?' } });
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));
        return fetchMock;
    };
    const stream = (...events: object[]) => {
        const text = events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
        const bytes = new TextEncoder().encode(text);
        // Cut in the middle of a line, as networks do.
        return { ok: true, status: 200, body: new ReadableStream({
            start(c) { c.enqueue(bytes.slice(0, 25)); c.enqueue(bytes.slice(25)); c.close(); },
        }) };
    };

    it('drops the introduction and shows the booking card', async () => {
        const booking = {
            checkInDate: '2027-05-09', checkOutDate: '2027-05-11', guests: 2, adults: 2, children: 0,
            rooms: [{ id: 'r', name: 'Lake', base_price: 1, rate_options: [{ id: 'p', name: 'Breakfast', price_per_night: 1500, total_price: 3000 }] }],
            totalRoomPrice: 3000, guest_info: { firstName: 'Asha', lastName: 'Rao', email: '', phone: '9876543210' },
        };
        await answer(stream({ token: 'Let me look.' }, { reset: true }, { token: 'It is ' }, { token: 'free ₹' },
            { final: `It is free ₹3,000.\n\nACTION:BOOKING_LINK|${JSON.stringify(booking)}` }));
        expect(await screen.findByText('Confirm & Book Now')).toBeInTheDocument();
        expect(screen.getByText('It is free ₹3,000.')).toBeInTheDocument();
        expect(screen.queryByText(/Let me look/)).toBeNull();
        expect(screen.getAllByText('Room for 9 May?')).toHaveLength(1);
    });

    it('says so when the hotel has no answers left or the answer is cut off', async () => {
        await answer({ ok: false, status: 429 });
        expect(await screen.findByText(/Too many messages/)).toBeInTheDocument();
        cleanup();
        await answer(stream({ token: 'It is' }));
        expect(await screen.findByText(/trouble connecting/)).toBeInTheDocument();
        expect(screen.queryByText('It is')).toBeNull();
    });
});

describe('embed loaders', () => {
    it('loads the chat of a brand with several hotels', () => {
        vi.useFakeTimers();
        new Function(widgetLoader)();
        new Function(chatLoader)();
        (window as any).HotelierChat.init({ chainSlug: 'grand', frontendUrl: 'https://app.example.com' });
        vi.runAllTimers();
        vi.useRealTimers();
        expect(document.getElementsByTagName('iframe')[0]?.getAttribute('src')).toBe('https://app.example.com/book/chain/grand/chat');
    });

    it('loads the chat on a page that still has the old placeholder div', () => {
        vi.useFakeTimers();
        document.body.innerHTML = '<div id="hotelier-chat-widget" data-hotel-slug="grand"></div>';
        new Function(widgetLoader)();
        new Function(chatLoader)();
        (window as any).HotelierChat.init({ hotelSlug: 'grand', frontendUrl: 'https://app.example.com' });
        vi.runAllTimers();
        vi.useRealTimers();
        // jsdom finds only the first of two equal ids, so look up by tag.
        expect(document.getElementsByTagName('iframe')[0]?.getAttribute('src')).toBe('https://app.example.com/book/grand/chat');
    });

    it('gives the hotel a chat snippet without that div', () => {
        config({});
        const { container } = render(<ChatWidgetTab hotel={{ slug: 'grand', feature_guest_bot: true }} activeHotelSlug="" copyToClipboard={() => {}} />);
        const code = container.querySelector('pre')?.textContent || '';
        expect(code).toContain("hotelSlug: 'grand'");
        expect(code).not.toContain('<div');
    });
});

describe('ApiKeysTab', () => {
    it('shows how to use a key', () => {
        const noop = async () => {};
        const { container } = render(<ApiKeysTab apiKeys={[]} onCreateKey={noop} onDeleteKey={noop} onToggleKey={noop} copyToClipboard={() => {}} />);
        expect(container.textContent).toContain('/partner/rooms');
        expect(container.textContent).toContain('X-API-Key');
    });
});
