// Public booking API used by the React booking pages.
//
// Booking execution (search pricing, quotes, reservations, Razorpay orders and
// verification, cancellation, loyalty) is owned by the native Go service. The
// edge (Cloudflare worker / Nginx / Vite proxy) routes same-origin
// `/api/v1/public/*` to Go, so the existing React UI keeps working unchanged
// while Go does the work. Go protects writes with an HttpOnly session cookie,
// an Origin check and the `X-Booking-Request` header, and it requires a fresh
// quote total on every reservation.
//
// The built website always uses Go. In local dev without Go, the probe below
// falls back to the legacy Python API.

import { apiClient, ApiClientError } from '@/core/api/client';
import { formatMoney } from '@/core/utils/money';

const GO_BASE = '/api/v1/public';

type Mode = 'go' | 'python';

let modePromise: Promise<Mode> | null = null;
let sessionPromise: Promise<void> | null = null;

const forcedMode = (): Mode | null => {
    const flag = import.meta.env.VITE_PUBLIC_BOOKING_GO;
    if (flag === 'true') return 'go';
    if (flag === 'false') return 'python';
    // No probe on the live site: it held up every first request by a second.
    return import.meta.env.PROD ? 'go' : null;
};

async function readJson(response: Response): Promise<any> {
    const type = response.headers.get('content-type') || '';
    if (!type.includes('application/json')) return null;
    try {
        return await response.json();
    } catch {
        return null;
    }
}

// Creates (or refreshes) the Go browser session. Resolves only when Go answered.
function ensureSession(force = false): Promise<void> {
    if (!sessionPromise || force) {
        sessionPromise = fetch(`${GO_BASE}/booking-session`, { credentials: 'same-origin', cache: 'no-store' })
            .then(async (res) => {
                const body = await readJson(res);
                if (!res.ok || !body?.ready) throw new Error('Go booking session unavailable');
            })
            .catch((err) => {
                sessionPromise = null;
                throw err;
            });
    }
    return sessionPromise;
}

/** Resolves which backend serves public booking for this page load. */
export function publicBookingMode(): Promise<Mode> {
    if (!modePromise) {
        const forced = forcedMode();
        modePromise = forced
            ? Promise.resolve(forced)
            : ensureSession().then(() => 'go' as Mode, () => 'python' as Mode);
    }
    return modePromise;
}

async function goFetch<T>(path: string, init: RequestInit = {}, retried = false): Promise<T> {
    const isWrite = (init.method || 'GET') !== 'GET';
    if (isWrite) await ensureSession();
    const response = await fetch(`${GO_BASE}${path}`, {
        ...init,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
            ...(isWrite ? { 'Content-Type': 'application/json', 'X-Booking-Request': '1' } : {}),
            ...(init.headers as Record<string, string> | undefined),
        },
    });
    const body = await readJson(response);
    if (!response.ok) {
        // Expired browser session: mint a new one and retry once.
        if (response.status === 401 && !retried) {
            await ensureSession(true);
            return goFetch<T>(path, init, true);
        }
        const detail = typeof body?.detail === 'string' ? body.detail : 'Request failed';
        throw new ApiClientError(detail, response.status);
    }
    return body as T;
}

const goPost = <T>(path: string, data: unknown, headers?: Record<string, string>) =>
    goFetch<T>(path, { method: 'POST', body: JSON.stringify(data), headers });

/** The real booking email with a made-up booking, for the settings page. Sends nothing. */
export const previewBookingEmail = (slug: string, body: {
    event: 'booking_confirmed' | 'booking_cancelled'; staff: boolean; message: string; signature: string; template: string;
}) => goPost<{ subject: string; html: string }>(`/hotels/${encodeURIComponent(slug)}/email-preview`, body);

const inFlight = new Map<string, Promise<unknown>>();

