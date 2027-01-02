import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/core/api/client';
import { formatMoney } from '@/core/utils/money';
import { Input } from '@/components/ui/input';
import { day, ListState, PageHead, Table, Tag } from './ui';

interface Row {
    id: string; name: string; slug: string; currency: string; test_mode: boolean; payments: number; collected: number; refunds_due: number;
    plan: string | null; plan_amount: number | null; plan_status: string | null; plan_payment: string | null; plan_end: string | null;
}

export function FinancePage() {
    const [params, setParams] = useSearchParams();
    const now = new Date();
    const month = params.get('month') ?? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const { data, isLoading, error } = useQuery<{ hotels: Row[] }>({ queryKey: ['superadmin-finance', month], queryFn: () => apiClient.get('/superadmin/finance', { month }) });
    const rows = data?.hotels ?? [];
    const soon = Date.now() + 15 * 864e5;
    return (
        <div className="space-y-5">
            <PageHead title="Finance" note="Online guest payments of the month, refunds to make, and each hotel's plan">
                <Input aria-label="Month" type="month" className="h-9 w-44 rounded-xl" value={month} onChange={e => e.target.value && setParams({ month: e.target.value }, { replace: true })} />
            </PageHead>
            {rows.length === 0 ? <ListState loading={isLoading} error={error} empty="No hotels yet." /> : (
                <Table head={['Hotel', 'Payments', 'Collected online', 'Refunds pending (all time)', 'Plan', 'Plan ends']}>
                    {rows.map(r => (
                        <tr key={r.id} className="hover:bg-muted/20">
                            <td><Link className="font-semibold hover:text-indigo-600" to={`/hotels/${r.slug}/plan`}>{r.name}</Link>{r.test_mode && <span className="ml-2"><Tag tone="warn">Razorpay test mode</Tag></span>}</td>
                            <td className="tabular-nums">{r.payments}</td>
                            <td className="font-semibold tabular-nums">{formatMoney(r.collected, r.currency)}</td>
                            <td className={r.refunds_due > 0 ? 'font-semibold tabular-nums text-red-600' : 'tabular-nums'}>{formatMoney(r.refunds_due, r.currency)}</td>
                            <td>{r.plan ? <>{r.plan} · {formatMoney(r.plan_amount ?? 0, 'INR')} <Tag tone={r.plan_payment === 'paid' ? 'good' : 'warn'}>{r.plan_payment}</Tag></> : 'No plan'}</td>
                            <td className={r.plan_end && new Date(r.plan_end).getTime() < soon ? 'whitespace-nowrap font-semibold text-red-600' : 'whitespace-nowrap'}>{day(r.plan_end)}</td>
                        </tr>
                    ))}
                </Table>
            )}
        </div>
    );
}
