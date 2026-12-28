import { useMemo } from 'react';
import { useAuth } from '@/core/contexts/AuthContext';
import { currencySymbol, formatMoney } from '@/core/utils/money';

/** Money in the signed-in hotel's own currency (Settings → Hotel Profile). */
export function useMoney() {
    const { hotel } = useAuth();
    const currency = hotel?.settings?.currency || 'INR';
    return useMemo(() => ({
        currency,
        symbol: currencySymbol(currency),
        /** ₹4,000 for whole amounts, ₹4,000.50 otherwise. */
        money: (amount: number | null | undefined) => {
            const rounded = Math.round((Number(amount) || 0) * 100) / 100;
            return formatMoney(rounded, currency, Number.isInteger(rounded) ? 0 : 2);
        },
        /** Short form for chart axes: ₹4k, ₹1.2L, $3.5M. */
        shortMoney: (amount: number) => {
            const symbol = currencySymbol(currency);
            const trim = (n: number) => String(Math.round(n * 10) / 10);
            if (currency === 'INR' && amount >= 100000) return `${symbol}${trim(amount / 100000)}L`;
            if (amount >= 1000000) return `${symbol}${trim(amount / 1000000)}M`;
            if (amount >= 1000) return `${symbol}${trim(amount / 1000)}k`;
            return `${symbol}${trim(amount)}`;
        },
    }), [currency]);
}
