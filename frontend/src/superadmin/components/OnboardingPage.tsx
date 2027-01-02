import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Minus } from 'lucide-react';
import { toast } from 'sonner';
import { apiClient } from '@/core/api/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useAccess } from '@/superadmin/access';
import { day, errorText, Field, ListState, PageHead, Table, Tag, type Tone } from './ui';

type KycStatus = 'missing' | 'submitted' | 'approved' | 'rejected';
const KYC: Record<KycStatus, { label: string; tone: Tone }> = {
    missing: { label: 'Not started', tone: 'plain' }, submitted: { label: 'Waiting for approval', tone: 'warn' },
    approved: { label: 'Approved', tone: 'good' }, rejected: { label: 'Rejected', tone: 'bad' },
};
const STEPS = [['profile', 'Profile'], ['rooms', 'Rooms'], ['rates', 'Rate plans'], ['plan', 'Plan'], ['payments', 'Razorpay'], ['live', 'Booking on']] as const;
interface Progress extends Record<(typeof STEPS)[number][0], boolean> { id: string; name: string; slug: string; city: string | null; created_at: string; kyc: KycStatus }

export function OnboardingPage() {
    const { can } = useAccess();
    const { data = [], isLoading, error } = useQuery<Progress[]>({ queryKey: ['superadmin-onboarding'], queryFn: () => apiClient.get('/superadmin/onboarding') });
    return (
        <div className="space-y-5">
            <PageHead title="Setup & KYC" note="What is done and what is left before each hotel is ready">
                {can('superadmin.hotels.create') && <>
                    <Button asChild variant="outline" className="h-9 rounded-xl"><Link to="/single">Add single hotel</Link></Button>
                    <Button asChild variant="outline" className="h-9 rounded-xl"><Link to="/chains">Add chain</Link></Button>
                </>}
            </PageHead>
            {data.length === 0 ? <ListState loading={isLoading} error={error} empty="No hotels yet." /> : (
                <Table head={['Hotel', 'KYC', ...STEPS.map(s => s[1])]}>
                    {data.map(h => (
                        <tr key={h.id} className="hover:bg-muted/20">
                            <td><Link className="font-semibold hover:text-indigo-600" to={`/hotels/${h.slug}/${can('superadmin.kyc.read') ? 'kyc' : 'features'}`}>{h.name}</Link><p className="text-xs text-muted-foreground">{[h.city, `added ${day(h.created_at)}`].filter(Boolean).join(' · ')}</p></td>
                            <td><Tag tone={KYC[h.kyc].tone}>{KYC[h.kyc].label}</Tag></td>
                            {STEPS.map(([k, label]) => (
                                <td key={k}>{h[k]
                                    ? <Check aria-label={`${label}: done`} className="h-4 w-4 text-emerald-600" />
                                    : <Minus aria-label={`${label}: left`} className="h-4 w-4 text-muted-foreground/50" />}</td>
                            ))}
                        </tr>
                    ))}
                </Table>
            )}
        </div>
    );
}

interface Kyc {
    status: KycStatus; legal_name?: string; pan?: string; gstin?: string; owner_name?: string; owner_phone?: string;
    documents: Record<string, boolean>; note?: string; submitted_by?: string; reviewed_by?: string | null; reviewed_at?: string | null;
}
const KYC_FIELDS = [['legal_name', 'Legal / company name'], ['pan', 'PAN'], ['gstin', 'GSTIN (if registered)'], ['owner_name', 'Owner / director name'], ['owner_phone', 'Owner phone']] as const;
const DOCUMENTS = [['pan', 'PAN card'], ['gst', 'GST certificate'], ['bank', 'Cancelled cheque / bank proof'], ['owner_id', "Owner's ID proof"], ['licence', 'Hotel licence / registration']] as const;

