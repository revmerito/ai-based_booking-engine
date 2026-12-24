import { Badge } from '@/components/ui/badge';
import { cn } from '@/core/lib/utils';
import type { ChannelState } from './types';

const STATES: Record<ChannelState, { label: string; dot: string }> = {
    off: { label: 'Not enabled', dot: 'bg-muted-foreground/50' },
    setting_up: { label: 'Setting up', dot: 'bg-blue-500 animate-pulse' },
    live: { label: 'Live', dot: 'bg-green-500' },
    paused: { label: 'Sales paused', dot: 'bg-amber-500' },
    error: { label: 'Sync problem', dot: 'bg-red-500' },
};

export function StateBadge({ state }: { state: ChannelState }) {
    return (
        <Badge variant="outline" className="shrink-0 gap-1.5 whitespace-nowrap font-medium">
            <span className={cn('h-2 w-2 rounded-full', STATES[state].dot)} />
            {STATES[state].label}
        </Badge>
    );
}
