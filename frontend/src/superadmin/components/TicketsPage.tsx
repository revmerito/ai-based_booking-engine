import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { apiClient } from '@/core/api/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { TEAMS, teamLabel, useAccess } from '@/superadmin/access';
import { dayTime, errorText, Field, ListState, PageHead, Pick, Table, Tag, type Tone } from './ui';

interface Ticket {
    id: number; subject: string; team: string; priority: string; status: string;
    hotel_id: string | null; hotel_name: string | null; hotel_slug: string | null;
    created_by_name: string; assignee_id: string | null; assignee_name: string | null; created_at: string; updated_at: string;
    messages?: { id: number; author_name: string; is_event: boolean; body: string; created_at: string }[];
}
interface HotelOption { id: string; name: string }

const TICKET_TEAMS = TEAMS.filter(t => t.id !== 'viewer' && t.id !== 'owner');
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const STATUSES: Record<string, { label: string; tone: Tone }> = {
    open: { label: 'Open', tone: 'warn' }, in_progress: { label: 'In progress', tone: 'info' },
    waiting: { label: 'Waiting', tone: 'plain' }, resolved: { label: 'Resolved', tone: 'good' },
};
const priorityTone = (p: string): Tone => p === 'urgent' ? 'bad' : p === 'high' ? 'warn' : 'plain';

