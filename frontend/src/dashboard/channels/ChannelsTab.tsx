import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Loader2, Plus } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { useAuth } from '@/core/contexts/AuthContext';
import { useToast } from '@/core/hooks/use-toast';
import apiClient from '@/core/api/client';
import { errorMessage, type Channels } from './types';

function Initial({ name }: { name: string }) {
    return (
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted text-sm font-bold">
            {name.charAt(0).toUpperCase()}
        </span>
    );
}

export function ChannelsTab({ ready, canManage }: { ready: boolean; canManage: boolean }) {
    const { hotel } = useAuth();
    const { toast } = useToast();
    const queryClient = useQueryClient();
    const [opening, setOpening] = useState<string | null>(null);
    const [screen, setScreen] = useState<{ url: string; title: string } | null>(null);
    const { data, isLoading, error, refetch } = useQuery<Channels>({
        queryKey: ['channel-manager', hotel?.id, 'channels'],
        queryFn: () => apiClient.get<Channels>('/channel-manager/channels'),
        enabled: ready,
    });

    const open = async (title: string, channel?: string) => {
        setOpening(channel ?? 'all');
        try {
            const { url } = await apiClient.post<{ url: string }>('/channel-manager/channels-session', { channel });
            setScreen({ url, title });
        } catch (e) {
            toast({ variant: 'destructive', title: 'Could not open channels', description: errorMessage(e) });
        } finally {
            setOpening(null);
        }
    };

    const close = () => {
        setScreen(null);
        queryClient.invalidateQueries({ queryKey: ['channel-manager'] });
    };

    if (!ready) {
        return (
            <Card>
                <CardContent className="flex items-center gap-3 p-6 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    You can connect channels as soon as your rooms and rates are set up.
                </CardContent>
            </Card>
        );
    }

    const connected = data?.connected ?? [];
    return (
        <div className="space-y-5">
            <Card>
                <CardHeader className="flex-row items-start justify-between gap-4 space-y-0">
                    <div className="space-y-1.5">
                        <CardTitle className="text-base">Connected channels</CardTitle>
                        <CardDescription>Rates and availability go to these channels automatically.</CardDescription>
                    </div>
                    {connected.length > 0 && canManage && (
                        <Button variant="outline" size="sm" disabled={!!opening} onClick={() => open('Manage channels')}>
                            {opening === 'all'
                                ? <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                                : <ExternalLink className="mr-2 h-4 w-4" />}
                            Manage
                        </Button>
                    )}
                </CardHeader>
                <CardContent>
                    {isLoading ? <Skeleton className="h-16 w-full" /> : error ? (
                        <div className="flex items-center justify-between gap-3 text-sm text-muted-foreground">
                            {errorMessage(error)}
                            <Button size="sm" variant="outline" onClick={() => refetch()}>Try again</Button>
                        </div>
                    ) : connected.length === 0 ? (
                        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
                            No channel connected yet. Pick one below to start selling.
                        </p>
                    ) : (
                        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                            {connected.map((channel) => (
                                <div key={channel.id} className="flex items-center gap-3 rounded-lg border p-3">
                                    <Initial name={channel.name} />
                                    <p className="min-w-0 flex-1 truncate text-sm font-semibold">{channel.name}</p>
                                    <Badge variant="outline" className="gap-1.5 font-medium">
                                        <span className={`h-2 w-2 rounded-full ${channel.is_active ? 'bg-green-500' : 'bg-amber-500'}`} />
                                        {channel.is_active ? 'Active' : 'Not active'}
                                    </Badge>
                                </div>
                            ))}
                        </div>
                    )}
                </CardContent>
            </Card>

            {canManage && !isLoading && !error && (
                <Card>
                    <CardHeader>
                        <CardTitle className="text-base">Add a channel</CardTitle>
                        <CardDescription>
                            Keep your OTA login or hotel ID ready. You match your OTA rooms to Staybooker rooms once.
                        </CardDescription>
                    </CardHeader>
                    <CardContent className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                        {(data?.popular ?? []).map((channel) => (
                            <button
                                key={channel.code} type="button" disabled={!!opening}
                                onClick={() => open(`Connect ${channel.name}`, channel.code)}
                                className="flex items-center gap-3 rounded-lg border p-3 text-left transition-colors hover:border-primary/50 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                            >
                                <Initial name={channel.name} />
                                <span className="flex-1 text-sm font-semibold">{channel.name}</span>
                                {opening === channel.code
                                    ? <Loader2 className="h-4 w-4 animate-spin" />
                                    : <Plus className="h-4 w-4 text-muted-foreground" />}
                            </button>
                        ))}
                        <button
                            type="button" disabled={!!opening} onClick={() => open('All channels')}
                            className="flex items-center gap-3 rounded-lg border border-dashed p-3 text-left text-sm font-medium transition-colors hover:border-primary/50 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                        >
                            <span className="flex-1">See all channels</span>
                            {opening === 'all'
                                ? <Loader2 className="h-4 w-4 animate-spin" />
                                : <ExternalLink className="h-4 w-4 text-muted-foreground" />}
                        </button>
                    </CardContent>
                </Card>
            )}

            <Dialog open={!!screen} onOpenChange={(isOpen) => !isOpen && close()}>
                <DialogContent
                    className="flex h-[90vh] w-[95vw] max-w-6xl flex-col gap-3"
                    // A stray click outside must not throw away a half-finished connection.
                    onInteractOutside={(event) => event.preventDefault()}
                >
                    <DialogHeader>
                        <DialogTitle>{screen?.title}</DialogTitle>
                        <DialogDescription>Close this window when you are done. Your changes are saved as you go.</DialogDescription>
                    </DialogHeader>
                    {screen && (
                        <iframe
                            src={screen.url} title={screen.title} referrerPolicy="no-referrer"
                            className="min-h-0 w-full flex-1 rounded-md border bg-white"
                        />
                    )}
                </DialogContent>
            </Dialog>
        </div>
    );
}
