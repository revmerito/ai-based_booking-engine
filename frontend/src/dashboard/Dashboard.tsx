// Dashboard home: the front desk's day on one screen.
import { useCallback } from 'react';
import { AlertTriangle, Phone } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useHotelPath } from '@/core/lib/hotelPath';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useHotelWebSocket } from '@/core/hooks/useHotelWebSocket';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { PageShell } from '@/components/layout/PageShell';
import { useAuth } from '@/core/contexts/AuthContext';
import { apiClient } from '@/core/api/client';
import { DashboardStats } from '@/core/types/api';
import { useToast } from '@/core/hooks/use-toast';
import { useMoney } from '@/core/hooks/useMoney';
import { canOpenPath } from '@/core/lib/rolePermissions';

interface Stay {
  id: string;
  booking_number: string;
  guest_name: string;
  phone?: string | null;
  rooms: number;
  room_names: string[];
  check_in: string;
  check_out: string;
  status: string;
  total: number;
  balance: number;
}

interface Today {
  date: string;
  total_rooms: number;
  rooms_booked: number;
  rooms_free: number;
  arrivals: Stay[];
  departures: Stay[];
  arrivals_tomorrow: Stay[];
  collected_today: number;
  collected_yesterday: number;
}

interface RecentBooking {
  id: string;
  booking_number: string;
  guest: { first_name: string; last_name: string };
  rooms: Array<{ room_type_name: string }>;
  check_in: string;
  status: string;
}

const STATUS: Record<string, string> = {
  pending: 'Not confirmed', confirmed: 'Confirmed', checked_in: 'Checked in', checked_out: 'Checked out',
  cancelled: 'Cancelled', cancel_requested: 'Wants to cancel',
};

const day = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });

const Figure = ({ label, value, note }: { label: string; value?: string; note: string }) => (
  <Card className="border-border shadow-none">
    <CardContent className="p-5">
      <p className="text-sm font-medium text-muted-foreground">{label}</p>
      {value === undefined
        ? <Skeleton className="mt-2 h-9 w-24" />
        : <p className="mt-1 text-3xl font-bold tabular-nums text-foreground">{value}</p>}
      <p className="mt-1 text-sm text-muted-foreground">{value === undefined ? '\u00a0' : note}</p>
    </CardContent>
  </Card>
);

