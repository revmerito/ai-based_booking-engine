/**
 * Format an amount in the hotel's own currency (Settings → Hotel Profile).
 * Never hardcode a currency/symbol in guest-facing UI — this is multi-tenant.
 */
export function formatMoney(amount: number, currency?: string | null, maximumFractionDigits = 2): string {
    const code = (currency || 'INR').toUpperCase();
    try {
        return new Intl.NumberFormat(code === 'INR' ? 'en-IN' : 'en-US', {
            style: 'currency',
            currency: code,
            maximumFractionDigits,
        }).format(amount || 0);
    } catch {
        return `${code} ${(amount || 0).toFixed(maximumFractionDigits)}`;
    }
}

/** The symbol for a currency code: ₹, $, €; the code itself when it has none. */
export function currencySymbol(currency?: string | null): string {
    const code = (currency || 'INR').toUpperCase();
    try {
        return new Intl.NumberFormat('en-US', { style: 'currency', currency: code, currencyDisplay: 'narrowSymbol' })
            .formatToParts(0).find(p => p.type === 'currency')?.value || code;
    } catch {
        return code;
    }
}
