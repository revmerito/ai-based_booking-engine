import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/core/api/client';
import { Input } from '@/components/ui/input';
import { dayTime, ListState, PageHead, Table } from './ui';

interface Entry { id: string; who: string; action: string; description: string; hotel_name: string | null; at: string }

/** Who changed what: everywhere, or for one hotel. */
export function ActivityPage({ hotelId = '' }: { hotelId?: string }) {
    const [q, setQ] = useState('');
    const [search, setSearch] = useState('');
    const { data = [], isLoading, error } = useQuery<Entry[]>({
        queryKey: ['superadmin-activity', hotelId, search],
        queryFn: () => apiClient.get('/superadmin/activity', { hotel_id: hotelId, q: search }),
    });
    return (
        <div className="space-y-5">
            <PageHead title="Activity Log" note="Who changed what, latest 200 entries">
                <form onSubmit={e => { e.preventDefault(); setSearch(q.trim()); }}>
                    <Input aria-label="Search activity" className="h-9 w-64 rounded-xl" placeholder="Person or change, then Enter" value={q} onChange={e => setQ(e.target.value)} />
                </form>
            </PageHead>
            {data.length === 0 ? <ListState loading={isLoading} error={error} empty="Nothing found." /> : (
                <Table head={['When', 'Who', 'Change', 'Hotel']}>
                    {data.map(e => (
                        <tr key={e.id}>
                            <td className="whitespace-nowrap text-xs text-muted-foreground">{dayTime(e.at)}</td>
                            <td className="text-xs">{e.who}</td>
                            <td>{e.description}</td>
                            <td>{e.hotel_name ?? '—'}</td>
                        </tr>
                    ))}
                </Table>
            )}
        </div>
    );
}
