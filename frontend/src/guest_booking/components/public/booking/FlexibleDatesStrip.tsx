import { useEffect, useState } from 'react';
import { addDays, format, startOfDay } from 'date-fns';
import { publicGet } from '@/core/api/publicBooking';
import { cn } from '@/core/lib/utils';
import { parseDay } from '@/guest_booking/dates';
import type { PublicRoomSearchResult } from '@/core/types/api';

const SHIFTS = [-3, -2, -1, 0, 1, 2, 3];

interface FlexibleDatesStripProps {
    hotelSlug: string;
    checkIn: string;
    checkOut: string;
    adults: number;
    children: number;
    rooms: number;
    advancePurchaseDays: number;
    formatCurrency: (amount: number) => string;
    themeColor: string;
    /** Show package prices instead of room prices. */
    packages?: boolean;
    onPick: (checkIn: Date, checkOut: Date) => void;
}

/** Lowest price for the stay; null when nothing is free. */
const lowestPrice = (rooms: PublicRoomSearchResult[], packages: boolean): number | null => {
    const prices = rooms
        .filter(r => (r.available_rooms ?? 0) > 0)
        .flatMap(r => (r.rate_options || []).filter(o => !!o.is_package === packages).map(o => o.total_price));
    return prices.length ? Math.min(...prices) : null;
};

/** The same stay moved up to three days earlier or later, with real prices. */
export function FlexibleDatesStrip({
    hotelSlug, checkIn, checkOut, adults, children, rooms, advancePurchaseDays, formatCurrency, themeColor, packages = false, onPick,
}: FlexibleDatesStripProps) {
    const [found, setFound] = useState<Record<string, PublicRoomSearchResult[] | 'error'>>({});
    // missing = loading, null = sold out, 'error' = could not check
    const prices: Record<string, number | null | 'error'> = Object.fromEntries(
        Object.entries(found).map(([day, rooms]) => [day, rooms === 'error' ? rooms : lowestPrice(rooms, packages)]));

    const earliest = addDays(startOfDay(new Date()), advancePurchaseDays);
    const stays = SHIFTS
        .map(shift => ({ shift, from: addDays(parseDay(checkIn), shift), to: addDays(parseDay(checkOut), shift) }))
        .filter(stay => stay.from >= earliest);

    useEffect(() => {
        let cancelled = false;
        setFound({});
        stays.forEach(({ from, to }) => {
            const key = format(from, 'yyyy-MM-dd');
            const query = new URLSearchParams({
                check_in: key,
                check_out: format(to, 'yyyy-MM-dd'),
                guests: String(adults + children),
                adults: String(adults),
                children: String(children),
                rooms: String(rooms),
            });
            publicGet<PublicRoomSearchResult[]>(`/hotels/${hotelSlug}/rooms?${query}`)
                .catch(() => 'error' as const)
                .then(result => { if (!cancelled) setFound(prev => ({ ...prev, [key]: result })); });
        });
        return () => { cancelled = true; };
    }, [hotelSlug, checkIn, checkOut, adults, children, rooms, advancePurchaseDays]); // eslint-disable-line react-hooks/exhaustive-deps

    if (stays.length === 0) return null;
    const known = Object.values(prices).filter((p): p is number => typeof p === 'number');
    const cheapest = new Set(known).size > 1 ? Math.min(...known) : null;

    return (
        <section aria-label="Nearby dates" className="-mt-2 mb-8 max-w-5xl mx-auto">
            <p className="mb-2 text-sm font-semibold text-slate-700">Nearby dates, lowest {packages ? 'package' : 'room'} price for your stay</p>
            <div className="flex gap-2 overflow-x-auto pb-2">
                {stays.map(({ shift, from, to }) => {
                    const price = prices[format(from, 'yyyy-MM-dd')];
                    const selected = shift === 0;
                    return (
                        <button
                            key={shift}
                            type="button"
                            aria-pressed={selected}
                            disabled={selected || price === null}
                            onClick={() => onPick(from, to)}
                            className={cn(
                                "min-w-[116px] flex-1 rounded-xl border bg-white px-3 py-2.5 text-center transition-colors",
                                selected ? "border-2" : price === null ? "border-slate-200 opacity-60" : "border-slate-200 hover:border-slate-400",
                            )}
                            style={selected ? { borderColor: themeColor } : undefined}
                        >
                            <span className="block text-xs font-medium text-slate-600">{format(from, 'd MMM')} – {format(to, 'd MMM')}</span>
                            {price === undefined ? (
                                <span className="mx-auto mt-2 block h-3 w-12 animate-pulse rounded-full bg-slate-200" aria-label="Loading price" />
                            ) : (
                                <span className={cn("mt-1 block text-sm font-bold", typeof price !== 'number' ? "text-slate-500" : price === cheapest ? "text-emerald-700" : "text-slate-900")}>
                                    {price === null ? 'Sold out' : price === 'error' ? 'See rooms' : formatCurrency(price)}
                                </span>
                            )}
                        </button>
                    );
                })}
            </div>
        </section>
    );
}
