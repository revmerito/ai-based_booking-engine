import { addDays, differenceInCalendarDays, parseISO } from 'date-fns';

/**
 * Reads a `yyyy-MM-dd` day as local midnight. `new Date('2027-01-10')` is UTC
 * midnight, which is still the 9th for a guest in the Americas.
 */
export const parseDay = (value: string): Date =>
    /^\d{4}-\d{2}-\d{2}$/.test(value) ? parseISO(value) : new Date(value);

export interface StayRules { min_nights?: number | null; advance_purchase_days?: number | null }

/** The one-night stay the bar starts with, as early as the hotel accepts it. */
export const defaultStay = (rules?: StayRules | null): { from: Date; to: Date } => {
    const from = addDays(new Date(), rules?.advance_purchase_days || 0);
    return { from, to: addDays(from, 1) };
};

/** Which hotel rule the stay breaks, in a few words; null when it is fine. */
export function stayProblem(from: Date, to: Date, rules: StayRules): string | null {
    const days = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const advance = rules.advance_purchase_days || 0;
    if (differenceInCalendarDays(from, new Date()) < advance) return `Book ${days(advance, 'day')} ahead`;
    const nights = rules.min_nights || 1;
    if (differenceInCalendarDays(to, from) < nights) return `Minimum ${days(nights, 'night')}`;
    return null;
}

/** The nearest stay the hotel accepts: later and longer only where its rules ask for it. */
export function allowedStay(from: Date, to: Date, rules: StayRules): { from: Date; to: Date } {
    const earliest = addDays(new Date(), rules.advance_purchase_days || 0);
    const start = differenceInCalendarDays(from, earliest) < 0 ? earliest : from;
    const shortest = addDays(start, rules.min_nights || 1);
    return { from: start, to: differenceInCalendarDays(to, shortest) < 0 ? shortest : to };
}
