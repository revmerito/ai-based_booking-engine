import { parseISO, startOfDay } from 'date-fns';

/**
 * Reads a `yyyy-MM-dd` day as local midnight. `new Date('2027-01-10')` is UTC
 * midnight, which is still the 9th for a guest in the Americas.
 */
export const parseDay = (value: string): Date =>
    /^\d{4}-\d{2}-\d{2}$/.test(value) ? parseISO(value) : new Date(value);

/**
 * Stay after the guest taps `day`: check-in first, then check-out. A finished
 * stay starts over, because DayPicker's own range mode would keep the old
 * check-in and stretch the stay to the tapped day.
 */
export const nextStay = (from: Date | undefined, to: Date | undefined, day: Date): { from: Date; to?: Date } =>
    from && !to && startOfDay(day) > startOfDay(from) ? { from, to: day } : { from: day };
