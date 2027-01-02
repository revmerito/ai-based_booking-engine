import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { apiClient } from '@/core/api/client';
import { LOCKABLE_MODULES } from '@/core/lib/moduleLocks';
import { cn } from '@/core/lib/utils';
import { useAccess } from '@/superadmin/access';

interface Subscription {
    plan_name: string;
    status: string;
    payment_status: string;
    end_date: string;
    amount: number;
    whatsapp_credits: number;
    sms_credits: number;
    ai_hotelier_daily_limit: number;
    ai_guest_chat_daily_limit: number;
    ai_whatsapp_daily_limit: number;
}

const PLAN_OPTIONS = ['Basic', 'Pro', 'Enterprise', 'Custom'];
const LIMIT_FIELDS: { key: keyof Subscription; label: string }[] = [
    { key: 'whatsapp_credits', label: 'WhatsApp credits' },
    { key: 'sms_credits', label: 'SMS credits' },
    { key: 'ai_hotelier_daily_limit', label: 'AI assistant tokens / day (one question ≈ 7,000)' },
    { key: 'ai_guest_chat_daily_limit', label: 'Guest chat tokens / day' },
    { key: 'ai_whatsapp_daily_limit', label: 'WhatsApp bot tokens / day' },
];

const emptyForm = (): Subscription => ({
    plan_name: 'Basic', status: 'active', payment_status: 'paid',
    end_date: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), amount: 0,
    whatsapp_credits: 500, sms_credits: 1000, ai_hotelier_daily_limit: 200000,
    ai_guest_chat_daily_limit: 50000, ai_whatsapp_daily_limit: 50000,
});

