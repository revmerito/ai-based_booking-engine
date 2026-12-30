import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, BedDouble, CalendarCheck, CheckCircle2, Loader2, RefreshCw, Tags, TriangleAlert, Wifi } from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { PageShell } from '@/components/layout/PageShell';
import { useAuth } from '@/core/contexts/AuthContext';
import { useToast } from '@/core/hooks/use-toast';
import apiClient from '@/core/api/client';
import { BookingsTab } from './channels/BookingsTab';
import { ChannelsTab } from './channels/ChannelsTab';
import { PropertyList } from './channels/PropertyList';
import { StateBadge } from './channels/StateBadge';
import { errorMessage, parseUtc, type ChannelLog, type ChannelStatus, type Mapping, type PropertyStatus } from './channels/types';

const SUBTITLE = 'One calendar for Booking.com, Airbnb, Agoda, Expedia and your own website';

const ago = (value: string) => formatDistanceToNow(parseUtc(value), { addSuffix: true });

export default function ChannelSettings() {
    const { user, hotel, refreshHotel } = useAuth();
    const { toast } = useToast();
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [switchingId, setSwitchingId] = useState<string | null>(null);
    const [tab, setTab] = useState('channels');
    // Keyed by hotel, so one hotel's data never shows under another's name.
    const key = ['channel-manager', hotel?.id];
    const role = String(user?.role ?? '');
    const isOwner = role === 'OWNER' || role === 'SUPER_ADMIN';

    const { data: status, error, refetch } = useQuery<ChannelStatus>({
        queryKey: [...key, 'status'],
        queryFn: () => apiClient.get<ChannelStatus>('/channel-manager/status'),
        refetchInterval: (query) => (query.state.data?.syncing ? 3_000 : 30_000),
    });
    const enabled = !!status && status.state !== 'off';
    const { data: properties = [] } = useQuery<PropertyStatus[]>({
        queryKey: [...key, 'properties'],
        queryFn: () => apiClient.get<PropertyStatus[]>('/channel-manager/properties'),
        refetchInterval: 30_000,
    });
    // Refetched whenever a sync finishes.
    const synced = status?.last_synced_at;
    const { data: mappings = [] } = useQuery<Mapping[]>({
        queryKey: [...key, 'mappings', synced],
        queryFn: () => apiClient.get<Mapping[]>('/channel-manager/mappings'),
        enabled,
    });
    const { data: logs = [] } = useQuery<ChannelLog[]>({
        queryKey: [...key, 'logs', synced, status?.last_error],
        queryFn: () => apiClient.get<ChannelLog[]>('/channel-manager/logs'),
        enabled,
    });

    const run = async (request: () => Promise<ChannelStatus>, success: string) => {
        setBusy(true);
        try {
            queryClient.setQueryData([...key, 'status'], await request());
            queryClient.invalidateQueries({ queryKey: ['channel-manager'] });
            toast({ title: success });
        } catch (e) {
            toast({ variant: 'destructive', title: 'That did not work', description: errorMessage(e) });
        } finally {
            setBusy(false);
        }
    };
    const setPreference = (preference: Partial<Pick<ChannelStatus, 'sales_paused' | 'add_tax'>>, success: string) =>
        run(() => apiClient.patch<ChannelStatus>('/channel-manager/preferences', preference), success);

    const openProperty = async (hotelId: string) => {
        setSwitchingId(hotelId);
        try {
            await apiClient.post(`/properties/switch/${hotelId}`, {});
            await refreshHotel();
            await queryClient.invalidateQueries();
            setTab('channels');
        } catch (e) {
            toast({ variant: 'destructive', title: 'Could not open the property', description: errorMessage(e) });
        } finally {
            setSwitchingId(null);
        }
    };

    // The current hotel's card follows its status, which refreshes more often.
    const shownProperties = properties.map((p) => (p.hotel_id === hotel?.id && status
        ? { ...p, state: status.state, last_synced_at: status.last_synced_at, needs_attention: status.needs_attention }
        : p));
    const propertyList = properties.length > 1 && (
        <PropertyList properties={shownProperties} switchingId={switchingId} onOpen={openProperty} />
    );

    if (!status) {
        return (
            <PageShell title="Channel Manager" subtitle={SUBTITLE}>
                {error ? (
                    <Alert variant="destructive">
                        <AlertCircle className="h-4 w-4" />
                        <AlertTitle>Could not load the channel manager</AlertTitle>
                        <AlertDescription>
                            <Button variant="outline" size="sm" className="mt-2" onClick={() => refetch()}>Try again</Button>
                        </AlertDescription>
                    </Alert>
                ) : (
                    <>
                        <Skeleton className="h-24 w-full" />
                        <Skeleton className="h-64 w-full" />
                    </>
                )}
            </PageShell>
        );
    }

    if (!enabled) {
        return (
            <PageShell title="Channel Manager" subtitle={SUBTITLE}>
                {propertyList}
                <Card>
                    <CardContent className="mx-auto flex max-w-xl flex-col items-center gap-5 px-6 py-12 text-center">
                        <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/10">
                            <Wifi className="h-7 w-7 text-primary" />
                        </span>
                        <div className="space-y-2">
                            <h2 className="text-xl font-bold">Sell {hotel?.name ?? 'your hotel'} on every channel</h2>
                            <p className="text-sm text-muted-foreground">
                                We copy your rooms, rates and calendar from Staybooker. After that, a booking anywhere
                                updates availability everywhere.
                            </p>
                        </div>
                        <ul className="space-y-2 text-left text-sm">
                            {[
                                'Rates and availability go to OTAs within seconds of a change',
                                'OTA bookings, changes and cancellations come into your calendar',
                                'You are warned at once if a night is overbooked',
                            ].map((line) => (
                                <li key={line} className="flex gap-2">
                                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green-600" />{line}
                                </li>
                            ))}
                        </ul>
                        {status.available ? (
                            <>
                                <Button
                                    size="lg" disabled={busy || !isOwner}
                                    onClick={() => run(() => apiClient.post<ChannelStatus>('/channel-manager/enable'), 'Setting up your channel manager')}
                                >
                                    {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                                    Enable channel manager
                                </Button>
                                {!isOwner && <p className="text-sm text-muted-foreground">Only the property owner can enable this.</p>}
                            </>
                        ) : (
                            <p className="rounded-lg bg-muted px-4 py-3 text-sm text-foreground">
                                <b>Coming soon.</b> Until then, update rooms and prices on MakeMyTrip, Booking.com and other sites yourself, so you are not double-booked.
                            </p>
                        )}
                    </CardContent>
                </Card>
            </PageShell>
        );
    }

    const stats = [
        { label: 'Rooms on channels', value: status.rooms, icon: BedDouble },
        { label: 'Rate plans', value: status.rate_plans, icon: Tags },
        { label: 'OTA bookings, 30 days', value: status.ota_bookings, icon: CalendarCheck },
        { label: 'Bookings to check', value: status.needs_attention, icon: TriangleAlert, warn: status.needs_attention > 0 },
    ];

    return (
        <PageShell
            title="Channel Manager"
            subtitle={SUBTITLE}
            actions={isOwner && (
                <Button
                    variant="outline" disabled={busy || status.syncing}
                    onClick={() => run(() => apiClient.post<ChannelStatus>('/channel-manager/sync'), 'Sync started')}
                >
                    <RefreshCw className={`mr-2 h-4 w-4 ${status.syncing ? 'animate-spin' : ''}`} />
                    {status.syncing ? 'Syncing' : 'Sync now'}
                </Button>
            )}
        >
            {propertyList}

            <Card>
                <CardContent className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 p-5">
                    <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                            <h2 className="font-semibold">{hotel?.name ?? 'This property'}</h2>
                            <StateBadge state={status.state} />
                        </div>
                        <p className="text-sm text-muted-foreground">
                            {status.state === 'setting_up'
                                ? 'Copying your rooms, rates and calendar. This takes about a minute.'
                                : status.last_synced_at
                                    ? `Last synced ${ago(status.last_synced_at)}. Changes are sent automatically.`
                                    : 'Waiting for the first sync.'}
                        </p>
                    </div>
                    <label className="flex items-center gap-3 text-sm font-medium">
                        Sell on all channels
                        <Switch
                            checked={!status.sales_paused} disabled={busy || !isOwner}
                            onCheckedChange={(on) => setPreference(
                                { sales_paused: !on }, on ? 'Selling on all channels again' : 'Closing your rooms on all channels')}
                        />
                    </label>
                </CardContent>
            </Card>

            {status.last_error && (
                <Alert variant="destructive">
                    <AlertCircle className="h-4 w-4" />
                    <AlertTitle>The last sync did not finish</AlertTitle>
                    <AlertDescription>{status.last_error} We keep retrying automatically.</AlertDescription>
                </Alert>
            )}

            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                {stats.map(({ label, value, icon: Icon, warn }) => (
                    <Card key={label}>
                        <CardContent className="flex items-center justify-between gap-2 p-4">
                            <div>
                                <p className={`text-2xl font-bold tabular-nums ${warn ? 'text-amber-600 dark:text-amber-400' : ''}`}>{value}</p>
                                <p className="text-xs text-muted-foreground">{label}</p>
                            </div>
                            <Icon className={`h-5 w-5 shrink-0 ${warn ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`} />
                        </CardContent>
                    </Card>
                ))}
            </div>

            <Tabs value={tab} onValueChange={setTab} className="space-y-4">
                <div className="overflow-x-auto">
                    <TabsList>
                        <TabsTrigger value="channels">Channels</TabsTrigger>
                        <TabsTrigger value="bookings">
                            Bookings
                            {status.needs_attention > 0 && (
                                <Badge className="ml-2 bg-amber-600 px-1.5 hover:bg-amber-600">{status.needs_attention}</Badge>
                            )}
                        </TabsTrigger>
                        <TabsTrigger value="rooms">Rooms & rates</TabsTrigger>
                        <TabsTrigger value="settings">Settings</TabsTrigger>
                        <TabsTrigger value="activity">Activity</TabsTrigger>
                    </TabsList>
                </div>

                <TabsContent value="channels">
                    <ChannelsTab ready={!!status.last_synced_at} canManage={isOwner} />
                </TabsContent>

                <TabsContent value="bookings">
                    <BookingsTab canResolve={isOwner || role === 'MANAGER'} />
                </TabsContent>

                <TabsContent value="rooms">
                    <Card>
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Room</TableHead>
                                    <TableHead>Rate plan</TableHead>
                                    <TableHead>On channels</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {mappings.length === 0 && (
                                    <TableRow>
                                        <TableCell colSpan={3} className="py-8 text-center text-muted-foreground">
                                            {status.state === 'setting_up'
                                                ? 'Your rooms are being added.'
                                                : 'No active rooms found. Rooms you add in Staybooker appear here automatically.'}
                                        </TableCell>
                                    </TableRow>
                                )}
                                {mappings.map((mapping) => (
                                    <TableRow key={mapping.id}>
                                        <TableCell className="font-medium">{mapping.room_name}</TableCell>
                                        <TableCell>{mapping.rate_plan_name}</TableCell>
                                        <TableCell>
                                            <Badge variant="outline">{mapping.is_open ? 'Listed' : 'Closed'}</Badge>
                                        </TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </Card>
                    <p className="mt-3 text-sm text-muted-foreground">
                        Prices, restrictions and blocked dates come from your Rooms, Rate Plans and Calendar pages. Packages are
                        sold only on your own website.
                    </p>
                </TabsContent>

                <TabsContent value="settings">
                    <Card>
                        <CardContent className="flex items-start justify-between gap-6 p-5">
                            <div className="space-y-1">
                                <p className="text-sm font-medium" id="add-tax-label">Add room tax to OTA prices</p>
                                <p className="max-w-xl text-sm text-muted-foreground">
                                    {status.tax_is_exclusive
                                        ? 'Your Staybooker prices do not include tax. Turn this on if the OTA expects tax-inclusive prices, and leave it off if the OTA adds tax itself.'
                                        : 'Your Staybooker prices already include tax, so there is nothing to add.'}
                                </p>
                            </div>
                            <Switch
                                aria-labelledby="add-tax-label"
                                checked={status.add_tax && status.tax_is_exclusive}
                                disabled={busy || !isOwner || !status.tax_is_exclusive}
                                onCheckedChange={(on) => setPreference({ add_tax: on }, 'Tax setting saved. Updating your OTA prices')}
                            />
                        </CardContent>
                    </Card>
                </TabsContent>

                <TabsContent value="activity">
                    <Card>
                        <CardContent className="divide-y p-0">
                            {logs.length === 0 && (
                                <p className="p-8 text-center text-sm text-muted-foreground">No activity yet.</p>
                            )}
                            {logs.map((log) => (
                                <div key={log.id} className="flex items-start gap-3 px-5 py-3">
                                    {log.type === 'success'
                                        ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green-600" />
                                        : <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />}
                                    <div className="min-w-0 flex-1 text-sm">
                                        <p>{log.message}</p>
                                        {log.references.length > 0 && (
                                            <details className="mt-1 text-xs text-muted-foreground">
                                                <summary className="cursor-pointer">Reference IDs for support</summary>
                                                <ul className="mt-1 space-y-0.5">
                                                    {log.references.map((ref) => (
                                                        <li key={ref.id}>
                                                            {ref.label}: <code className="select-all break-all">{ref.id}</code>
                                                        </li>
                                                    ))}
                                                </ul>
                                            </details>
                                        )}
                                    </div>
                                    <time className="shrink-0 text-xs text-muted-foreground" title={parseUtc(log.timestamp).toLocaleString()}>
                                        {ago(log.timestamp)}
                                    </time>
                                </div>
                            ))}
                        </CardContent>
                    </Card>
                </TabsContent>
            </Tabs>
        </PageShell>
    );
}
