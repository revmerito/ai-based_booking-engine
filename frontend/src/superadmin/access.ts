import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/core/api/client';

interface Access {
    tier: string;
    is_owner: boolean;
    is_master?: boolean;
    permissions: string[];
    allowed_tabs: string[];
    open_tickets?: number;
}

/** Staybooker teams; what each one may do is decided in superadmin-go tiers.go. */
export const TEAMS: { id: string; label: string; desc: string }[] = [
    { id: 'support', label: 'Customer Care', desc: 'Features on/off, AI and WhatsApp keys, hotel logins, tickets' },
    { id: 'tech', label: 'Tech', desc: 'Features, AI and WhatsApp settings, tech tickets, activity log' },
    { id: 'finance', label: 'Finance', desc: 'Plans and billing, Razorpay keys, collections, KYC approval' },
    { id: 'sales', label: 'Sales', desc: 'Leads and follow-ups, view hotels and plans' },
    { id: 'onboarding', label: 'Onboarding', desc: 'Add hotels and chains, KYC details, setup, hotel logins' },
    { id: 'ops', label: 'Software Admin', desc: 'Sees everything and edits hotels; cannot delete hotels, manage the team or change Razorpay keys' },
    { id: 'viewer', label: 'Viewer', desc: 'Can look, cannot change anything' },
    { id: 'owner', label: 'Owner', desc: 'Everything, including team, Razorpay keys and deleting hotels' },
];
export const teamLabel = (id?: string | null) => TEAMS.find(t => t.id === id)?.label ?? 'Owner';

/** What the signed-in employee may do. The server checks every request again. */
export function useAccess(enabled = true) {
    const { data, isError } = useQuery<Access>({
        queryKey: ['superadmin-my-access'],
        queryFn: () => apiClient.get('/superadmin/me/access'),
        staleTime: 1000 * 60,
        refetchInterval: 1000 * 60 * 2, // keeps the open-ticket count fresh
        enabled,
    });
    const can = (permission: string) =>
        !!data?.permissions.some(p => p === '*' || p === permission || (p.endsWith('.*') && permission.startsWith(p.slice(0, -1))));
    return { access: data, can, isError, canOpen: (page: string) => !!data && (data.is_owner || data.allowed_tabs.includes(page)) };
}
