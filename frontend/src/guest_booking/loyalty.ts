import { useEffect, useState } from 'react';
import { apiClient } from '@/core/api/client';

export const isEmail = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

/** The hotel's (or its chain's) loyalty program. Hidden until confirmed active. */
export function useLoyaltyProgram(hotelSlug: string | undefined) {
    const [program, setProgram] = useState<{ enabled: boolean; name: string }>({ enabled: false, name: '' });
    useEffect(() => {
        if (!hotelSlug) return;
        let cancelled = false;
        apiClient.get<{ loyalty_enabled?: boolean; loyalty_program_name?: string } | null>(`/public/hotels/slug/${hotelSlug}/widget-config`)
            .then(cfg => {
                if (!cancelled) setProgram({ enabled: !!cfg?.loyalty_enabled, name: cfg?.loyalty_program_name || 'Loyalty Program' });
            })
            .catch(() => {});
        return () => { cancelled = true; };
    }, [hotelSlug]);
    return program;
}
