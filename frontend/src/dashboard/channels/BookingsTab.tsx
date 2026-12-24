import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CalendarCheck } from 'lucide-react';
import { format, parseISO } from 'date-fns';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useAuth } from '@/core/contexts/AuthContext';
import { useToast } from '@/core/hooks/use-toast';
import apiClient from '@/core/api/client';
import { errorMessage, type OtaBooking } from './types';

const day = (value: string) => format(parseISO(value), 'd MMM yyyy');

export function BookingsTab({ canResolve }: { canResolve: boolean }) {
    const { hotel } = useAuth();
    const { toast } = useToast();
    const queryClient = useQueryClient();
    const { data: bookings = [], isLoading, error } = useQuery<OtaBooking[]>({
        queryKey: ['channel-manager', hotel?.id, 'bookings'],
        queryFn: () => apiClient.get<OtaBooking[]>('/channel-manager/bookings'),
        refetchInterval: 30_000,
    });
    const money = new Intl.NumberFormat('en-IN', {
        style: 'currency', currency: hotel?.settings?.currency || 'INR', maximumFractionDigits: 0,
    });

    const resolve = async (id: string) => {
        try {
            await apiClient.post(`/channel-manager/bookings/${encodeURIComponent(id)}/resolve`);
            await queryClient.invalidateQueries({ queryKey: ['channel-manager'] });
        } catch (e) {
            toast({ variant: 'destructive', title: 'Could not update the booking', description: errorMessage(e) });
        }
    };

    if (isLoading) return <Skeleton className="h-48 w-full" />;
    if (error) {
        return <Card><CardContent className="p-6 text-sm text-muted-foreground">{errorMessage(error)}</CardContent></Card>;
    }
    if (bookings.length === 0) {
        return (
            <Card>
                <CardContent className="flex flex-col items-center gap-2 p-10 text-center">
                    <CalendarCheck className="h-8 w-8 text-muted-foreground" />
                    <p className="text-sm font-medium">No OTA bookings yet</p>
                    <p className="text-sm text-muted-foreground">
                        New ones appear here and in your calendar automatically.
                    </p>
                </CardContent>
            </Card>
        );
    }
    return (
        <Card className="overflow-x-auto">
            <Table>
                <TableHeader>
                    <TableRow>
                        <TableHead>Channel</TableHead>
                        <TableHead>Guest</TableHead>
                        <TableHead>Stay</TableHead>
                        <TableHead className="text-right">Amount</TableHead>
                        <TableHead>Status</TableHead>
                    </TableRow>
                </TableHeader>
                <TableBody>
                    {bookings.map((booking) => (
                        <TableRow key={booking.id} className="align-top">
                            <TableCell>
                                <p className="font-medium">{booking.ota_name}</p>
                                <p className="text-xs text-muted-foreground">{booking.ota_reference}</p>
                            </TableCell>
                            <TableCell>
                                <p className="font-medium">{booking.guest_name}</p>
                                <p className="text-xs text-muted-foreground">{booking.booking_number}</p>
                                {booking.attention && (
                                    <div className="mt-2 max-w-md rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                                        <p className="flex gap-1.5">
                                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                            {booking.attention}
                                        </p>
                                        {canResolve && (
                                            <Button size="sm" variant="outline" className="mt-2 h-7 text-xs text-foreground" onClick={() => resolve(booking.id)}>
                                                Mark as handled
                                            </Button>
                                        )}
                                    </div>
                                )}
                            </TableCell>
                            <TableCell>
                                <p className="whitespace-nowrap">{day(booking.check_in)} – {day(booking.check_out)}</p>
                                <p className="text-xs text-muted-foreground">{booking.room_names.join(', ')}</p>
                            </TableCell>
                            <TableCell className="text-right tabular-nums">{money.format(booking.total_amount)}</TableCell>
                            <TableCell>
                                <Badge variant={booking.status === 'cancelled' ? 'destructive' : 'secondary'} className="capitalize">
                                    {booking.status.replace('_', ' ')}
                                </Badge>
                            </TableCell>
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
        </Card>
    );
}
