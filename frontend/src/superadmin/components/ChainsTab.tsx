import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Building2, Network, Plus, Trash2, UserCheck, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { apiClient } from '@/core/api/client';
import { ChainOnboardingDialog } from './ChainOnboardingDialog';
import { useAccess } from '@/superadmin/access';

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
export function ChainsTab({ hotels, users, onSelectHotel }: { hotels: any[]; users: any[]; onSelectHotel: (hotel: any) => void }) {
    const qc = useQueryClient();
    const { can } = useAccess();
    const canAdd = can('superadmin.hotels.create');
    const canEdit = can('superadmin.hotels.write');
    // 'new' = onboard a new chain; a chain = add more hotels to it.
    const [onboarding, setOnboarding] = useState<'new' | Chain | null>(null);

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
                    <h2 className="text-xl font-black text-foreground">Chain Hotels</h2>
                    <p className="text-xs text-muted-foreground">
                        {chains.length} chains · {chains.reduce((n, c) => n + c.hotels.length, 0)} hotels. One owner login manages every hotel of the chain from the Brand Console.
                    </p>
                </div>
                {canAdd && <Button className="rounded-xl gap-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold" onClick={() => setOnboarding('new')}>
                    <Plus className="w-4 h-4" /> New Chain
                </Button>}
            </div>

            {isLoading && <p className="text-xs text-muted-foreground">Loading chains…</p>}
            {!isLoading && chains.length === 0 && (
                <div className="border border-dashed border-border rounded-2xl p-10 text-center text-sm text-muted-foreground">
                    No chains yet. Use New Chain to onboard a brand with all its hotels.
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
                                {can('superadmin.hotels.delete') && <Button
                                    variant="ghost" size="icon" className="h-8 w-8 rounded-lg text-red-500"
                                    title={chain.hotels.length ? 'Remove all properties first' : 'Delete chain'}
                                    disabled={chain.hotels.length > 0 || deleteChain.isPending}
                                    onClick={() => deleteChain.mutate(chain.id)}
                                >
                                    <Trash2 className="w-4 h-4" />
                                </Button>}
                            </div>

                            <div className="space-y-1.5">
                                <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Properties ({chain.hotels.length})</p>
                                {chain.hotels.map(h => (
                                    <div key={h.id} className="flex items-center justify-between p-2 rounded-lg bg-muted/30 text-sm">
                                        <button
                                            type="button"
                                            className="flex items-center gap-2 font-semibold hover:text-indigo-600 text-left"
                                            onClick={() => { const full = hotels.find((x: any) => x.id === h.id); if (full) onSelectHotel(full); }}
                                        >
                                            <Building2 className="w-3.5 h-3.5 text-muted-foreground" />{h.name}
                                        </button>
                                        {canEdit && <Button variant="ghost" size="sm" className="h-7 text-xs text-red-600" onClick={() => setHotelChain.mutate({ hotelId: h.id, chainId: null })}>
                                            <X className="w-3 h-3 mr-1" /> Remove
                                        </Button>}
                                    </div>
                                ))}
                                {canAdd && <Button variant="outline" size="sm" className="w-full rounded-xl gap-1.5 font-semibold" onClick={() => setOnboarding(chain)}>
                                    <Plus className="w-3.5 h-3.5" /> Add hotels
                                </Button>}
                                {canEdit && singleHotels.length > 0 && (
                                    <select
                                        className="w-full h-9 rounded-xl border border-input bg-background px-3 text-sm"
                                        value=""
                                        onChange={e => e.target.value && setHotelChain.mutate({ hotelId: e.target.value, chainId: chain.id })}
                                    >
                                        <option value="">Move an existing single hotel here…</option>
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
                                        {canEdit && <Button variant="ghost" size="sm" className="h-7 text-xs text-red-600" onClick={() => setChainAdmin.mutate({ userId: a.id, chainId: null })}>
                                            Revoke
                                        </Button>}
                                    </div>
                                ))}
                                {canEdit && candidates.length > 0 && (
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

            {onboarding && (
                <ChainOnboardingDialog
                    chain={onboarding === 'new' ? undefined : onboarding}
                    onClose={() => { setOnboarding(null); refresh(); }}
                />
            )}
        </div>
    );
}
