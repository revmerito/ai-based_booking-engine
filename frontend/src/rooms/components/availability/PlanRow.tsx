import { format, isBefore, startOfDay } from 'date-fns';
import { cn } from '@/core/lib/utils';
import { ruleLabels, type PlanCalendar } from './rateCalendar';

interface Props {
  plan: PlanCalendar;
  roomName: string;
  dates: Date[];
  formatPrice: (price: number) => string;
  onEdit: (date: string) => void;
}

/** One rate plan's prices and stay rules, under its room in the calendar grid. */
export function PlanRow({ plan, roomName, dates, formatPrice, onEdit }: Props) {
  const today = startOfDay(new Date());
  return (
    <div
      className="grid border-b border-border/80 bg-muted/10"
      style={{ gridTemplateColumns: `220px repeat(${dates.length}, 1fr)` }}
    >
      <div className="flex items-center py-2 pl-8 pr-3 text-xs font-medium text-muted-foreground">{plan.name}</div>
      {dates.map((date) => {
        const key = format(date, 'yyyy-MM-dd');
        const day = plan.days.find((d) => d.date === key);
        const labels = day ? ruleLabels(day) : [];
        const past = isBefore(date, today);
        return (
          <button
            key={key} type="button" disabled={past || !day} onClick={() => onEdit(key)}
            aria-label={`${roomName}, ${plan.name}, ${format(date, 'd MMM')}: ${day ? formatPrice(day.price) : 'no price'}${labels.length ? `, ${labels.join(', ')}` : ''}`}
            className={cn(
              'flex min-h-[44px] min-w-0 flex-col items-center justify-center gap-0.5 border-l border-border/80 px-0.5 py-1.5 text-center transition-colors',
              'enabled:hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary',
              past && 'opacity-50', day?.stop_sell && 'bg-red-50 dark:bg-red-950/30',
            )}
          >
            {day && (
              <span className={cn('text-[11px] tabular-nums', day.has_own_price ? 'font-bold text-primary' : 'text-muted-foreground', day.stop_sell && 'line-through')}>
                {formatPrice(day.price)}
              </span>
            )}
            {labels.map((label) => (
              <span
                key={label}
                className={cn('text-[10px] font-medium leading-tight', label === 'Stop sell' ? 'text-red-700 dark:text-red-400' : 'text-amber-700 dark:text-amber-400')}
              >
                {label}
              </span>
            ))}
          </button>
        );
      })}
    </div>
  );
}
