/** The first screen of Analytics: how am I doing, what should I do, what is coming. */
import React from 'react';
import { Link } from 'react-router-dom';
import { useHotelPath } from '@/core/lib/hotelPath';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { ArrowDown, ArrowRight, ArrowUp, CheckCircle2 } from 'lucide-react';
import { useAuth } from '@/core/contexts/AuthContext';
import { useMoney } from '@/core/hooks/useMoney';
import { canOpenPath } from '@/core/lib/rolePermissions';
import { getAdvice, plural, shortDay, type AdviceInput } from './advice';

export interface OverviewData extends AdviceInput {
  revenue_total: number;
  occupancy_rate: number;
  conversion_rate: number;
  chart_data: { date: string; revenue?: number }[];
  previous?: { revenue: number; bookings: number; visitors: number; occupancy: number };
}

const STEPS: Record<string, string> = {
  Visitors: 'Opened your booking page',
  'Room Views': 'Looked at a room',
  Checkout: 'Started checkout',
  Booked: 'Booked',
};

export const Panel: React.FC<{ title: string; hint?: string; className?: string; children: React.ReactNode }> = ({
  title, hint, className = '', children,
}) => (
  <section className={`rounded-2xl border border-border bg-card p-5 md:p-6 ${className}`}>
    <h2 className="text-base font-bold text-foreground">{title}</h2>
    {hint && <p className="mt-0.5 text-sm text-muted-foreground">{hint}</p>}
    <div className="mt-5">{children}</div>
  </section>
);

/** One number in plain words, against the same number of days before it. */
const Figure: React.FC<{
  label: string; value: string; note: string; now: number; before?: number; show: (n: number) => string; days: number;
}> = ({ label, value, note, now, before, show, days }) => (
  <div className="rounded-2xl border border-border bg-card p-5">
    <p className="text-sm font-semibold text-muted-foreground">{label}</p>
    <p className="mt-1 text-3xl font-bold tabular-nums text-foreground">{value}</p>
    <p className="mt-1 text-sm text-muted-foreground">{note}</p>
    {/* Nothing before means nothing to compare with, not infinite growth. */}
    {!!before && (
      <p className="mt-3 flex items-center gap-1 border-t border-border pt-3 text-sm font-medium text-foreground">
        {now > before && <ArrowUp className="h-4 w-4 shrink-0 text-emerald-600" aria-hidden />}
        {now < before && <ArrowDown className="h-4 w-4 shrink-0 text-amber-600" aria-hidden />}
        {now === before ? `Same as the ${days} days before` : `${now > before ? 'Up' : 'Down'} from ${show(before)} in the ${days} days before`}
      </p>
    )}
  </div>
);