/** Read-only public endpoint served identically by Go and Python. `path` starts after `/public`. */
export async function publicGet<T>(path: string): Promise<T> {
    const load = async () => (await publicBookingMode()) === 'go' ? goFetch<T>(path) : apiClient.get<T>(`/public${path}`);
    // Prices and availability (paths with a query) are always asked for afresh.
    if (path.includes('?')) return load();
    // Several parts of the page ask for the same hotel at once: share the answer.
    let request = inFlight.get(path) as Promise<T> | undefined;
    if (!request) {
        request = load().finally(() => inFlight.delete(path));
        inFlight.set(path, request);
    }
    return request;
}

/** POST /loyalty-offers — same contract on both backends. */
export async function postLoyaltyOffers<T = any>(body: { hotel_id: string; room_type_id?: string | null; nights?: number | null }): Promise<T> {
    if ((await publicBookingMode()) === 'go') {
        return goPost<T>('/loyalty-offers', {
            hotel_id: body.hotel_id,
            room_type_id: body.room_type_id || '',
            nights: body.nights || 0,
        });
    }
    return apiClient.post<T>('/public/loyalty-offers', body);
}

/**
 * POST /loyalty-check. Go only reveals a wallet after the guest proves the
 * email with a code; until then the answer carries `needs_verification` and no
 * rewards, for new and returning guests alike.
 */
export async function postLoyaltyCheck(body: { email: string; hotel_id: string }, currency?: string): Promise<any> {
    if ((await publicBookingMode()) !== 'go') return apiClient.post<any>('/public/loyalty-check', body);
    try {
        const res = await goPost<any>('/loyalty-check', { hotel_id: body.hotel_id, email: body.email });
        const coupon = res?.reward_coupon;
        return {
            ...res,
            points_balance: res?.points_enabled ? res.points_balance || 0 : 0,
            coupon_code: coupon?.code || null,
            discount_text: coupon
                ? coupon.discount_type === 'free_night' ? '1 free night' : coupon.discount_type === 'percentage' ? `${coupon.discount_value}% off` : `${formatMoney(coupon.discount_value, currency, 0)} off`
                : null,
        };
    } catch (err) {
        if (err instanceof ApiClientError && err.status === 403) {
            return { is_repeat_guest: false, message: '', points_balance: 0, needs_verification: true };
        }
        throw err;
    }
}