/** Plan & Billing: the hotel's subscription, renewals and history. */
export const HotelPlanPanel = ({ hotelId }: { hotelId: string }) => {
    const qc = useQueryClient();
    const canEdit = useAccess().can('superadmin.subscriptions.write');
    const { data, isLoading } = useQuery<{ current: Subscription | null; history: (Subscription & { id: string; created_at: string })[] }>({
        queryKey: ['superadmin-subscription', hotelId],
        queryFn: () => apiClient.get(`/superadmin/hotels/${hotelId}/subscription`),
    });
    const [form, setForm] = useState<Subscription>(emptyForm());

    useEffect(() => {
        if (data?.current) setForm({ ...data.current, end_date: String(data.current.end_date).slice(0, 10) });
    }, [data?.current]);

    const save = useMutation({
        mutationFn: (renew: boolean) => apiClient.put(`/superadmin/hotels/${hotelId}/subscription`, { ...form, renew }),
        onSuccess: (_, renew) => {
            toast.success(renew ? 'New plan started' : 'Plan saved');
            qc.invalidateQueries({ queryKey: ['superadmin-subscription', hotelId] });
            qc.invalidateQueries({ queryKey: ['superadmin-hotels'] });
        },
        onError: (err: any) => toast.error(err?.message || 'Failed to save plan'),
    });

    const set = (k: keyof Subscription, v: any) => setForm(prev => ({ ...prev, [k]: v }));

    if (isLoading) return <p className="text-xs text-muted-foreground p-5">Loading plan…</p>;

    return (
        <div className="border border-border rounded-2xl p-5 bg-background space-y-5">
            <div className="flex items-center justify-between">
                <div>
                    <h3 className="text-sm font-black text-foreground">Plan & Billing</h3>
                    <p className="text-[10px] text-muted-foreground">
                        {data?.current ? 'Edit the current plan, or start a new one when the hotel renews or upgrades.' : 'No plan yet — create one below.'}
                    </p>
                </div>
                {data?.current && (
                    <Badge className={cn('text-[9px] font-black uppercase px-2 py-1 rounded-lg border',
                        data.current.status === 'active' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-amber-50 text-amber-700 border-amber-200')}>
                        {data.current.plan_name} · {data.current.status}
                    </Badge>
                )}
            </div>

            <fieldset disabled={!canEdit} className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="space-y-1.5">
                    <Label className="text-xs">Plan</Label>
                    <Select value={PLAN_OPTIONS.includes(form.plan_name) ? form.plan_name : 'Custom'} onValueChange={v => set('plan_name', v)}>
                        <SelectTrigger className="h-9 rounded-xl"><SelectValue /></SelectTrigger>
                        <SelectContent>{PLAN_OPTIONS.map(p => <SelectItem key={p} value={p}>{p}</SelectItem>)}</SelectContent>
                    </Select>
                </div>
                <div className="space-y-1.5">
                    <Label className="text-xs">Status</Label>
                    <Select value={form.status} onValueChange={v => set('status', v)}>
                        <SelectTrigger className="h-9 rounded-xl"><SelectValue /></SelectTrigger>
                        <SelectContent>{['active', 'trial', 'expired', 'cancelled'].map(s => <SelectItem key={s} value={s}>{s}</SelectItem>)}</SelectContent>
                    </Select>
                </div>
                <div className="space-y-1.5">
                    <Label className="text-xs">Payment</Label>
                    <Select value={form.payment_status} onValueChange={v => set('payment_status', v)}>
                        <SelectTrigger className="h-9 rounded-xl"><SelectValue /></SelectTrigger>
                        <SelectContent>{['paid', 'pending', 'failed'].map(s => <SelectItem key={s} value={s}>{s}</SelectItem>)}</SelectContent>
                    </Select>
                </div>
                <div className="space-y-1.5">
                    <Label className="text-xs">Valid until</Label>
                    <Input type="date" className="h-9 rounded-xl" value={form.end_date} onChange={e => set('end_date', e.target.value)} />
                </div>
                <div className="space-y-1.5">
                    <Label className="text-xs">Amount (₹)</Label>
                    <Input type="number" min={0} className="h-9 rounded-xl" value={form.amount} onChange={e => set('amount', Number(e.target.value))} />
                </div>
                {LIMIT_FIELDS.map(f => (
                    <div key={f.key} className="space-y-1.5">
                        <Label className="text-xs">{f.label}</Label>
                        <Input type="number" min={0} className="h-9 rounded-xl" value={form[f.key] as number} onChange={e => set(f.key, Number(e.target.value))} />
                    </div>
                ))}
            </fieldset>

            {canEdit && <div className="flex gap-2 justify-end">
                {data?.current && (
                    <Button variant="outline" className="rounded-xl h-9 text-xs font-bold" disabled={save.isPending} onClick={() => save.mutate(true)}>
                        Start new plan (renew)
                    </Button>
                )}
                <Button className="rounded-xl h-9 text-xs font-bold bg-indigo-600 hover:bg-indigo-700 text-white" disabled={save.isPending} onClick={() => save.mutate(false)}>
                    {data?.current ? 'Save plan' : 'Create plan'}
                </Button>
            </div>}

            {!!data?.history?.length && (
                <div className="space-y-1.5 pt-2 border-t border-border">
                    <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">History</p>
                    {data.history.map(h => (
                        <div key={h.id} className="flex justify-between text-xs py-1">
                            <span className="font-semibold">{h.plan_name} · {h.status} · {h.payment_status}</span>
                            <span className="text-muted-foreground tabular-nums">until {String(h.end_date).slice(0, 10)} · ₹{h.amount}</span>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
};

/** Per-hotel dashboard module locks (hotel.settings.locked_modules). */
export const HotelModuleLocks = ({ hotel }: { hotel: any }) => {
    const canEdit = useAccess().can('superadmin.hotels.features');
    const qc = useQueryClient();
    const locked: string[] = Array.isArray(hotel.settings?.locked_modules) ? hotel.settings.locked_modules : [];
    const toggle = useMutation({
        mutationFn: (next: string[]) => apiClient.patch(`/superadmin/hotels/${hotel.id}`, { settings: { locked_modules: next } }),
        onSuccess: () => { toast.success('Module access updated'); qc.invalidateQueries({ queryKey: ['superadmin-hotels'] }); },
        onError: (err: any) => toast.error(err?.message || 'Failed to update module access'),
    });
    return (
        <div className="border border-border rounded-2xl p-5 bg-background space-y-4">
            <div>
                <h3 className="text-sm font-black text-foreground">Dashboard Modules</h3>
                <p className="text-[10px] text-muted-foreground">Turn a module off to hide it from this hotel's dashboard and block its API.</p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-1">
                {LOCKABLE_MODULES.map(m => {
                    const on = !locked.includes(m.path);
                    return (
                        <div key={m.path} className="flex items-center justify-between p-3 rounded-xl hover:bg-muted/20">
                            <div>
                                <p className="text-sm font-bold text-foreground">{m.label}</p>
                                <p className="text-[10px] font-mono text-muted-foreground">{m.path}</p>
                            </div>
                            <Switch
                                checked={on}
                                disabled={!canEdit || toggle.isPending}
                                onCheckedChange={val => toggle.mutate(val ? locked.filter(p => p !== m.path) : [...locked, m.path])}
                            />
                        </div>
                    );
                })}
            </div>
        </div>
    );
};

/** Single property vs chain membership for one hotel. */
export const HotelPropertyType = ({ hotel }: { hotel: any }) => {
    const canEdit = useAccess().can('superadmin.hotels.write');
    const qc = useQueryClient();
    const { data: chains = [] } = useQuery<{ id: string; name: string }[]>({
        queryKey: ['superadmin-chains'],
        queryFn: () => apiClient.get('/superadmin/chains'),
    });
    const save = useMutation({
        mutationFn: (chainId: string | null) => apiClient.put(`/superadmin/hotels/${hotel.id}/chain`, { chain_id: chainId }),
        onSuccess: (res: any) => {
            toast.success(res?.message || 'Property type updated');
            qc.invalidateQueries({ queryKey: ['superadmin-hotels'] });
            qc.invalidateQueries({ queryKey: ['superadmin-chains'] });
        },
        onError: (err: any) => toast.error(err?.message || 'Failed to update property type'),
    });
    return (
        <div className="border border-border rounded-2xl p-5 bg-background flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div>
                <h3 className="text-sm font-black text-foreground">Property Type</h3>
                <p className="text-[10px] text-muted-foreground">
                    {hotel.chain_id
                        ? `Part of chain "${hotel.chain_name}". Chain admins manage it from the Brand Console.`
                        : 'Single property — no Brand Console, no property switcher, own widget only.'}
                </p>
            </div>
            <select
                className="h-9 rounded-xl border border-input bg-background px-3 text-sm min-w-[240px]"
                value={hotel.chain_id || ''}
                disabled={!canEdit || save.isPending}
                onChange={e => save.mutate(e.target.value || null)}
            >
                <option value="">Single property</option>
                {chains.map(c => <option key={c.id} value={c.id}>Chain: {c.name}</option>)}
            </select>
        </div>
    );
};
