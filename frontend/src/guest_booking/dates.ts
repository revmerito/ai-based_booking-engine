import { parseISO } from 'date-fns';

/**
 * Reads a `yyyy-MM-dd` day as local midnight. `new Date('2027-01-10')` is UTC
 * midnight, which is still the 9th for a guest in the Americas.
 */
export const parseDay = (value: string): Date =>
    /^\d{4}-\d{2}-\d{2}$/.test(value) ? parseISO(value) : new Date(value);