const toDateOnly = (value: unknown): string => {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    const d = new Date(value as string | Date);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** Raised when Go's authoritative total differs from the total the guest saw. */
export class PriceChangedError extends Error {
    quotedTotal: number;
    constructor(quotedTotal: number) {
        super('Price changed');
        this.name = 'PriceChangedError';
        this.quotedTotal = quotedTotal;
    }
}

interface CreateBookingOptions {
    hotelSlug: string;
    idempotencyKey: string;
    /** Total shown in the checkout summary. */
    displayedTotal: number;
    /** A quoted total the guest has already been shown and accepted. */
    acceptedTotal?: number | null;
}

/**
 * Creates the reservation. `payload` is the checkout's existing booking body;
 * each room may carry `adults`/`children` for its real occupancy.
 */
export async function createPublicBooking<T = any>(payload: any, opts: CreateBookingOptions): Promise<T> {
    if ((await publicBookingMode()) !== 'go') {
        let bookingToken = '';
        try {
            const tk = await apiClient.get<{ token: string }>('/public/booking-token');
            bookingToken = tk?.token || '';
        } catch { /* token is defence in depth, not required client-side */ }
        return apiClient.post<T>('/public/bookings', payload, {
            headers: {
                'Idempotency-Key': opts.idempotencyKey,
                ...(bookingToken ? { 'X-Booking-Token': bookingToken } : {}),
            },
        });
    }

    const request = toGoRequest(payload, opts.hotelSlug);
    const quote = await goPost<StayQuote>('/quotes', request);
    const quoted = Number(quote.total_amount) || 0;
    const accepted = opts.acceptedTotal != null && Math.abs(opts.acceptedTotal - quoted) < 0.01;
    if (!accepted && Math.abs(quoted - opts.displayedTotal) >= 1) {
        throw new PriceChangedError(quoted);
    }
    return goPost<T>('/bookings', { ...request, expected_total: quoted }, { 'Idempotency-Key': opts.idempotencyKey });
}

/** The server's price for a stay, before booking it. */
export interface StayQuote {
    total_amount: number;
    discount_amount: number;
    /** Code behind the discount; `STAY_OFFER_<id>` for a stay offer. */
    promo_code: string;
    points_used: number;
    points_discount: number;
}

/** Prices a stay without booking it. Null when Go is not serving this site. */
export async function quotePublicBooking(payload: any, hotelSlug: string): Promise<StayQuote | null> {
    if ((await publicBookingMode()) !== 'go') return null;
    return goPost<StayQuote>('/quotes', toGoRequest(payload, hotelSlug));
}

function toGoRequest(payload: any, hotelSlug: string) {
    return {
        hotel_slug: hotelSlug,
        check_in: toDateOnly(payload.check_in),
        check_out: toDateOnly(payload.check_out),
        guest: payload.guest,
        rooms: (payload.rooms || []).map((r: any) => ({
            room_type_id: r.room_type_id,
            room_type_name: r.room_type_name || '',
            rate_plan_id: r.rate_plan_id || '',
            rate_plan_name: r.rate_plan_name || '',
            guests: Math.max(1, Number(r.adults ?? r.guests) || 1),
            children: Math.max(0, Number(r.children) || 0),
            price_per_night: Number(r.price_per_night) || 0,
            total_price: Number(r.total_price) || 0,
        })),
        addons: (payload.addons || []).map((a: any) => ({ id: a.id, name: a.name || '', price: Number(a.price) || 0 })),
        promo_code: payload.promo_code || '',
        payment_method: payload.payment_method,
        special_requests: payload.special_requests || '',
        source: payload.source || '',
        redeem_points: Number(payload.redeem_points) || 0,
        claimed_offer_ids: payload.claimed_offer_ids || [],
    };
}

/** Creates (or returns the existing) Razorpay order for a pending booking. */
export async function createRazorpayOrder(bookingId: string, amount: number): Promise<any> {
    if ((await publicBookingMode()) === 'go') return goPost<any>('/razorpay/create-order', { receipt: bookingId });
    return apiClient.post('/public/razorpay/create-order', { amount, receipt: bookingId }, {
        headers: { 'Idempotency-Key': `order_${bookingId}` },
    });
}

export async function verifyRazorpayPayment(body: {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
    booking_id: string;
}): Promise<any> {
    if ((await publicBookingMode()) === 'go') return goPost<any>('/razorpay/verify', body);
    return apiClient.post('/public/razorpay/verify', body);
}

/** Raised when Go needs the guest to prove the booking email before cancelling. */
export class EmailVerificationRequired extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'EmailVerificationRequired';
    }
}

export async function cancelBooking<T = any>(confirm: boolean, body: { booking_number: string; email: string }): Promise<T> {
    const path = confirm ? '/bookings/cancel-confirm' : '/bookings/cancel-request';
    if ((await publicBookingMode()) !== 'go') return apiClient.post<T>(`/public${path}`, body);
    try {
        return await goPost<T>(path, body);
    } catch (err) {
        if (err instanceof ApiClientError && err.status === 403 && /verify/i.test(err.message)) {
            throw new EmailVerificationRequired(err.message);
        }
        throw err;
    }
}

export const requestGuestCode = (hotelId: string, email: string) =>
    goPost<{ message: string }>('/guest/request-code', { hotel_id: hotelId, email });

export const verifyGuestCode = (hotelId: string, email: string, code: string) =>
    goPost<{ verified: boolean }>('/guest/verify-code', { hotel_id: hotelId, email, code });
