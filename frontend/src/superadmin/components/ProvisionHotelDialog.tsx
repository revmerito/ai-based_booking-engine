// ProvisionHotelDialog.tsx
// Superadmin "Add Hotel" dialog — creates hotel + owner login. The team either sets
// a password (onboarding hands credentials over) or Supabase emails an invite.

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/core/api/client';
import { DASHBOARD_LOGIN_URL, generatePassword, loginDetailsText } from './loginCredentials';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Building2,
  User,
  Mail,
  CreditCard,
  Loader2,
  CheckCircle2,
  Send,
  KeyRound,
  Copy,
  RefreshCw,
} from 'lucide-react';

interface ProvisionPayload {
  hotel_name: string;
  owner_name: string;
  owner_email: string;
  plan_name: string;
  chain_id?: string;
  password?: string;
  existing_owner?: boolean;
}

interface ProvisionResult {
  message: string;
  hotel_id: string;
  hotel_slug: string;
  owner_email: string;
  plan: string;
  subscription_end_date: string;
  password_set?: boolean;
  existing_owner?: boolean;
}

interface ProvisionHotelDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const PLAN_OPTIONS = [
  { value: 'Basic',      label: 'Basic — ₹1,999/mo',      color: 'text-blue-600' },
  { value: 'Pro',        label: 'Pro — ₹4,999/mo',        color: 'text-purple-600' },
  { value: 'Enterprise', label: 'Enterprise — ₹49,999/yr', color: 'text-amber-600' },
];

