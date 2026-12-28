import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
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

describe('embed loaders', () => {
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
