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
