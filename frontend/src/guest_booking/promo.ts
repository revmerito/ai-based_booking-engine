import { apiClient } from '@/core/api/client';

export interface PromoStatus {
    code: string;
    valid: boolean;
    message: string;
}

/** Checks whether a code can be used at this hotel. The discount itself is worked out at checkout. */
export async function validatePromo(code: string, hotelId: string): Promise<PromoStatus> {
    const res = await apiClient.post<{ valid: boolean; message: string }>('/promos/validate', {
        code,
        hotel_id: hotelId,
        booking_amount: 1,
    });
    return { code, valid: res.valid, message: res.message };
}
