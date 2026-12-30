import { useEffect, useState } from 'react';
import { quotePublicBooking, type StayQuote } from '@/core/api/publicBooking';

/**
 * The server's own total for a stay: stay offers, deals, coupons and points all
 * included, so the page never shows a price that differs from the one charged.
 * Returns null while a new quote is loading or when none is available; callers
 * then fall back to the price they worked out themselves.
 */
export function useStayQuote(hotelSlug: string | undefined, payload: object | null): StayQuote | null {
    const key = hotelSlug && payload ? JSON.stringify([hotelSlug, payload]) : '';
    const [result, setResult] = useState<{ key: string; quote: StayQuote } | null>(null);

    useEffect(() => {
        if (!key) return;
        let cancelled = false;
        const timer = setTimeout(() => {
            const [slug, body] = JSON.parse(key);
            quotePublicBooking(body, slug)
                .then(quote => { if (!cancelled && quote) setResult({ key, quote }); })
                .catch(() => { /* the page keeps its own total; booking re-checks it */ });
        }, 300);
        return () => { cancelled = true; clearTimeout(timer); };
    }, [key]);

    return result && result.key === key ? result.quote : null;
}

/** What to call the discount in a quote. */
export function discountLabel(quote: StayQuote | null): string {
    const code = quote?.promo_code || '';
    if (code.startsWith('STAY_OFFER_')) return 'Stay offer';
    return code ? `Discount (${code})` : 'Discount';
}
