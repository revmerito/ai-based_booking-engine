import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import ChainBookingWidget from '@/guest_booking/ChainBookingWidget';
import { nextStay } from '@/guest_booking/dates';

vi.mock('@/core/api/publicBooking', () => ({ publicGet: vi.fn().mockResolvedValue({}) }));

const chain = {
    id: 'c', name: 'Grand', slug: 'grand', primary_color: '#0f4d16',
    properties: [
        { hotel_id: 'h1', name: 'Grand One', slug: 'one', primary_color: '#d11026' },
        { hotel_id: 'h2', name: 'Grand Two', slug: 'two' },
    ],
};
const show = () => render(
    <MemoryRouter initialEntries={['/book/chain/grand/widget']}>
        <Routes><Route path="/book/chain/:chainSlug/widget" element={<ChainBookingWidget />} /></Routes>
    </MemoryRouter>,
);

describe('ChainBookingWidget', () => {
    const postMessage = vi.fn();
    beforeEach(() => {
        postMessage.mockClear();
        vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
        vi.stubGlobal('parent', { postMessage });
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ height: 180, bottom: 400 } as DOMRect);
        Element.prototype.scrollIntoView = vi.fn();
    });
    afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

    it('asks the host page for room, and for more when the hotel list opens', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => chain }));
        show();
        const picker = await screen.findByText('Select a property');
        const heights = () => postMessage.mock.calls.map(c => c[0]).filter(m => m.type === 'RESIZE_SEARCH_WIDGET').map(m => m.height);
        expect(heights()).toEqual([180]);
        fireEvent.click(picker);
        await waitFor(() => expect(heights()).toContain(424));
        fireEvent.click(await screen.findByText('Grand One'));
        const search = screen.getByRole('button', { name: /availability|search/i });
        expect(search).toBeInTheDocument();
        expect(document.querySelector('style')?.textContent).not.toContain('#d11026');
    });

    it('never shows made-up hotels when loading fails, and can retry', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true, json: async () => chain });
        vi.stubGlobal('fetch', fetchMock);
        show();
        fireEvent.click(await screen.findByText('Try again'));
        expect(await screen.findByText('Select a property')).toBeInTheDocument();
    });
});

describe('nextStay', () => {
    const d = (n: number) => new Date(2027, 0, n);
    it('starts over after a finished stay, then takes the check-out', () => {
        expect(nextStay(d(1), d(2), d(10))).toEqual({ from: d(10) });
        expect(nextStay(d(10), undefined, d(12))).toEqual({ from: d(10), to: d(12) });
        expect(nextStay(d(10), undefined, d(8))).toEqual({ from: d(8) });
        expect(nextStay(d(10), undefined, d(10))).toEqual({ from: d(10) });
    });
});
