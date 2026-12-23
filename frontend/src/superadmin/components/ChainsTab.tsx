import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Building2, Network, Plus, Trash2, UserCheck, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { apiClient } from '@/core/api/client';

interface ChainHotel { id: string; name: string; slug: string; is_active: boolean }
interface ChainAdmin { id: string; name: string; email: string; role: string }
interface Chain {
    id: string; name: string; slug: string; primary_color: string | null; is_active: boolean;
    hotels: ChainHotel[]; admins: ChainAdmin[];
}

/**
 * Chains: hotel groups that share a Brand Console, chain widget, chain-wide
 * loyalty and promos. Any hotel not in a chain is a single property.
 */
export function ChainsTab({ hotels, users }: { hotels: any[]; users: any[] }) {
    const qc = useQueryClient();
    const [createOpen, setCreateOpen] = useState(false);
    const [form, setForm] = useState({ name: '', primary_color: '#4f46e5' });

    const { data: chains = [], isLoading } = useQuery<Chain[]>({
        queryKey: ['superadmin-chains'],
        queryFn: () => apiClient.get('/superadmin/chains'),
    });

    const refresh = () => {
        qc.invalidateQueries({ queryKey: ['superadmin-chains'] });
        qc.invalidateQueries({ queryKey: ['superadmin-hotels'] });
        qc.invalidateQueries({ queryKey: ['superadmin-users'] });
    };
    const onError = (err: any) => toast.error(err?.message || 'Request failed');

    const createChain = useMutation({
        mutationFn: () => apiClient.post('/superadmin/chains', form),
        onSuccess: () => { toast.success('Chain created'); setCreateOpen(false); setForm({ name: '', primary_color: '#4f46e5' }); refresh(); },
        onError,
    });
    const setHotelChain = useMutation({
        mutationFn: ({ hotelId, chainId }: { hotelId: string; chainId: string | null }) =>
            apiClient.put(`/superadmin/hotels/${hotelId}/chain`, { chain_id: chainId }),
        onSuccess: (res: any) => { toast.success(res?.message || 'Updated'); refresh(); },
        onError,
    });
    const setChainAdmin = useMutation({
        mutationFn: ({ userId, chainId }: { userId: string; chainId: string | null }) =>
            apiClient.put(`/superadmin/users/${userId}/chain`, { chain_id: chainId }),
        onSuccess: (res: any) => { toast.success(res?.message || 'Updated'); refresh(); },
        onError,
    });
    const deleteChain = useMutation({
        mutationFn: (id: string) => apiClient.delete(`/superadmin/chains/${id}`),
        onSuccess: () => { toast.success('Chain deleted'); refresh(); },
        onError,
    });

    const singleHotels = hotels.filter((h: any) => !h.chain_id);

    return (
        <div className="space-y-6">
            <div className="flex items-center justify-between">
                <div>
                    <h2 className="text-xl font-black text-foreground">Chains</h2>
                    <p className="text-xs text-muted-foreground">
                        {chains.length} chains · {singleHotels.length} single properties. Chain hotels share the Brand Console, chain widget, loyalty and promos.
                    </p>
                </div>
                <Button className="rounded-xl gap-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold" onClick={() => setCreateOpen(true)}>
                    <Plus className="w-4 h-4" /> New Chain
                </Button>
            </div>

            {isLoading && <p className="text-xs text-muted-foreground">Loading chains…</p>}
            {!isLoading && chains.length === 0 && (
                <div className="border border-dashed border-border rounded-2xl p-10 text-center text-sm text-muted-foreground">
                    No chains yet. Every hotel is currently a single property.
                </div>
            )}

            <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                {chains.map(chain => {
                    const chainUsers = users.filter((u: any) => u.role !== 'SUPER_ADMIN' && chain.hotels.some(h => h.id === u.hotel_id));
                    const candidates = chainUsers.filter((u: any) => !chain.admins.some(a => a.id === u.id));
                    return (
                        <div key={chain.id} className="border border-border rounded-2xl p-5 bg-background space-y-4">
                            <div className="flex items-start justify-between">
                                <div className="flex items-center gap-3">
                                    <div className="w-10 h-10 rounded-xl flex items-center justify-center text-white" style={{ backgroundColor: chain.primary_color || '#4f46e5' }}>
                                        <Network className="w-5 h-5" />
                                    </div>
                                    <div>
                                        <p className="font-black text-foreground">{chain.name}</p>
                                        <p className="text-[11px] font-mono text-muted-foreground">/book/chain/{chain.slug}/widget</p>
                                    </div>
                                </div>
                                <Button
                                    variant="ghost" size="icon" className="h-8 w-8 rounded-lg text-red-500"
                                    title={chain.hotels.length ? 'Remove all properties first' : 'Delete chain'}
                                    disabled={chain.hotels.length > 0 || deleteChain.isPending}
                                    onClick={() => deleteChain.mutate(chain.id)}
                                >
                                    <Trash2 className="w-4 h-4" />
                                </Button>
                            </div>

                            <div className="space-y-1.5">
                                <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Properties ({chain.hotels.length})</p>
                                {chain.hotels.map(h => (
                                    <div key={h.id} className="flex items-center justify-between p-2 rounded-lg bg-muted/30 text-sm">
                                        <span className="flex items-center gap-2 font-semibold"><Building2 className="w-3.5 h-3.5 text-muted-foreground" />{h.name}</span>
                                        <Button variant="ghost" size="sm" className="h-7 text-xs text-red-600" onClick={() => setHotelChain.mutate({ hotelId: h.id, chainId: null })}>
                                            <X className="w-3 h-3 mr-1" /> Remove
                                        </Button>
                                    </div>
                                ))}
                                {singleHotels.length > 0 && (
                                    <select
                                        className="w-full h-9 rounded-xl border border-input bg-background px-3 text-sm"
                                        value=""
                                        onChange={e => e.target.value && setHotelChain.mutate({ hotelId: e.target.value, chainId: chain.id })}
                                    >
                                        <option value="">+ Add a single property to this chain…</option>
                                        {singleHotels.map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>)}
                                    </select>
                                )}
                            </div>

                            <div className="space-y-1.5">
                                <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Chain admins (Brand Console)</p>
                                {chain.admins.length === 0 && <p className="text-xs text-muted-foreground">No chain admin yet.</p>}
                                {chain.admins.map(a => (
                                    <div key={a.id} className="flex items-center justify-between p-2 rounded-lg bg-muted/30 text-sm">
                                        <span className="flex items-center gap-2"><UserCheck className="w-3.5 h-3.5 text-emerald-600" />{a.name} <span className="text-xs text-muted-foreground">{a.email}</span></span>
                                        <Button variant="ghost" size="sm" className="h-7 text-xs text-red-600" onClick={() => setChainAdmin.mutate({ userId: a.id, chainId: null })}>
                                            Revoke
                                        </Button>
                                    </div>
                                ))}
                                {candidates.length > 0 && (
                                    <select
                                        className="w-full h-9 rounded-xl border border-input bg-background px-3 text-sm"
                                        value=""
                                        onChange={e => e.target.value && setChainAdmin.mutate({ userId: e.target.value, chainId: chain.id })}
                                    >
                                        <option value="">+ Make a hotel user chain admin…</option>
                                        {candidates.map((u: any) => <option key={u.id} value={u.id}>{u.name} — {u.email} ({u.hotel_name})</option>)}
                                    </select>
                                )}
                            </div>
                            <Badge className="bg-muted text-muted-foreground border-border text-[9px] uppercase">{chain.is_active ? 'Active' : 'Inactive'}</Badge>
                        </div>
                    );
                })}
            </div>

            <Dialog open={createOpen} onOpenChange={setCreateOpen}>
                <DialogContent className="max-w-md rounded-2xl">
                    <DialogHeader><DialogTitle>New Chain</DialogTitle></DialogHeader>
                    <div className="space-y-4 py-2">
                        <div>
                            <Label className="text-xs font-bold">Chain / Brand name</Label>
                            <Input className="mt-1 rounded-xl" placeholder="e.g. Sea View Hotels" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
                        </div>
                        <div>
                            <Label className="text-xs font-bold">Brand color</Label>
                            <Input className="mt-1 rounded-xl h-10" type="color" value={form.primary_color} onChange={e => setForm(f => ({ ...f, primary_color: e.target.value }))} />
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" className="rounded-xl" onClick={() => setCreateOpen(false)}>Cancel</Button>
                        <Button className="rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold" disabled={!form.name.trim() || createChain.isPending} onClick={() => createChain.mutate()}>
                            Create Chain
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}
