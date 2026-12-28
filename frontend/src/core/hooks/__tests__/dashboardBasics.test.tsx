import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const auth = vi.hoisted(() => ({ hotel: { settings: { currency: 'INR' } } as any }));
const get = vi.hoisted(() => vi.fn());
vi.mock('@/core/contexts/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('@/core/api/client', () => ({ apiClient: { get }, ApiClientError: class extends Error {} }));
vi.mock('@/finance/components/rates/RatePlanDialog', () => ({ RatePlanDialog: () => null }));

import { useMoney } from '@/core/hooks/useMoney';
import { AnimatedCounter } from '@/components/ui/animated-counter';
import { RatesPage } from '@/finance/Rates';

beforeEach(() => {
    auth.hotel = { settings: { currency: 'INR' } };
    vi.stubGlobal('IntersectionObserver', class {
        constructor(private cb: any) {}
        observe(target: Element) { this.cb([{ isIntersecting: true, target }], this); }
        unobserve() {}
        disconnect() {}
    });
});

describe('useMoney', () => {
    it("uses the hotel's own currency", () => {
        expect(renderHook(() => useMoney()).result.current.money(4000)).toBe('₹4,000');
        auth.hotel = { settings: { currency: 'USD' } };
        const { money, symbol, shortMoney } = renderHook(() => useMoney()).result.current;
        expect([money(4000), money(12.5), symbol, shortMoney(4000)]).toEqual(['$4,000', '$12.50', '$', '$4k']);
    });
});

describe('AnimatedCounter', () => {
    it('ends on the exact number, decimals included', async () => {
        render(<><AnimatedCounter value={0.3} formatter={v => `${v}%`} /><AnimatedCounter value={4000} /></>);
        await waitFor(() => expect(screen.getByText('0.3%')).toBeTruthy(), { timeout: 3000 });
        await waitFor(() => expect(screen.getByText('4000')).toBeTruthy(), { timeout: 3000 });
    });
});

describe('Rate Plans', () => {
    const show = () => render(<MemoryRouter><RatesPage /></MemoryRouter>);

    it('searches the plans', async () => {
        get.mockResolvedValue([
            { id: '1', name: 'Flexible', meal_plan: 'EP', is_active: true },
            { id: '2', name: 'Bed and Breakfast', meal_plan: 'CP', is_active: true },
        ]);
        show();
        await screen.findByText('Flexible');
        fireEvent.change(screen.getByPlaceholderText('Search rate plans...'), { target: { value: 'breakfast' } });
        expect(screen.queryByText('Flexible')).toBeNull();
        expect(screen.getByText('Bed and Breakfast')).toBeTruthy();
    });

    it('says what guests book when there is no plan', async () => {
        get.mockResolvedValue([]);
        show();
        expect(await screen.findByText(/free cancellation until check-in/)).toBeTruthy();
    });
});
