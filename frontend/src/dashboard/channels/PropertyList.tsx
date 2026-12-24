import { AlertTriangle, Building2, Loader2 } from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/core/lib/utils';
import { StateBadge } from './StateBadge';
import { parseUtc, type PropertyStatus } from './types';

interface Props {
    properties: PropertyStatus[];
    switchingId: string | null;
    onOpen: (hotelId: string) => void;
}

/** Every hotel of a multi-property owner, with its channel health. */
export function PropertyList({ properties, switchingId, onOpen }: Props) {
    const live = properties.filter((p) => p.state === 'live').length;
    return (
        <Card>
            <CardHeader className="pb-3">
                <CardTitle className="flex items-center justify-between gap-3 text-base">
                    Your properties
                    <span className="text-sm font-normal text-muted-foreground">
                        {live} of {properties.length} live
                    </span>
                </CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {properties.map((property) => (
                    <div
                        key={property.hotel_id}
                        className={cn(
                            'flex flex-col gap-3 rounded-lg border p-4',
                            property.is_current && 'border-primary/50 bg-primary/5',
                        )}
                    >
                        <div className="flex items-start justify-between gap-2">
                            <p className="flex min-w-0 items-center gap-2 text-sm font-semibold">
                                <Building2 className="h-4 w-4 shrink-0 text-muted-foreground" />
                                <span className="truncate" title={property.name}>{property.name}</span>
                            </p>
                            <StateBadge state={property.state} />
                        </div>
                        <div className="flex min-h-8 items-center justify-between gap-2 text-xs text-muted-foreground">
                            {property.needs_attention > 0 ? (
                                <span className="flex items-center gap-1 font-medium text-amber-700 dark:text-amber-400">
                                    <AlertTriangle className="h-3.5 w-3.5" />
                                    {property.needs_attention} booking{property.needs_attention > 1 && 's'} to check
                                </span>
                            ) : (
                                <span>
                                    {property.last_synced_at
                                        ? `Synced ${formatDistanceToNow(parseUtc(property.last_synced_at), { addSuffix: true })}`
                                        : 'Not on any channel yet'}
                                </span>
                            )}
                            {property.is_current ? (
                                <span className="font-medium text-foreground">Viewing</span>
                            ) : (
                                <Button
                                    size="sm" variant="outline" disabled={!!switchingId}
                                    onClick={() => onOpen(property.hotel_id)}
                                >
                                    {switchingId === property.hotel_id && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                                    {property.state === 'off' ? 'Set up' : 'Open'}
                                </Button>
                            )}
                        </div>
                    </div>
                ))}
            </CardContent>
        </Card>
    );
}