export const Overview: React.FC<{ data: OverviewData; days: number }> = ({ data, days }) => {
  const { to } = useHotelPath();
  const { money, shortMoney } = useMoney();
  const { user, hotel } = useAuth();
  const advice = getAdvice(data, days);
  const rooms = data.total_rooms ?? 0;
  const week = data.occupancy_forecast ?? [];
  const visitors = data.total_visitors;
  const booked = data.funnel_data.find(s => s.stage === 'Booked')?.count ?? 0;

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Figure label="Money from bookings" value={money(data.revenue_total)} days={days} show={money}
          note="Bookings made in this period" now={data.revenue_total} before={data.previous?.revenue} />
        <Figure label="Bookings" value={data.total_bookings.toLocaleString('en-IN')} days={days} show={n => String(n)}
          note="Cancelled ones not counted" now={data.total_bookings} before={data.previous?.bookings} />
        <Figure label="Rooms filled" value={`${data.occupancy_rate}%`} days={days} show={n => `${n}%`}
          note={rooms ? `Average per night, of ${plural(rooms, 'room')}` : 'Add rooms to see this'}
          now={data.occupancy_rate} before={data.previous?.occupancy} />
        <Figure label="Website visitors" value={visitors.toLocaleString('en-IN')} days={days} show={n => n.toLocaleString('en-IN')}
          note={booked ? `${booked.toLocaleString('en-IN')} of them booked online` : 'None of them booked online yet'}
          now={visitors} before={data.previous?.visitors} />
      </div>

      <div className="grid gap-4 xl:grid-cols-5">
        <Panel title="What to do now" className="xl:col-span-3">
          {advice.length ? (
            <ol className="divide-y divide-border">
              {advice.map((a, i) => (
                <li key={a.id} className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-center">
                  <div className="flex flex-1 gap-3">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-bold text-foreground">{i + 1}</span>
                    <div>
                      <p className="font-semibold text-foreground">{a.title}</p>
                      <p className="mt-0.5 text-sm text-muted-foreground">{a.why}</p>
                    </div>
                  </div>
                  {canOpenPath(user, hotel, a.to) && (
                    <Link to={to(a.to)} className="ml-9 inline-flex shrink-0 items-center gap-1 self-start rounded-lg border border-border px-3 py-2 text-sm font-semibold text-foreground hover:bg-muted sm:ml-0 sm:self-center">
                      {a.action} <ArrowRight className="h-4 w-4" aria-hidden />
                    </Link>
                  )}
                </li>
              ))}
            </ol>
          ) : (
            <p className="flex items-center gap-2 text-sm text-foreground">
              <CheckCircle2 className="h-5 w-5 text-emerald-600" aria-hidden /> Nothing needs your attention right now.
            </p>
          )}
        </Panel>

        <Panel title="Next 7 days" hint="Rooms already booked for each night" className="xl:col-span-2">
          {rooms > 0 ? (
            <ul className="space-y-2.5">
              {week.map((d, i) => (
                <li key={d.date} className="grid grid-cols-[5.5rem_1fr_4.5rem] items-center gap-3 text-sm">
                  <span className="font-medium text-foreground">{i === 0 ? 'Tonight' : shortDay(d.date, { weekday: 'short', day: 'numeric', month: 'short' })}</span>
                  <span className="h-2.5 overflow-hidden rounded-full bg-muted">
                    <span className="block h-full rounded-full bg-primary" style={{ width: `${Math.min(100, ((d.rooms ?? 0) / rooms) * 100)}%` }} />
                  </span>
                  <span className="text-right tabular-nums text-muted-foreground"><b className="text-foreground">{d.rooms ?? 0}</b> of {rooms}</span>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-muted-foreground">Add your rooms to see how full the week is.</p>}
        </Panel>
      </div>

      <div className="grid gap-4 xl:grid-cols-5">
        <Panel title="Money by booking day" hint="On the day the guest booked, not the day they stay" className="xl:col-span-3">
          {data.revenue_total > 0 ? (
            <div className="h-60">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data.chart_data} margin={{ top: 4, right: 4, left: 0, bottom: 0 }}>
                  <CartesianGrid vertical={false} stroke="hsl(var(--border))" />
                  <XAxis dataKey="date" tickFormatter={d => shortDay(d)} minTickGap={28} fontSize={12} tickLine={false} axisLine={false} stroke="hsl(var(--muted-foreground))" />
                  <YAxis tickFormatter={shortMoney} width={48} fontSize={12} tickLine={false} axisLine={false} stroke="hsl(var(--muted-foreground))" />
                  <Tooltip
                    cursor={{ fill: 'hsl(var(--muted))' }}
                    labelFormatter={d => shortDay(String(d), { weekday: 'long', day: 'numeric', month: 'short' })}
                    formatter={(v: number) => [money(v), 'Money']}
                    contentStyle={{ borderRadius: 12, fontSize: 13, background: 'hsl(var(--card))', border: '1px solid hsl(var(--border))', color: 'hsl(var(--foreground))' }}
                    itemStyle={{ color: 'hsl(var(--foreground))' }}
                  />
                  <Bar dataKey="revenue" fill="hsl(var(--primary))" radius={[4, 4, 0, 0]} maxBarSize={28} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : <p className="text-sm text-muted-foreground">No bookings in this period yet.</p>}
        </Panel>

        <Panel title="Where guests stop" hint="From opening your booking page to booking" className="xl:col-span-2">
          {visitors > 0 ? (
            <ol className="space-y-4">
              {data.funnel_data.map((s, i) => {
                const lost = i ? data.funnel_data[i - 1].count - s.count : 0;
                return (
                  <li key={s.stage}>
                    <div className="flex items-baseline justify-between gap-3 text-sm">
                      <span className="font-medium text-foreground">{STEPS[s.stage] ?? s.stage}</span>
                      <span className="tabular-nums">
                        {lost > 0 && <span className="mr-2 text-muted-foreground">{lost.toLocaleString('en-IN')} dropped out</span>}
                        <b className="text-foreground">{s.count.toLocaleString('en-IN')}</b>
                      </span>
                    </div>
                    <div className="mt-1.5 h-2.5 overflow-hidden rounded-full bg-muted">
                      <div className="h-full rounded-full bg-primary" style={{ width: `${(s.count / visitors) * 100}%` }} />
                    </div>
                  </li>
                );
              })}
            </ol>
          ) : <p className="text-sm text-muted-foreground">No one has opened your booking page in this period.</p>}
        </Panel>
      </div>
    </div>
  );
};

/** Names with a bar each, biggest first. Easier to compare than a pie. */
export const BarList: React.FC<{ items: { name: string; value: number; text: string; note?: string }[]; empty: string }> = ({ items, empty }) => {
  const top = Math.max(...items.map(i => i.value), 0) || 1;
  if (!items.length) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <ul className="space-y-4">
      {items.map(i => (
        <li key={i.name}>
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="min-w-0 truncate font-medium text-foreground">{i.name}</span>
            <span className="shrink-0 tabular-nums">
              {i.note && <span className="mr-2 text-muted-foreground">{i.note}</span>}
              <b className="text-foreground">{i.text}</b>
            </span>
          </div>
          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-primary" style={{ width: `${(i.value / top) * 100}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
};
