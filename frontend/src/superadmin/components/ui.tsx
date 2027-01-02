import type { ReactNode, SelectHTMLAttributes } from 'react';
import { cn } from '@/core/lib/utils';

export const errorText = (err: unknown) => (err instanceof Error && err.message) || 'Something went wrong. Please try again.';

export const day = (v?: string | null) => v ? new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';
/** Older tables store UTC without a zone; say so, or the browser reads it as local time. */
export const dayTime = (v: string) =>
    new Date(/Z$|[+-]\d\d:?\d\d$/.test(v) ? v : `${v}Z`).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

export const PageHead = ({ title, note, children }: { title: string; note: string; children?: ReactNode }) => (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
            <h1 className="text-2xl font-black text-foreground">{title}</h1>
            <p className="text-sm text-muted-foreground">{note}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
);

export const Pick = ({ className, ...props }: SelectHTMLAttributes<HTMLSelectElement>) => (
    <select {...props} className={cn('h-9 rounded-xl border border-input bg-background px-3 text-sm', className)} />
);

const TONES = {
    good: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20',
    warn: 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/20',
    bad: 'bg-red-500/10 text-red-700 dark:text-red-400 border-red-500/20',
    info: 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-400 border-indigo-500/20',
    plain: 'bg-muted text-muted-foreground border-border',
};
export type Tone = keyof typeof TONES;
export const Tag = ({ tone = 'plain', children }: { tone?: Tone; children: ReactNode }) => (
    <span className={cn('inline-block whitespace-nowrap rounded-lg border px-2 py-0.5 text-[11px] font-semibold', TONES[tone])}>{children}</span>
);

export const Field = ({ label, children }: { label: string; children: ReactNode }) => (
    <label className="block space-y-1 text-xs font-semibold text-foreground"><span>{label}</span>{children}</label>
);

/** Loading, failed and empty states for a list, so no page shows a blank space. */
export const ListState = ({ loading, error, empty }: { loading: boolean; error: unknown; empty: string }) => (
    <p className={cn('py-12 text-center text-sm', error ? 'text-red-600' : 'text-muted-foreground')}>
        {loading ? 'Loading…' : error ? errorText(error) : empty}
    </p>
);

export const Table = ({ head, children }: { head: string[]; children: ReactNode }) => (
    <div className="overflow-x-auto rounded-2xl border border-border bg-background">
        <table className="w-full text-sm">
            <thead>
                <tr className="border-b border-border bg-muted/30 text-left text-xs text-muted-foreground">
                    {head.map(h => <th key={h} className="whitespace-nowrap px-4 py-3 font-semibold">{h}</th>)}
                </tr>
            </thead>
            <tbody className="[&>tr]:border-b [&>tr]:border-border/60 [&>tr:last-child]:border-0 [&_td]:px-4 [&_td]:py-3">{children}</tbody>
        </table>
    </div>
);
