import type { PublicRoomSearchResult, RateOption } from '@/core/types/api';

export const FREE_CANCELLATION = 'Free Cancellation';
export const NON_REFUNDABLE = 'Non-Refundable';
export const MEAL_PLAN_ORDER = ['EP', 'CP', 'MAP', 'AP'];

// Older rate plans were saved with a label instead of the code.
const MEAL_PLAN_ALIASES: Record<string, string> = {
    '': 'EP',
    'ROOM ONLY': 'EP',
    'EUROPEAN PLAN': 'EP',
    BREAKFAST: 'CP',
    'WITH BREAKFAST': 'CP',
    'BREAKFAST ONLY': 'CP',
    'BREAKFAST INCLUDED': 'CP',
    'BED AND BREAKFAST': 'CP',
    'CONTINENTAL PLAN': 'CP',
    'HALF BOARD': 'MAP',
    'MODIFIED AMERICAN PLAN': 'MAP',
    'FULL BOARD': 'AP',
    'ALL MEALS': 'AP',
    'AMERICAN PLAN': 'AP',
};

export function mealPlanCode(value?: string | null): string {
    const raw = (value || '').trim();
    const key = raw.toUpperCase().replace(/[\s_-]+/g, ' ');
    if (MEAL_PLAN_ORDER.includes(key)) return key;
    return MEAL_PLAN_ALIASES[key] ?? raw;
}

/** Can the guest still cancel this rate for free? False once the deadline has passed. */
export const isFreeCancellation = (rate: RateOption) =>
    rate.is_refundable && rate.free_cancellation !== false;

export interface RoomFilters {
    searchType: 'room' | 'package';
    maxPrice: number;
    mealPlans: string[];
    cancellation: string[];
    amenities: string[];
    bedTypes: string[];
    views: string[];
    policies: string[];
}

export type RoomSort = 'price_asc' | 'price_desc' | 'recommended';

const ratesOfType = (room: PublicRoomSearchResult, searchType: RoomFilters['searchType']) =>
    (room.rate_options || []).filter(r => !!r.is_package === (searchType === 'package'));

const POLICY_CHECKS: Record<string, (room: PublicRoomSearchResult) => boolean> = {
    'Smoking Allowed': r => !!r.smoking_allowed,
    'Pet Friendly': r => !!r.is_pet_friendly,
    'Extra Bed Allowed': r => !!r.extra_bed_allowed,
};

/** One rate has to satisfy price, meal plan and cancellation together. */
function matchesRate(rate: RateOption, f: RoomFilters): boolean {
    if ((rate.total_price || 0) > f.maxPrice) return false;
    if (f.mealPlans.length > 0 && !f.mealPlans.includes(mealPlanCode(rate.meal_plan_code))) return false;
    return f.cancellation.length === 0 || f.cancellation.some(c =>
        c === FREE_CANCELLATION ? isFreeCancellation(rate) : !rate.is_refundable);
}

function matchesRoom(room: PublicRoomSearchResult, f: RoomFilters): boolean {
    return f.amenities.every(name => (room.amenities || []).some(a => a.name === name))
        && (f.bedTypes.length === 0 || f.bedTypes.includes(room.bed_type || ''))
        && (f.views.length === 0 || f.views.includes(room.view || ''))
        && f.policies.every(p => POLICY_CHECKS[p]?.(room) ?? true);
}

/** Rooms that still have a bookable rate under the filters, each with only its matching rates. */
export function filterRooms(rooms: PublicRoomSearchResult[], f: RoomFilters, sortBy: RoomSort) {
    const lowest = (rates: RateOption[]) => Math.min(...rates.map(r => r.total_price || 0));
    // "Recommended" leads with the best price.
    const direction = sortBy === 'price_desc' ? -1 : 1;
    return rooms
        .filter(room => matchesRoom(room, f))
        .map(room => ({ room, rates: ratesOfType(room, f.searchType).filter(r => matchesRate(r, f)) }))
        .filter(({ rates }) => rates.length > 0)
        .sort((a, b) => direction * (lowest(a.rates) - lowest(b.rates)));
}

/**
 * Choices worth offering for these rooms. A ticked choice always stays listed,
 * so a new search can never leave a filter on that the guest cannot see.
 */
export function filterOptions(allRooms: PublicRoomSearchResult[], f: RoomFilters) {
    // Only rooms sold on this tab: a view no package has would always give zero results.
    const rooms = allRooms.filter(r => ratesOfType(r, f.searchType).length > 0);
    const rates = rooms.flatMap(r => ratesOfType(r, f.searchType));
    const options = (values: (string | null | undefined)[], selected: string[]) =>
        Array.from(new Set([...values, ...selected].filter((v): v is string => !!v))).sort();
    const rank = (code: string) => (MEAL_PLAN_ORDER.indexOf(code) + 1) || MEAL_PLAN_ORDER.length + 1;

    return {
        mealPlans: options(rates.map(r => mealPlanCode(r.meal_plan_code)), f.mealPlans)
            .sort((a, b) => rank(a) - rank(b)),
        cancellation: options(rates.map(r =>
            isFreeCancellation(r) ? FREE_CANCELLATION : r.is_refundable ? null : NON_REFUNDABLE), f.cancellation),
        amenities: options(rooms.flatMap(r => (r.amenities || []).map(a => a.name)), f.amenities),
        bedTypes: options(rooms.map(r => r.bed_type), f.bedTypes),
        views: options(rooms.map(r => r.view), f.views),
        policies: Object.keys(POLICY_CHECKS).filter(p => f.policies.includes(p) || rooms.some(POLICY_CHECKS[p])),
    };
}

/** Slider maximum: the dearest rate of this search, rounded up to a tidy number. */
export function priceCeilingFor(rooms: PublicRoomSearchResult[], searchType: RoomFilters['searchType']): number {
    const top = Math.max(0, ...rooms.flatMap(r => ratesOfType(r, searchType).map(o => o.total_price || 0)));
    if (top <= 0) return 1000;
    const unit = Math.pow(10, Math.max(0, Math.floor(Math.log10(top)) - 1));
    return Math.ceil(top / unit) * unit;
}