export function KycPanel({ hotelId }: { hotelId: string }) {
    const qc = useQueryClient();
    const { can } = useAccess();
    const key = ['superadmin-kyc', hotelId];
    const { data, isLoading, error } = useQuery<Kyc>({ queryKey: key, queryFn: () => apiClient.get(`/superadmin/hotels/${hotelId}/kyc`) });
    const [form, setForm] = useState({ legal_name: '', pan: '', gstin: '', owner_name: '', owner_phone: '' });
    const [docs, setDocs] = useState<Record<string, boolean>>({});
    const [note, setNote] = useState('');
    useEffect(() => {
        if (!data) return;
        setForm({ legal_name: data.legal_name ?? '', pan: data.pan ?? '', gstin: data.gstin ?? '', owner_name: data.owner_name ?? '', owner_phone: data.owner_phone ?? '' });
        setDocs(data.documents ?? {});
    }, [data]);
    const done = (message: string) => (next: Kyc) => {
        qc.setQueryData(key, next);
        qc.invalidateQueries({ queryKey: ['superadmin-onboarding'] });
        setNote('');
        toast.success(message);
    };
    const onError = (err: unknown) => { toast.error(errorText(err)); };
    const save = useMutation({ mutationFn: () => apiClient.put<Kyc>(`/superadmin/hotels/${hotelId}/kyc`, { ...form, documents: docs }), onSuccess: done('Sent for approval'), onError });
    const review = useMutation({ mutationFn: (approve: boolean) => apiClient.post<Kyc>(`/superadmin/hotels/${hotelId}/kyc/review`, { approve, note }), onSuccess: done('KYC updated'), onError });
    if (!data) return <ListState loading={isLoading} error={error} empty="No KYC details." />;
    const readOnly = !can('superadmin.kyc.write');
    return (
        <div className="max-w-3xl space-y-5 rounded-2xl border border-border p-5">
            <div className="flex items-start justify-between gap-3">
                <div>
                    <h3 className="text-sm font-black">KYC</h3>
                    <p className="text-xs text-muted-foreground">
                        {data.submitted_by ? `Entered by ${data.submitted_by}.` : 'Enter the details and tick the documents you have checked.'}
                        {data.reviewed_by && ` Reviewed by ${data.reviewed_by}, ${day(data.reviewed_at)}.`}
                    </p>
                </div>
                <Tag tone={KYC[data.status].tone}>{KYC[data.status].label}</Tag>
            </div>
            {data.note && <p className="rounded-xl bg-amber-500/10 p-3 text-sm">{data.note}</p>}
            <div className="grid gap-3 sm:grid-cols-2">
                {KYC_FIELDS.map(([k, label]) => (
                    <Field key={k} label={label}><Input disabled={readOnly} maxLength={200} value={form[k]} onChange={e => setForm(f => ({ ...f, [k]: k === 'pan' || k === 'gstin' ? e.target.value.toUpperCase().trim() : e.target.value }))} /></Field>
                ))}
            </div>
            <fieldset className="space-y-2" disabled={readOnly}>
                <legend className="mb-2 text-xs font-semibold">Documents received and checked</legend>
                {DOCUMENTS.map(([k, label]) => (
                    <label key={k} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!docs[k]} onChange={e => setDocs(d => ({ ...d, [k]: e.target.checked }))} /> {label}</label>
                ))}
            </fieldset>
            {!readOnly && <Button disabled={save.isPending || !form.legal_name.trim() || !form.pan} onClick={() => save.mutate()}>{save.isPending ? 'Saving…' : 'Save and send for approval'}</Button>}
            {data.status === 'submitted' && can('superadmin.kyc.approve') && (
                <div className="space-y-2 border-t border-border pt-4">
                    <Field label="Reason (needed to reject)"><Input maxLength={1000} value={note} onChange={e => setNote(e.target.value)} /></Field>
                    <div className="flex gap-2">
                        <Button className="bg-emerald-600 text-white hover:bg-emerald-700" disabled={review.isPending} onClick={() => review.mutate(true)}>Approve</Button>
                        <Button variant="outline" disabled={review.isPending || !note.trim()} onClick={() => review.mutate(false)}>Reject</Button>
                    </div>
                </div>
            )}
        </div>
    );
}