function NewTicket({ hotels, hotelId, onClose }: { hotels: HotelOption[]; hotelId?: string; onClose: () => void }) {
    const qc = useQueryClient();
    const navigate = useNavigate();
    const [form, setForm] = useState({ subject: '', description: '', team: 'support', priority: 'normal', hotel_id: hotelId ?? '' });
    const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm(f => ({ ...f, [k]: e.target.value }));
    const create = useMutation({
        mutationFn: () => apiClient.post<{ id: number }>('/superadmin/tickets', form),
        onSuccess: res => {
            qc.invalidateQueries({ queryKey: ['superadmin-tickets'] });
            qc.invalidateQueries({ queryKey: ['superadmin-my-access'] });
            navigate(`/tickets/${res.id}`);
        },
        onError: err => toast.error(errorText(err)),
    });
    return (
        <Dialog open onOpenChange={o => !o && onClose()}>
            <DialogContent className="max-w-lg rounded-2xl">
                <DialogHeader>
                    <DialogTitle>New ticket</DialogTitle>
                    <DialogDescription>It goes straight to the team you choose. Don't paste passwords or keys here.</DialogDescription>
                </DialogHeader>
                <div className="space-y-3">
                    <Field label="Problem in one line"><Input value={form.subject} maxLength={200} onChange={set('subject')} /></Field>
                    <Field label="Details"><Textarea rows={5} maxLength={5000} value={form.description} onChange={set('description')} placeholder="What happened, on which page, and what should happen" /></Field>
                    <div className="grid grid-cols-2 gap-3">
                        <Field label="Team"><Pick className="w-full" value={form.team} onChange={set('team')}>{TICKET_TEAMS.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}</Pick></Field>
                        <Field label="Priority"><Pick className="w-full capitalize" value={form.priority} onChange={set('priority')}>{PRIORITIES.map(p => <option key={p}>{p}</option>)}</Pick></Field>
                    </div>
                    <Field label="Hotel">
                        <Pick className="w-full" value={form.hotel_id} onChange={set('hotel_id')}>
                            <option value="">Not about one hotel</option>
                            {hotels.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
                        </Pick>
                    </Field>
                </div>
                <DialogFooter>
                    <Button variant="outline" onClick={onClose}>Cancel</Button>
                    <Button disabled={create.isPending || !form.subject.trim() || !form.description.trim()} onClick={() => create.mutate()}>
                        {create.isPending ? 'Creating…' : 'Create ticket'}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

/** All tickets, or one hotel's when hotelId is given. Filters stay in the address. */
export function TicketList({ hotels, hotelId }: { hotels: HotelOption[]; hotelId?: string }) {
    const { access, can } = useAccess();
    const [params, setParams] = useSearchParams();
    const [adding, setAdding] = useState(false);
    const team = params.get('team') ?? '';
    const resolved = params.get('resolved') === 'true';
    const filter = (key: string, value: string) => setParams(p => { if (value) p.set(key, value); else p.delete(key); return p; }, { replace: true });
    const { data = [], isLoading, error } = useQuery<Ticket[]>({
        queryKey: ['superadmin-tickets', team, resolved, hotelId ?? ''],
        queryFn: () => apiClient.get('/superadmin/tickets', { team, resolved: String(resolved), hotel_id: hotelId ?? '' }),
    });
    const myTeam = TICKET_TEAMS.some(t => t.id === access?.tier) ? access?.tier : undefined;
    return (
        <div className="space-y-5">
            <PageHead title="Tickets" note="Hotel problems and requests, passed between teams">
                <Pick aria-label="Team" value={team} onChange={e => filter('team', e.target.value)}>
                    <option value="">All teams</option>
                    {TICKET_TEAMS.map(t => <option key={t.id} value={t.id}>{t.label}{t.id === myTeam ? ' (my team)' : ''}</option>)}
                </Pick>
                <Pick aria-label="Status" value={String(resolved)} onChange={e => filter('resolved', e.target.value === 'true' ? 'true' : '')}>
                    <option value="false">Open</option>
                    <option value="true">Resolved</option>
                </Pick>
                {can('superadmin.tickets.write') && <Button className="h-9 gap-1.5 rounded-xl" onClick={() => setAdding(true)}><Plus className="h-4 w-4" /> New ticket</Button>}
            </PageHead>
            {data.length === 0 ? <ListState loading={isLoading} error={error} empty={resolved ? 'No resolved tickets.' : 'No open tickets.'} /> : (
                <Table head={['Ticket', 'Hotel', 'Team', 'Priority', 'Status', 'Updated']}>
                    {data.map(t => (
                        <tr key={t.id} className="hover:bg-muted/20">
                            <td><Link to={`/tickets/${t.id}`} className="font-semibold text-foreground hover:text-indigo-600">#{t.id} {t.subject}</Link><p className="text-xs text-muted-foreground">by {t.created_by_name}</p></td>
                            <td>{t.hotel_name ?? '—'}</td>
                            <td>{teamLabel(t.team)}<p className="text-xs text-muted-foreground">{t.assignee_name ?? 'Nobody yet'}</p></td>
                            <td className="capitalize"><Tag tone={priorityTone(t.priority)}>{t.priority}</Tag></td>
                            <td><Tag tone={STATUSES[t.status]?.tone}>{STATUSES[t.status]?.label ?? t.status}</Tag></td>
                            <td className="whitespace-nowrap text-xs text-muted-foreground">{dayTime(t.updated_at)}</td>
                        </tr>
                    ))}
                </Table>
            )}
            {adding && <NewTicket hotels={hotels} hotelId={hotelId} onClose={() => setAdding(false)} />}
        </div>
    );
}

export function TicketView({ id }: { id: string }) {
    const qc = useQueryClient();
    const { can } = useAccess();
    const [reply, setReply] = useState('');
    const key = ['superadmin-ticket', id];
    const { data: t, isLoading, error } = useQuery<Ticket>({ queryKey: key, queryFn: () => apiClient.get(`/superadmin/tickets/${encodeURIComponent(id)}`) });
    const saved = (next: Ticket) => {
        qc.setQueryData(key, next);
        qc.invalidateQueries({ queryKey: ['superadmin-tickets'] });
        qc.invalidateQueries({ queryKey: ['superadmin-my-access'] });
    };
    const update = useMutation({
        mutationFn: (change: object) => apiClient.patch<Ticket>(`/superadmin/tickets/${id}`, change),
        onSuccess: saved, onError: err => toast.error(errorText(err)),
    });
    const comment = useMutation({
        mutationFn: () => apiClient.post<Ticket>(`/superadmin/tickets/${id}/comments`, { body: reply }),
        onSuccess: next => { saved(next); setReply(''); }, onError: err => toast.error(errorText(err)),
    });
    const back = <Link to="/tickets" className="inline-flex items-center gap-1.5 text-sm font-semibold text-muted-foreground hover:text-foreground"><ArrowLeft className="h-4 w-4" /> All tickets</Link>;
    if (!t) return <div>{back}<ListState loading={isLoading} error={error} empty="Ticket not found." /></div>;
    const locked = !can('superadmin.tickets.write') || update.isPending;
    return (
        <div className="space-y-5">
            {back}
            <div>
                <h1 className="text-2xl font-black text-foreground">#{t.id} {t.subject}</h1>
                <p className="text-sm text-muted-foreground">
                    By {t.created_by_name}, {dayTime(t.created_at)}
                    {t.hotel_slug && <> · <Link className="font-semibold text-indigo-600 hover:underline" to={`/hotels/${t.hotel_slug}`}>{t.hotel_name}</Link></>}
                </p>
            </div>
            <div className="grid gap-5 lg:grid-cols-[1fr_260px]">
                <div className="space-y-3">
                    {t.messages?.map(m => m.is_event
                        ? <p key={m.id} className="text-center text-xs text-muted-foreground">{m.author_name} · {m.body} · {dayTime(m.created_at)}</p>
                        : (
                            <div key={m.id} className="rounded-2xl border border-border p-4">
                                <p className="text-xs text-muted-foreground"><span className="font-semibold text-foreground">{m.author_name}</span> · {dayTime(m.created_at)}</p>
                                <p className="mt-1 whitespace-pre-wrap break-words text-sm">{m.body}</p>
                            </div>
                        ))}
                    {can('superadmin.tickets.write') && (
                        <div className="space-y-2">
                            <Textarea aria-label="Reply" rows={3} maxLength={5000} value={reply} onChange={e => setReply(e.target.value)} placeholder="Write a reply for the team" />
                            <Button disabled={!reply.trim() || comment.isPending} onClick={() => comment.mutate()}>{comment.isPending ? 'Sending…' : 'Add reply'}</Button>
                        </div>
                    )}
                </div>
                <div className="h-fit space-y-3 rounded-2xl border border-border p-4">
                    <Field label="Team (choose another to hand over)">
                        <Pick className="w-full" disabled={locked} value={t.team} onChange={e => update.mutate({ team: e.target.value })}>{TICKET_TEAMS.map(x => <option key={x.id} value={x.id}>{x.label}</option>)}</Pick>
                    </Field>
                    <Field label="Status">
                        <Pick className="w-full" disabled={locked} value={t.status} onChange={e => update.mutate({ status: e.target.value })}>{Object.entries(STATUSES).map(([k, s]) => <option key={k} value={k}>{s.label}</option>)}</Pick>
                    </Field>
                    <Field label="Priority">
                        <Pick className="w-full capitalize" disabled={locked} value={t.priority} onChange={e => update.mutate({ priority: e.target.value })}>{PRIORITIES.map(p => <option key={p}>{p}</option>)}</Pick>
                    </Field>
                    <p className="text-xs text-muted-foreground">Working on it: <span className="font-semibold text-foreground">{t.assignee_name ?? 'nobody yet'}</span></p>
                    {can('superadmin.tickets.write') && <Button variant="outline" className="w-full" disabled={locked} onClick={() => update.mutate({ take: true })}>Take this ticket</Button>}
                </div>
            </div>
        </div>
    );
}
