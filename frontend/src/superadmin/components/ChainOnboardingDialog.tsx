// Superadmin onboarding for a chain: brand + one owner login + all its hotels in
// one form. Opened with an existing chain, it only asks for the new hotels.

import { useState } from 'react';
import { toast } from 'sonner';
import { CheckCircle2, Copy, Loader2, Network, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { apiClient } from '@/core/api/client';
import { cn } from '@/core/lib/utils';
import { generatePassword, loginDetailsText } from './loginCredentials';
import { PLAN_OPTIONS } from './ProvisionHotelDialog';

interface HotelRow { key: number; name: string; city: string; done: boolean }
interface Props {
  /** Add hotels to this chain; leave out to onboard a new chain. */
  chain?: { id: string; name: string; admins: { email: string; role: string }[] };
  onClose: () => void;
}

const newRow = (key: number): HotelRow => ({ key, name: '', city: '', done: false });
const errorText = (err: unknown) => (err instanceof Error && err.message) || 'Request failed';

export function ChainOnboardingDialog({ chain, onClose }: Props) {
  const [chainId, setChainId] = useState(chain?.id);
  const [name, setName] = useState(chain?.name ?? '');
  const [color, setColor] = useState('#4f46e5');
  // The login every hotel is added to: a hotel owner, never a Staybooker
  // employee who also has chain access. Unknown until the first hotel is created.
  const [ownerLogin, setOwnerLogin] = useState(chain?.admins.find(a => a.role === 'OWNER')?.email);
  const [ownerMode, setOwnerMode] = useState<'new' | 'existing'>('new');
  const [ownerName, setOwnerName] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [password, setPassword] = useState(generatePassword);
  const [loginCreated, setLoginCreated] = useState(false);
  const [plan, setPlan] = useState('Basic');
  const [rows, setRows] = useState<HotelRow[]>([newRow(0)]);
  const [nextKey, setNextKey] = useState(1);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const finished = rows.every(r => r.done);
  const started = rows.some(r => r.done);
  const edit = (key: number, patch: Partial<HotelRow>) => setRows(rs => rs.map(r => (r.key === key ? { ...r, ...patch } : r)));

  // Hotels are created one by one. If one fails, the finished ones stay ticked
  // and submitting again continues from there, so nothing is created twice.
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const missing = !name.trim() ? 'Enter the chain name'
      : !ownerLogin && !ownerEmail.trim() ? "Enter the owner's email"
      : !ownerLogin && ownerMode === 'new' && !ownerName.trim() ? "Enter the owner's name"
      : !ownerLogin && ownerMode === 'new' && password.length < 8 ? 'Password must be at least 8 characters'
      : rows.some(r => !r.name.trim()) ? 'Enter a name for every hotel, or remove the empty row'
      : '';
    setError(missing);
    if (missing) return;
    setSaving(true);
    let current = '';
    try {
      let id = chainId;
      if (!id) {
        id = (await apiClient.post<{ id: string }>('/superadmin/chains', { name: name.trim(), primary_color: color })).id;
        setChainId(id);
      }
      let login = ownerLogin;
      for (const row of rows.filter(r => !r.done)) {
        current = row.name.trim();
        const hotel = { hotel_name: current, city: row.city.trim(), plan_name: plan, chain_id: id };
        const createLogin = !login && ownerMode === 'new';
        const res = await apiClient.post<{ owner_email: string }>(
          '/superadmin/hotels/provision',
          createLogin
            ? { ...hotel, owner_name: ownerName.trim(), owner_email: ownerEmail.trim(), password }
            : { ...hotel, owner_name: '', owner_email: login ?? ownerEmail.trim(), existing_owner: true },
          { timeout: 90000 },
        );
        if (createLogin) setLoginCreated(true);
        login = res.owner_email;
        setOwnerLogin(login);
        edit(row.key, { done: true });
      }
    } catch (err) {
      setError(current ? `${current}: ${errorText(err)}` : errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const copyLogin = async () => {
    try {
      await navigator.clipboard.writeText(loginDetailsText(name, ownerLogin ?? '', password));
      toast.success('Login details copied');
    } catch {
      toast.error('Could not copy. Select the text manually.');
    }
  };

  const loginDetails = loginCreated && (
    <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 dark:border-emerald-900 dark:bg-emerald-950/20 p-3 text-sm space-y-1.5">
      <p className="font-medium">Owner login for all hotels</p>
      <p className="break-all">{ownerLogin}</p>
      <p className="font-mono font-semibold select-all">{password}</p>
      <Button type="button" variant="outline" size="sm" className="w-full gap-2" onClick={copyLogin}>
        <Copy className="h-3.5 w-3.5" /> Copy login details
      </Button>
    </div>
  );

  return (
    <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Network className="h-5 w-5 text-primary" />
            {finished ? `${name} is ready` : chain ? `Add hotels to ${chain.name}` : 'New Chain'}
          </DialogTitle>
          <DialogDescription>
            {finished ? 'The owner sees every hotel in the Brand Console and the property menu.' : 'One owner login manages every hotel in the chain.'}
          </DialogDescription>
        </DialogHeader>

        {finished ? (
          <div className="space-y-4">
            <ul className="space-y-1.5">
              {rows.map(r => (
                <li key={r.key} className="flex items-center gap-2 text-sm font-medium">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" /> {r.name}
                </li>
              ))}
            </ul>
            {loginDetails || <p className="text-sm text-muted-foreground">Added to {ownerLogin}. Same email and password as before.</p>}
            <Button className="w-full" onClick={onClose}>Done</Button>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-5">
            {!chain && (
              <div className="flex gap-3">
                <div className="flex-1 space-y-1.5">
                  <Label htmlFor="co-name">Chain / brand name</Label>
                  <Input id="co-name" placeholder="Sea View Hotels" value={name} disabled={!!chainId} onChange={e => setName(e.target.value)} autoFocus />
                </div>
                <div className="w-20 space-y-1.5">
                  <Label htmlFor="co-color">Color</Label>
                  <Input id="co-color" type="color" className="p-1" value={color} disabled={!!chainId} onChange={e => setColor(e.target.value)} />
                </div>
              </div>
            )}

            {ownerLogin ? (
              loginDetails || (
                <p className="flex items-start gap-2 rounded-lg border p-3 text-sm">
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                  <span>No new login needed. Hotels are added to <strong className="break-all">{ownerLogin}</strong>.</span>
                </p>
              )
            ) : (
              <fieldset className="space-y-3">
                <legend className="text-sm font-medium mb-1.5">Chain owner</legend>
                <div className="grid grid-cols-2 gap-1 rounded-md border p-1 text-xs">
                  {([['new', 'New login'], ['existing', 'Already has a login']] as const).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={ownerMode === mode}
                      onClick={() => setOwnerMode(mode)}
                      className={cn('rounded px-2 py-1.5 font-medium transition-colors', ownerMode === mode ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted')}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {ownerMode === 'new' && (
                  <div className="space-y-1.5">
                    <Label htmlFor="co-owner">Owner name</Label>
                    <Input id="co-owner" placeholder="Rahul Sharma" value={ownerName} onChange={e => setOwnerName(e.target.value)} />
                  </div>
                )}
                <div className="space-y-1.5">
                  <Label htmlFor="co-email">Owner email</Label>
                  <Input id="co-email" type="email" placeholder="owner@thechain.com" value={ownerEmail} onChange={e => setOwnerEmail(e.target.value)} />
                </div>
                {ownerMode === 'new' && (
                  <div className="space-y-1.5">
                    <Label htmlFor="co-password">Password</Label>
                    <Input id="co-password" className="font-mono" autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)} />
                    <p className="text-[11px] text-muted-foreground">No email is sent. You'll get the login details to share with the owner.</p>
                  </div>
                )}
              </fieldset>
            )}

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium mb-1.5">Hotels</legend>
              {rows.map((r, i) => (
                <div key={r.key} className="flex items-center gap-2">
                  <Input aria-label={`Hotel ${i + 1} name`} placeholder="Hotel name" value={r.name} disabled={r.done || saving} onChange={e => edit(r.key, { name: e.target.value })} />
                  <Input aria-label={`Hotel ${i + 1} city`} placeholder="City" className="w-32 shrink-0" value={r.city} disabled={r.done || saving} onChange={e => edit(r.key, { city: e.target.value })} />
                  {r.done ? (
                    <CheckCircle2 aria-label="Created" className="mx-2 h-5 w-5 shrink-0 text-emerald-600" />
                  ) : (
                    <Button type="button" variant="ghost" size="icon" className="h-9 w-9 shrink-0" aria-label={`Remove hotel ${i + 1}`} disabled={rows.length === 1 || saving} onClick={() => setRows(rs => rs.filter(x => x.key !== r.key))}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              ))}
              <Button type="button" variant="outline" size="sm" className="gap-1.5" disabled={saving} onClick={() => { setRows(rs => [...rs, newRow(nextKey)]); setNextKey(k => k + 1); }}>
                <Plus className="h-3.5 w-3.5" /> Add another hotel
              </Button>
            </fieldset>

            <div className="space-y-1.5">
              <Label htmlFor="co-plan">Plan for each hotel</Label>
              <select id="co-plan" className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm" value={plan} disabled={saving} onChange={e => setPlan(e.target.value)}>
                {PLAN_OPTIONS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
              </select>
            </div>

            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}{started && ' The ticked hotels are already created; fix this and continue.'}
              </p>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose} disabled={saving}>{started ? 'Close' : 'Cancel'}</Button>
              <Button type="submit" disabled={saving} className="gap-2">
                {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                {saving ? 'Creating…' : started ? 'Continue' : chain ? 'Add hotels' : 'Create chain'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