const StayList = ({ title, stays, empty, money }: { title: string; stays?: Stay[]; empty: string; money: (n: number) => string }) => (
  <Card className="border-border shadow-none">
    <CardHeader className="border-b px-5 py-4">
      <CardTitle className="text-base font-bold">{title}{!!stays?.length && ` (${stays.length})`}</CardTitle>
    </CardHeader>
    <CardContent className="p-0">
      {!stays ? <div className="p-5"><Skeleton className="h-12 w-full" /></div>
        : !stays.length ? <p className="p-5 text-sm text-muted-foreground">{empty}</p>
        : (
          <ul className="divide-y divide-border">
            {stays.map(s => (
              <li key={s.id} className="flex items-center justify-between gap-3 px-5 py-3.5 text-sm">
                <div className="min-w-0">
                  <p className="truncate font-semibold text-foreground">{s.guest_name || 'Guest'}</p>
                  <p className="text-muted-foreground">
                    {s.rooms > 1 && `${s.rooms} rooms · `}{s.room_names.join(', ') || 'Room'}
                    {s.status === 'pending' && ' · Not confirmed'}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  <span className={s.balance > 0 ? 'font-semibold tabular-nums text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}>
                    {s.balance > 0 ? `${money(s.balance)} due` : 'Paid'}
                  </span>
                  {s.phone && (
                    <a href={`tel:${s.phone}`} aria-label={`Call ${s.guest_name}`} className="rounded-lg border border-border p-2.5 hover:bg-muted">
                      <Phone className="h-4 w-4" />
                    </a>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
    </CardContent>
  </Card>
);

export function DashboardPage() {
  const { money } = useMoney();
  const { hotel, user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const handleWsEvent = useCallback((event: { type: string; data?: Record<string, unknown> }) => {
    if (!event.type.startsWith('booking_')) return;
    for (const key of ['recentBookings', 'dashboardStats', 'dashboardToday']) {
      queryClient.invalidateQueries({ queryKey: [key] });
    }
    if (event.type === 'booking_created') {
      const d = event.data ?? {};
      toast({
        title: `New Booking: ${d.guest_name ?? 'Guest'}`,
        description: `${d.room ?? ''} · Check-in ${d.check_in ?? ''} · ${money(Number(d.total_amount))}`,
      });
    }
  }, [queryClient, toast, money]);

  useHotelWebSocket({ onEvent: handleWsEvent, enabled: !!hotel?.id });

  const { data: today, isError, refetch } = useQuery<Today>({
    queryKey: ['dashboardToday'],
    queryFn: () => apiClient.get<Today>('/dashboard/today'),
    staleTime: 1000 * 60,
  });
  const { data: stats } = useQuery<DashboardStats>({
    queryKey: ['dashboardStats'],
    queryFn: () => apiClient.get<DashboardStats>('/dashboard/stats'),
    staleTime: 1000 * 60 * 2,
  });
  const { data: recentBookings } = useQuery<RecentBooking[]>({
    queryKey: ['recentBookings'],
    queryFn: () => apiClient.get<RecentBooking[]>('/dashboard/recent-bookings'),
    staleTime: 1000 * 60,
  });

  const pending = stats?.pending_bookings ?? 0;
  const { to } = useHotelPath();
  const seesBookings = canOpenPath(user, hotel, '/bookings');
  // One guest can arrive and leave today (day use): count the balance once.
  const toCollect = today && [...new Map([...today.arrivals, ...today.departures].map(s => [s.id, s.balance])).values()]
    .reduce((sum, balance) => sum + balance, 0);

  return (
    <PageShell
      title="Today"
      subtitle={`${today ? new Date(`${today.date}T00:00:00`).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' }) : ''}${hotel?.name ? ` · ${hotel.name}` : ''}`}
    >
      {isError && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>{today ? "Couldn't refresh. These are the last numbers we have." : 'Could not load today'}</AlertTitle>
          <AlertDescription>
            <Button variant="outline" size="sm" className="mt-2" onClick={() => refetch()}>Try again</Button>
          </AlertDescription>
        </Alert>
      )}

      {pending > 0 && seesBookings && (
        <Alert className="border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span className="font-semibold">{pending} booking{pending === 1 ? ' is' : 's are'} waiting for you to confirm</span>
            <Button size="sm" asChild><Link to={to('/bookings?status=pending')}>Review</Link></Button>
          </AlertDescription>
        </Alert>
      )}

      {(today || !isError) && (
        <>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Figure label="Rooms free tonight" value={today && String(today.rooms_free)}
              note={today?.total_rooms ? `${today.rooms_booked} of ${today.total_rooms} booked` : 'Add your rooms first'} />
            <Figure label="Arriving today" value={today && String(today.arrivals.length)}
              note={`${today?.arrivals_tomorrow.length ?? 0} arriving tomorrow`} />
            <Figure label="Leaving today" value={today && String(today.departures.length)} note="Still to check out" />
            <Figure label="To collect today" value={toCollect === undefined ? undefined : money(toCollect)}
              note={`Received: ${money(today?.collected_today)} today, ${money(today?.collected_yesterday)} yesterday`} />
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <StayList title="Arriving today" stays={today?.arrivals} empty="No one is arriving today." money={money} />
            <StayList title="Leaving today" stays={today?.departures} empty="No one is leaving today." money={money} />
            {!!today?.arrivals_tomorrow.length && (
              <StayList title="Arriving tomorrow" stays={today.arrivals_tomorrow} empty="" money={money} />
            )}
          </div>
        </>
      )}

      <Card className="border-border shadow-none">
        <CardHeader className="flex flex-row items-center justify-between border-b px-5 py-4">
          <div>
            <CardTitle className="text-base font-bold">Latest bookings</CardTitle>
            {stats && <CardDescription>{money(stats.today_revenue)} booked today</CardDescription>}
          </div>
          {seesBookings && <Button variant="outline" size="sm" asChild><Link to={to('/bookings')}>View all</Link></Button>}
        </CardHeader>
        <CardContent className="p-0">
          {!recentBookings ? <div className="p-5"><Skeleton className="h-12 w-full" /></div>
            : !recentBookings.length ? <p className="p-5 text-sm text-muted-foreground">No bookings yet.</p>
            : (
              <ul className="divide-y divide-border">
                {recentBookings.map(b => (
                  <li key={b.id} className="flex items-center justify-between gap-3 px-5 py-3.5 text-sm">
                    <div className="min-w-0">
                      <p className="truncate font-semibold text-foreground">{b.guest?.first_name} {b.guest?.last_name}</p>
                      <p className="text-muted-foreground">{b.rooms?.[0]?.room_type_name || 'Room'} · arrives {day(b.check_in)}</p>
                    </div>
                    <Badge variant={b.status === 'cancelled' ? 'destructive' : 'outline'}>{STATUS[b.status] ?? b.status}</Badge>
                  </li>
                ))}
              </ul>
            )}
        </CardContent>
      </Card>
    </PageShell>
  );
}

export default DashboardPage;
