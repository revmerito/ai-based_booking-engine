import { useEffect, useState } from 'react';
import { format } from 'date-fns';
import { publicGet } from '@/core/api/publicBooking';
import { stayProblem } from '@/guest_booking/dates';

export interface ChainProperty {
    hotel_id: string;
    name: string;
    slug: string;
    city?: string | null;
    logo_url?: string | null;
    currency?: string;
    min_nights?: number;
    advance_purchase_days?: number;
    guest_bot_enabled?: boolean;
    allowed_domains?: string;
}

export interface ChainInfo {
    id: string;
    name: string;
    slug: string;
    logo_url?: string | null;
    primary_color?: string | null;
    properties: ChainProperty[];
    city_count?: number;
    loyalty_enabled?: boolean;
    widget_layout?: string;
    widget_bg_color?: string;
    widget_theme?: string;
    widget_show_price?: boolean;
    widget_show_loyalty?: boolean;
    widget_show_property_count?: boolean;
}

function getApiUrl(): string {
    if (window.location.hostname.includes('staybooker.ai')) return 'https://api.staybooker.ai/api/v1';
    return import.meta.env.VITE_API_URL || 'https://ai-basedbooking-engine-production.up.railway.app/api/v1';
}

export async function fetchChain(slug: string): Promise<ChainInfo> {
    const res = await fetch(`${getApiUrl()}/public/chain/${encodeURIComponent(slug)}`);
    if (!res.ok) throw new Error(`Chain ${res.status}`);
    return res.json();
}

/** What the hotel list says about a hotel for the chosen stay. */
export type StayOffer = { price: number } | { soldOut: true } | { rule: string } | { loading: true };

export interface Stay { from?: Date; to?: Date; adults: number; children: number; rooms: number }

// Bounds the requests a very large chain can cause when its list opens.
const MAX_PRICED = 30;
const PARALLEL = 4;

/**
 * Lowest nightly rate per hotel for the stay, from the same search that prices
 * the next page. Hotels that fail to load are left out: no label beats a wrong one.
 */
export function useStayOffers(properties: ChainProperty[], stay: Stay, enabled: boolean): Record<string, StayOffer> {
    const [offers, setOffers] = useState<Record<string, StayOffer>>({});
    const { from, to, adults, children, rooms } = stay;
    const query = from && to
        ? new URLSearchParams({
            check_in: format(from, 'yyyy-MM-dd'), check_out: format(to, 'yyyy-MM-dd'),
            adults: String(adults), children: String(children), rooms: String(rooms), guests: String(adults + children),
        }).toString()
        : '';

    useEffect(() => {
        if (!enabled) return;
        if (!query || !from || !to) { setOffers({}); return; }
        let cancelled = false;
        const initial: Record<string, StayOffer> = {};
        const queue: ChainProperty[] = [];
        for (const p of properties.slice(0, MAX_PRICED)) {
            const rule = stayProblem(from, to, p);
            if (rule) initial[p.slug] = { rule };
            else { initial[p.slug] = { loading: true }; queue.push(p); }
        }
        setOffers(initial);
        const worker = async () => {
            for (let p = queue.shift(); p && !cancelled; p = queue.shift()) {
                const { slug } = p;
                let offer: StayOffer | undefined;
                try {
                    const list = await publicGet<{ rate_options?: { price_per_night: number }[] }[]>(`/hotels/${slug}/rooms?${query}`);
                    const prices = list.flatMap(r => (r.rate_options || []).map(o => o.price_per_night)).filter(n => n > 0);
                    offer = prices.length ? { price: Math.min(...prices) } : { soldOut: true };
                } catch { /* no label */ }
                if (cancelled) return;
                setOffers(prev => {
                    const next = { ...prev };
                    if (offer) next[slug] = offer; else delete next[slug];
                    return next;
                });
            }
        };
        for (let i = 0; i < PARALLEL; i++) worker();
        return () => { cancelled = true; };
    }, [properties, query, enabled]);  // eslint-disable-line react-hooks/exhaustive-deps

    return offers;
}
