import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { toast } from 'sonner';
import { apiClient } from '@/core/api/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useAccess } from '@/superadmin/access';
import { day, errorText, Field, ListState, PageHead, Pick, Table, Tag, type Tone } from './ui';

interface Lead {
    id: number; hotel_name: string; contact_name: string; phone: string; email: string; city: string;
    rooms: number | null; stage: string; follow_up: string | null; notes: string; owner_name: string;
}
const STAGES: Record<string, { label: string; tone: Tone }> = {
    new: { label: 'New', tone: 'info' }, contacted: { label: 'Contacted', tone: 'plain' }, demo: { label: 'Demo', tone: 'warn' },
    won: { label: 'Won', tone: 'good' }, lost: { label: 'Lost', tone: 'bad' },
};
const TEXT_FIELDS = [
    ['hotel_name', 'Hotel name', 'text'], ['contact_name', 'Contact person', 'text'], ['phone', 'Phone', 'tel'],
    ['email', 'Email', 'email'], ['city', 'City', 'text'], ['rooms', 'Rooms', 'number'], ['follow_up', 'Next follow-up', 'date'],
] as const;

function LeadDialog({ lead, onClose }: { lead: Lead | null; onClose: () => void }) {
    const qc = useQueryClient();
    const [form, setForm] = useState({
        hotel_name: lead?.hotel_name ?? '', contact_name: lead?.contact_name ?? '', phone: lead?.phone ?? '', email: lead?.email ?? '', city: lead?.city ?? '',
        rooms: lead?.rooms?.toString() ?? '', stage: lead?.stage ?? 'new', follow_up: lead?.follow_up ?? '', notes: lead?.notes ?? '',
    });
    const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm(f => ({ ...f, [k]: e.target.value }));
    const save = useMutation({
        mutationFn: () => {
            const body = { ...form, rooms: form.rooms === '' ? null : Number(form.rooms) };
            return lead ? apiClient.put(`/superadmin/leads/${lead.id}`, body) : apiClient.post('/superadmin/leads', body);
        },
        onSuccess: () => { toast.success('Lead saved'); qc.invalidateQueries({ queryKey: ['superadmin-leads'] }); onClose(); },
        onError: err => toast.error(errorText(err)),
    });
    return (
        <Dialog open onOpenChange={o => !o && onClose()}>
            <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto rounded-2xl">
                <DialogHeader>
                    <DialogTitle>{lead ? lead.hotel_name : 'New lead'}</DialogTitle>
                    <DialogDescription>A hotel that may join Staybooker.</DialogDescription>
                </DialogHeader>
                <div className="grid grid-cols-2 gap-3">
                    {TEXT_FIELDS.map(([k, label, type]) => (
                        <Field key={k} label={label}><Input type={type} min={type === 'number' ? 0 : undefined} maxLength={200} value={form[k]} onChange={set(k)} /></Field>
                    ))}
                    <Field label="Stage"><Pick className="h-10 w-full" value={form.stage} onChange={set('stage')}>{Object.entries(STAGES).map(([k, s]) => <option key={k} value={k}>{s.label}</option>)}</Pick></Field>
                </div>
                <Field label="Notes"><Textarea rows={4} maxLength={5000} value={form.notes} onChange={set('notes')} /></Field>
                <DialogFooter>
                    <Button variant="outline" onClick={onClose}>Cancel</Button>
                    <Button disabled={save.isPending || !form.hotel_name.trim()} onClick={() => save.mutate()}>{save.isPending ? 'Saving…' : 'Save lead'}</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

export function LeadsPage() {
    const { can } = useAccess();
    const navigate = useNavigate();
    const [params, setParams] = useSearchParams();
    const stage = params.get('stage') ?? '';
    const [editing, setEditing] = useState<Lead | 'new' | null>(null);
    const { data = [], isLoading, error } = useQuery<Lead[]>({ queryKey: ['superadmin-leads'], queryFn: () => apiClient.get('/superadmin/leads') });
    const shown = data.filter(l => stage ? l.stage === stage : l.stage !== 'won' && l.stage !== 'lost');
    const now = new Date();
    const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const canEdit = can('superadmin.leads.write');
    return (
        <div className="space-y-5">
            <PageHead title="Sales Leads" note="Hotels we are talking to, next follow-up first">
                <Pick aria-label="Stage" value={stage} onChange={e => setParams(e.target.value ? { stage: e.target.value } : {}, { replace: true })}>
                    <option value="">In progress</option>
                    {Object.entries(STAGES).map(([k, s]) => <option key={k} value={k}>{s.label}</option>)}
                </Pick>
                {canEdit && <Button className="h-9 gap-1.5 rounded-xl" onClick={() => setEditing('new')}><Plus className="h-4 w-4" /> New lead</Button>}
            </PageHead>
            {shown.length === 0 ? <ListState loading={isLoading} error={error} empty="No leads here yet." /> : (
                <Table head={['Hotel', 'Contact', 'Rooms', 'Stage', 'Follow-up', 'Added by', '']}>
                    {shown.map(l => (
                        <tr key={l.id} className="hover:bg-muted/20">
                            <td className="font-semibold">{l.hotel_name}<p className="text-xs font-normal text-muted-foreground">{l.city}</p></td>
                            <td>{l.contact_name || '—'}<p className="text-xs text-muted-foreground">{[l.phone, l.email].filter(Boolean).join(' · ')}</p></td>
                            <td>{l.rooms ?? '—'}</td>
                            <td><Tag tone={STAGES[l.stage]?.tone}>{STAGES[l.stage]?.label ?? l.stage}</Tag></td>
                            <td className={l.follow_up && l.follow_up <= today && l.stage !== 'won' && l.stage !== 'lost' ? 'font-semibold text-red-600' : ''}>{day(l.follow_up)}</td>
                            <td className="text-muted-foreground">{l.owner_name}</td>
                            <td className="whitespace-nowrap text-right">
                                {l.stage === 'won' && can('superadmin.hotels.create') && <Button variant="ghost" size="sm" onClick={() => navigate('/single')}>Add hotel</Button>}
                                {canEdit && <Button variant="outline" size="sm" onClick={() => setEditing(l)}>Edit</Button>}
                            </td>
                        </tr>
                    ))}
                </Table>
            )}
            {editing && <LeadDialog lead={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
        </div>
    );
}