export function ProvisionHotelDialog({ open, onOpenChange }: ProvisionHotelDialogProps) {
  const qc = useQueryClient();
  const [result, setResult] = useState<ProvisionResult | null>(null);
  const [loginMode, setLoginMode] = useState<'password' | 'invite'>('password');
  const [password, setPassword] = useState(generatePassword);

  const [form, setForm] = useState<ProvisionPayload>({
    hotel_name: '',
    owner_name: '',
    owner_email: '',
    plan_name: 'Basic',
  });

  // 'existing' = add this property to an owner who already has a login
  // (chains / one owner with many hotels). No new account is created.
  const [ownerMode, setOwnerMode] = useState<'new' | 'existing'>('new');
  const { data: chains = [] } = useQuery<{ id: string; name: string; admins?: { email: string; name?: string }[] }[]>({
    queryKey: ['superadmin-chains'],
    queryFn: () => apiClient.get('/superadmin/chains'),
  });

  const mutation = useMutation({
    mutationFn: (data: ProvisionPayload) =>
      // Supabase sends the invite email synchronously; allow for slow SMTP.
      apiClient.post<ProvisionResult>('/superadmin/hotels/provision', data, { timeout: 90000 }),
    onSuccess: (data) => {
      setResult(data);
      qc.invalidateQueries({ queryKey: ['superadmin-hotels'] });
      qc.invalidateQueries({ queryKey: ['superadmin-users'] });
    },
    onError: (err: any) => {
      const detail = err?.response?.data?.detail ?? err?.message ?? 'Provisioning failed';
      toast.error(detail);
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (ownerMode === 'existing') {
      if (!form.hotel_name.trim() || !form.owner_email.trim()) {
        toast.error('Please fill in the hotel name and the owner\'s login email');
        return;
      }
      const { owner_name: _ignored, ...rest } = form;
      mutation.mutate({ ...rest, owner_name: '', existing_owner: true });
      return;
    }
    if (!form.hotel_name.trim() || !form.owner_name.trim() || !form.owner_email.trim()) {
      toast.error('Please fill in all required fields');
      return;
    }
    if (loginMode === 'password' && password.length < 8) {
      toast.error('Password must be at least 8 characters');
      return;
    }
    mutation.mutate(loginMode === 'password' ? { ...form, password } : form);
  };

  const copyLoginDetails = async () => {
    try {
      await navigator.clipboard.writeText(loginDetailsText(form.hotel_name, result?.owner_email ?? form.owner_email, password));
      toast.success('Login details copied');
    } catch {
      toast.error('Could not copy — select the text manually');
    }
  };

  const handleClose = () => {
    setResult(null);
    setForm({ hotel_name: '', owner_name: '', owner_email: '', plan_name: 'Basic' });
    setLoginMode('password');
    setOwnerMode('new');
    setPassword(generatePassword());
    mutation.reset();
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-md">
        {result ? (
          /* ── Success State ── */
          <div className="flex flex-col items-center gap-5 py-4 text-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-full bg-green-100 dark:bg-green-900/30">
              <CheckCircle2 className="h-8 w-8 text-green-600 dark:text-green-400" />
            </div>
            <div className="space-y-1.5">
              <h3 className="text-lg font-bold">Hotel Provisioned!</h3>
              {result.existing_owner ? (
                <p className="text-sm text-muted-foreground">
                  Added to <span className="font-semibold text-foreground">{result.owner_email}</span>'s existing login.
                  They switch to it from the property menu in their dashboard — no new password.
                </p>
              ) : result.password_set ? (
                <p className="text-sm text-muted-foreground">
                  The owner can sign in now. Copy the login details and send them to the hotel.
                </p>
              ) : (
                <p className="text-sm text-muted-foreground">
                  Invite email sent to{' '}
                  <span className="font-semibold text-foreground">{result.owner_email}</span>.
                  They'll set their password and access the dashboard.
                </p>
              )}
            </div>
            <div className="w-full rounded-lg border bg-muted/40 p-4 text-left text-sm space-y-2">
              <div className="flex justify-between">
                <span className="text-muted-foreground">Hotel</span>
                <span className="font-semibold">{form.hotel_name}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Slug</span>
                <span className="font-mono text-xs">{result.hotel_slug}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Plan</span>
                <span className="font-semibold">{result.plan}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Valid Until</span>
                <span className="font-semibold">
                  {new Date(result.subscription_end_date).toLocaleDateString('en-IN', {
                    day: 'numeric', month: 'short', year: 'numeric',
                  })}
                </span>
              </div>
            </div>
            {result.password_set && !result.existing_owner && (
              <div className="w-full rounded-lg border border-emerald-200 bg-emerald-50/60 dark:border-emerald-900 dark:bg-emerald-950/20 p-4 text-left text-sm space-y-2">
                <div className="flex justify-between gap-3">
                  <span className="text-muted-foreground">Login</span>
                  <span className="font-medium truncate">{DASHBOARD_LOGIN_URL.replace('https://', '')}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-muted-foreground">Email</span>
                  <span className="font-medium truncate">{result.owner_email}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-muted-foreground">Password</span>
                  <span className="font-mono font-semibold select-all">{password}</span>
                </div>
                <Button type="button" variant="outline" size="sm" className="w-full gap-2 mt-1" onClick={copyLoginDetails}>
                  <Copy className="h-3.5 w-3.5" /> Copy login details
                </Button>
              </div>
            )}
            <Button className="w-full" onClick={handleClose}>
              Done
            </Button>
          </div>
        ) : (
          /* ── Form ── */
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Building2 className="h-5 w-5 text-primary" />
                Add Hotel
              </DialogTitle>
              <DialogDescription>
                Creates the hotel, its subscription and the owner's dashboard login.
              </DialogDescription>
            </DialogHeader>

            <form onSubmit={handleSubmit} className="space-y-4 pt-2">
              {/* Hotel Name */}
              <div className="space-y-1.5">
                <Label htmlFor="ph-hotel-name" className="flex items-center gap-1.5 text-sm font-medium">
                  <Building2 className="h-3.5 w-3.5 text-muted-foreground" />
                  Hotel Name <span className="text-destructive">*</span>
                </Label>
                <Input
                  id="ph-hotel-name"
                  placeholder="The Grand Hyatt"
                  value={form.hotel_name}
                  onChange={e => setForm(f => ({ ...f, hotel_name: e.target.value }))}
                  required
                  autoFocus
                />
              </div>

              {/* Owner: new login, or an owner who already has one */}
              <div className="space-y-2">
                <Label className="text-sm font-medium">Owner</Label>
                <div className="grid grid-cols-2 gap-1 rounded-md border p-1 text-xs">
                  {([['new', 'New owner'], ['existing', 'Existing owner (same login)']] as const).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setOwnerMode(mode)}
                      className={'rounded px-2 py-1.5 font-medium transition-colors ' + (ownerMode === mode ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted')}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {ownerMode === 'existing' && (
                  <p className="text-[11px] text-muted-foreground">
                    For chains and owners with several hotels: the property is added to their current login and they switch hotels from the dashboard.
                  </p>
                )}
              </div>

              {/* Owner Name */}
              {ownerMode === 'new' && (
              <div className="space-y-1.5">
                <Label htmlFor="ph-owner-name" className="flex items-center gap-1.5 text-sm font-medium">
                  <User className="h-3.5 w-3.5 text-muted-foreground" />
                  Owner Full Name <span className="text-destructive">*</span>
                </Label>
                <Input
                  id="ph-owner-name"
                  placeholder="Rahul Sharma"
                  value={form.owner_name}
                  onChange={e => setForm(f => ({ ...f, owner_name: e.target.value }))}
                  required
                />
              </div>
              )}

              {/* Owner Email */}
              <div className="space-y-1.5">
                <Label htmlFor="ph-owner-email" className="flex items-center gap-1.5 text-sm font-medium">
                  <Mail className="h-3.5 w-3.5 text-muted-foreground" />
                  {ownerMode === 'existing' ? "Owner's Login Email" : 'Owner Email'} <span className="text-destructive">*</span>
                </Label>
                <Input
                  id="ph-owner-email"
                  type="email"
                  placeholder="owner@thehotel.com"
                  value={form.owner_email}
                  onChange={e => setForm(f => ({ ...f, owner_email: e.target.value }))}
                  required
                />
              </div>

              {/* Owner login */}
              {ownerMode === 'new' && (
              <div className="space-y-2">
                <Label className="flex items-center gap-1.5 text-sm font-medium">
                  <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
                  Owner Login
                </Label>
                <div className="grid grid-cols-2 gap-1 rounded-md border p-1 text-xs">
                  {([['password', 'Set password now'], ['invite', 'Email an invite']] as const).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setLoginMode(mode)}
                      className={'rounded px-2 py-1.5 font-medium transition-colors ' + (loginMode === mode ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted')}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {loginMode === 'password' ? (
                  <>
                    <div className="flex gap-2">
                      <Input
                        id="ph-password"
                        value={password}
                        onChange={e => setPassword(e.target.value)}
                        autoComplete="new-password"
                        className="font-mono"
                      />
                      <Button type="button" variant="outline" size="icon" title="Generate a new password" onClick={() => setPassword(generatePassword())}>
                        <RefreshCw className="h-4 w-4" />
                      </Button>
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      No email is sent. You'll get the login details to share with the hotel.
                    </p>
                  </>
                ) : (
                  <p className="text-[11px] text-muted-foreground">
                    Supabase emails a "Set your password" link to the owner.
                  </p>
                )}
              </div>
              )}

              {/* Plan */}
              <div className="space-y-1.5">
                <Label className="flex items-center gap-1.5 text-sm font-medium">
                  <CreditCard className="h-3.5 w-3.5 text-muted-foreground" />
                  Subscription Plan
                </Label>
                <Select
                  value={form.plan_name}
                  onValueChange={v => setForm(f => ({ ...f, plan_name: v }))}
                >
                  <SelectTrigger id="ph-plan">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PLAN_OPTIONS.map(p => (
                      <SelectItem key={p.value} value={p.value}>
                        <span className={p.color + ' font-semibold'}>{p.label}</span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Property type */}
              <div className="space-y-1.5">
                <Label className="text-sm font-medium">Property Type</Label>
                <select
                  className="w-full h-10 rounded-md border border-input bg-background px-3 text-sm"
                  value={form.chain_id || ''}
                  onChange={e => {
                    const chainId = e.target.value || undefined;
                    setForm(f => {
                      const admin = chains.find(c => c.id === chainId)?.admins?.[0];
                      // A chain that already has an owner: add the hotel to that login.
                      if (admin) {
                        setOwnerMode('existing');
                        return { ...f, chain_id: chainId, owner_email: admin.email };
                      }
                      return { ...f, chain_id: chainId };
                    });
                  }}
                >
                  <option value="">Single property (independent hotel)</option>
                  {chains.map(c => <option key={c.id} value={c.id}>Part of chain: {c.name}</option>)}
                </select>
              </div>

              <DialogFooter className="pt-2">
                <Button type="button" variant="outline" onClick={handleClose} disabled={mutation.isPending}>
                  Cancel
                </Button>
                <Button type="submit" disabled={mutation.isPending} className="gap-2">
                  {mutation.isPending ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Provisioning...
                    </>
                  ) : (
                    <>
                      <Send className="h-4 w-4" />
                      {ownerMode === 'existing' ? 'Add to Owner' : loginMode === 'password' ? 'Create Hotel' : 'Create & Send Invite'}
                    </>
                  )}
                </Button>
              </DialogFooter>
            </form>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

export default ProvisionHotelDialog;
