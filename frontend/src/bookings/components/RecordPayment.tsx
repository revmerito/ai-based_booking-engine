/** What the guest has paid and still owes, with a form to record money taken at the desk. */
import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { apiClient } from '@/core/api/client';
import { useAuth } from '@/core/contexts/AuthContext';
import { useMoney } from '@/core/hooks/useMoney';
import { useToast } from '@/core/hooks/use-toast';
import { balanceDue } from '@/bookings/balance';

const MODES = [
  { value: 'cash', label: 'Cash' },
  { value: 'upi', label: 'UPI' },
  { value: 'card', label: 'Card' },
  { value: 'bank_transfer', label: 'Bank transfer' },
];

interface Props {
  booking: { id: string; status: string; total_amount: number; paid_amount?: number };
  onRecorded: () => void;
}

export function RecordPayment({ booking, onRecorded }: Props) {
  const { user } = useAuth();
  const { currency, money } = useMoney();
  const { toast } = useToast();
  const due = balanceDue(booking);
  const [amount, setAmount] = useState(String(due));
  const [mode, setMode] = useState('cash');
  const [saving, setSaving] = useState(false);

  const value = Number(amount);
  const valid = value > 0 && value <= due;
  const canRecord = due > 0 && !['cancelled', 'cancel_requested'].includes(booking.status) && user?.role !== 'STAFF';

  const save = async () => {
    setSaving(true);
    try {
      await apiClient.post('/payments', {
        booking_id: booking.id, amount: value, currency, status: 'completed', payment_method: mode,
      });
      toast({ title: 'Payment recorded', description: `${money(value)} received` });
      onRecorded();
    } catch (error) {
      toast({
        variant: 'destructive', title: 'Payment not recorded',
        description: error instanceof Error ? error.message : 'Please try again.',
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4 rounded-lg border p-4">
      <div className="grid grid-cols-2 gap-4">
        <div>
          <p className="text-xs text-muted-foreground">Paid</p>
          <p className="text-lg font-semibold tabular-nums">{money(booking.paid_amount)}</p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">Balance to collect</p>
          <p className={`text-lg font-semibold tabular-nums ${due > 0 ? 'text-amber-700 dark:text-amber-400' : ''}`}>
            {due > 0 ? money(due) : 'Fully paid'}
          </p>
        </div>
      </div>

      {canRecord && (
        <form
          className="flex flex-wrap items-end gap-3 border-t pt-4"
          onSubmit={(e) => { e.preventDefault(); if (valid && !saving) save(); }}
        >
          <div className="w-32">
            <Label htmlFor="payment-amount" className="text-xs">Amount received</Label>
            <Input id="payment-amount" type="number" inputMode="decimal" min="0" max={due} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="payment-mode" className="text-xs">Paid by</Label>
            <select
              id="payment-mode" value={mode} onChange={(e) => setMode(e.target.value)}
              className="block h-10 rounded-md border border-input bg-background px-3 text-sm"
            >
              {MODES.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
            </select>
          </div>
          <Button type="submit" disabled={!valid || saving}>
            {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Record payment
          </Button>
          {value > due && <p className="w-full text-xs text-destructive">Only {money(due)} is due.</p>}
        </form>
      )}
    </div>
  );
}
