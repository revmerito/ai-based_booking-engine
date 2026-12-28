import { useEffect, useState } from 'react';
import { Copy, Loader2, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { apiClient } from '@/core/api/client';
import { useToast } from '@/core/hooks/use-toast';
import { cn } from '@/core/lib/utils';
import { ALL_PLANS, newDraft, toChange, type ChangeDraft, type Toggle } from './rateCalendar';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MAX_CHANGES = 50;

interface Room {
  id: string;
  name: string;
  plans: { id: string | null; name: string }[];
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rooms: Room[];
  currency: string;
  /** Prefills the first card, for example from a clicked cell. */
  initial?: Partial<ChangeDraft>;
  onSuccess: () => void;
}

/** Edits prices and stay rules. Everything on screen is saved, and sent to the OTAs, together. */
export function RateEditorDialog({ open, onOpenChange, rooms, currency, initial, onSuccess }: Props) {
  const { toast } = useToast();
  const [drafts, setDrafts] = useState<ChangeDraft[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setDrafts([newDraft(initial)]);
      setError(null);
    }
  }, [open, initial]);

  const update = (key: number, values: Partial<ChangeDraft>) => {
    setError(null);
    setDrafts((all) => all.map((d) => (d.key === key ? { ...d, ...values } : d)));
  };

  const save = async () => {
    const changes = drafts.map(toChange);
    const bad = changes.findIndex((c) => typeof c === 'string');
    if (bad >= 0) {
      setError(drafts.length > 1 ? `Change ${bad + 1}: ${changes[bad]}` : String(changes[bad]));
      return;
    }
    setSaving(true);
    try {
      await apiClient.post('/availability/bulk', { changes });
      toast({ title: changes.length > 1 ? `${changes.length} changes saved` : 'Change saved' });
      onSuccess();
      onOpenChange(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent className="flex max-h-[90vh] flex-col gap-4 sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Rates and restrictions</DialogTitle>
          <DialogDescription>
            Fill in only what you want to change. All changes below are saved together.
          </DialogDescription>
        </DialogHeader>

        <div className="-mx-1 flex-1 space-y-3 overflow-y-auto px-1">
          {drafts.map((draft, index) => (
            <ChangeCard
              key={draft.key}
              title={drafts.length > 1 ? `Change ${index + 1}` : undefined}
              draft={draft} rooms={rooms} currency={currency}
              onChange={(values) => update(draft.key, values)}
              onCopy={drafts.length < MAX_CHANGES ? () => setDrafts((all) => [...all, newDraft(draft)]) : undefined}
              onRemove={drafts.length > 1 ? () => setDrafts((all) => all.filter((d) => d.key !== draft.key)) : undefined}
            />
          ))}
          <Button
            type="button" variant="outline" className="w-full" disabled={drafts.length >= MAX_CHANGES}
            onClick={() => {
              const last = drafts[drafts.length - 1];
              setDrafts((all) => [...all, newDraft({ roomId: last?.roomId, from: last?.from, to: last?.to })]);
            }}
          >
            <Plus className="mr-2 h-4 w-4" />Add another change
          </Button>
        </div>

        {error && <p role="alert" className="text-sm font-medium text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="button" disabled={saving} onClick={save}>
            {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {drafts.length > 1 ? `Save ${drafts.length} changes` : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface CardProps {
  title?: string;
  draft: ChangeDraft;
  rooms: Room[];
  currency: string;
  onChange: (values: Partial<ChangeDraft>) => void;
  onCopy?: () => void;
  onRemove?: () => void;
}

function ChangeCard({ title, draft, rooms, currency, onChange, onCopy, onRemove }: CardProps) {
  const id = (name: string) => `change-${draft.key}-${name}`;
  const plans = (rooms.find((r) => r.id === draft.roomId)?.plans ?? []).filter((p) => p.id);
  const wholeRoom = draft.planId === ALL_PLANS;

  const number = (name: 'price' | 'roomsToSell' | 'minStay' | 'maxStay', label: string, min: number, step = '1') => (
    <div className="space-y-1.5">
      <Label htmlFor={id(name)}>{label}</Label>
      <Input
        id={id(name)} type="number" inputMode="decimal" min={min} step={step} placeholder="No change"
        value={draft[name]} disabled={draft.reset} onChange={(e) => onChange({ [name]: e.target.value })}
      />
    </div>
  );
  const toggle = (name: 'arrival' | 'departure' | 'sales', label: string, openText: string, closedText: string) => (
    <div className="space-y-1.5">
      <Label htmlFor={id(name)}>{label}</Label>
      <Select value={draft[name]} disabled={draft.reset} onValueChange={(v) => onChange({ [name]: v as Toggle })}>
        <SelectTrigger id={id(name)}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="keep">No change</SelectItem>
          <SelectItem value="open">{openText}</SelectItem>
          <SelectItem value="closed">{closedText}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <section className="space-y-4 rounded-lg border p-4" aria-label={title ?? 'Change'}>
      {title && (
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">{title}</h3>
          <div className="flex gap-1">
            {onCopy && (
              <Button type="button" variant="ghost" size="icon" aria-label={`Duplicate ${title}`} onClick={onCopy}>
                <Copy className="h-4 w-4" />
              </Button>
            )}
            {onRemove && (
              <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${title}`} onClick={onRemove}>
                <Trash2 className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1.5">
          <Label htmlFor={id('room')}>Room</Label>
          <Select value={draft.roomId} onValueChange={(roomId) => onChange({ roomId, planId: ALL_PLANS })}>
            <SelectTrigger id={id('room')} className="text-left"><SelectValue placeholder="Choose" /></SelectTrigger>
            <SelectContent>
              {rooms.map((room) => <SelectItem key={room.id} value={room.id}>{room.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={id('plan')}>Rate plan</Label>
          <Select value={draft.planId} disabled={!draft.roomId} onValueChange={(planId) => onChange({ planId })}>
            <SelectTrigger id={id('plan')} className="text-left"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_PLANS}>All rate plans</SelectItem>
              {plans.map((plan) => <SelectItem key={plan.id} value={plan.id!}>{plan.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={id('from')}>From</Label>
          <Input
            id={id('from')} type="date" value={draft.from}
            onChange={(e) => onChange({ from: e.target.value, ...(!draft.to || draft.to < e.target.value ? { to: e.target.value } : {}) })}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={id('to')}>To (included)</Label>
          <Input id={id('to')} type="date" min={draft.from} value={draft.to} onChange={(e) => onChange({ to: e.target.value })} />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Days of the week">
        {WEEKDAYS.map((name, day) => {
          const chosen = draft.weekdays.includes(day);
          return (
            <button
              key={name} type="button" aria-pressed={chosen}
              className={cn('rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                chosen ? 'border-primary bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted')}
              onClick={() => onChange({ weekdays: chosen ? draft.weekdays.filter((d) => d !== day) : [...draft.weekdays, day] })}
            >
              {name}
            </button>
          );
        })}
        {!draft.weekdays.length && <span className="ml-1 text-xs text-muted-foreground">Every day</span>}
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {number('price', wholeRoom ? `Room price (${currency})` : `Price (${currency})`, 0, 'any')}
        {number('minStay', 'Minimum nights', 1)}
        {number('maxStay', 'Maximum nights', 1)}
        {wholeRoom && number('roomsToSell', 'Rooms to sell', 0)}
        {toggle('sales', 'Sales', 'Open', 'Stop sell')}
        {toggle('arrival', 'Arrival', 'Allowed', 'Not allowed')}
        {toggle('departure', 'Departure', 'Allowed', 'Not allowed')}
      </div>
      {wholeRoom && !draft.reset && (
        <p className="text-xs text-muted-foreground">
          Applies to every rate plan and replaces values set for a single plan on these dates. Each plan still adds its own price difference.
        </p>
      )}

      <div className="flex items-center gap-2">
        <Checkbox id={id('reset')} checked={draft.reset} onCheckedChange={(on) => onChange({ reset: on === true })} />
        <Label htmlFor={id('reset')} className="font-normal">
          Remove the price and rules set earlier for these dates
        </Label>
      </div>
    </section>
  );
}
