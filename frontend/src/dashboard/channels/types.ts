export type ChannelState = 'off' | 'setting_up' | 'live' | 'paused' | 'error';

export interface ChannelStatus {
    available: boolean;
    state: ChannelState;
    syncing: boolean;
    last_synced_at: string | null;
    last_error: string | null;
    sales_paused: boolean;
    add_tax: boolean;
    tax_is_exclusive: boolean;
    rooms: number;
    rate_plans: number;
    ota_bookings: number;
    needs_attention: number;
}

export interface PropertyStatus {
    hotel_id: string;
    name: string;
    is_current: boolean;
    state: ChannelState;
    last_synced_at: string | null;
    needs_attention: number;
}

export interface Channels {
    connected: { id: string; name: string; channel: string; is_active: boolean }[];
    popular: { code: string; name: string }[];
}

export interface Mapping {
    id: string;
    room_name: string;
    rate_plan_name: string;
    is_open: boolean;
}

export interface OtaBooking {
    id: string;
    booking_number: string;
    ota_name: string;
    ota_reference: string;
    guest_name: string;
    room_names: string[];
    check_in: string;
    check_out: string;
    total_amount: number;
    status: string;
    attention: string | null;
}

export interface ChannelLog {
    id: number;
    type: string;
    message: string;
    references: { label: string; id: string }[];
    timestamp: string;
}

export const errorMessage = (error: unknown) =>
    error instanceof Error ? error.message : 'Something went wrong. Please try again.';

// The API sends naive UTC timestamps.
export const parseUtc = (value: string) =>
    new Date(/Z|[+-]\d\d:\d\d$/.test(value) ? value : `${value}Z`);
