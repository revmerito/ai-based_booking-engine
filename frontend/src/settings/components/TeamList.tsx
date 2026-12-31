import { useState, useEffect } from 'react';
import { Users, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogTrigger } from '@/components/ui/dialog';
import { useToast } from '@/core/hooks/use-toast';
import { useAuth } from '@/core/contexts/AuthContext';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { apiClient } from '@/core/api/client';

export function TeamList() {
  const { user: me } = useAuth();
  const [users, setUsers] = useState<any[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toStop, setToStop] = useState<any | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  
  const [isAddUserOpen, setIsAddUserOpen] = useState(false);
  const [addUserName, setAddUserName] = useState('');
  const [addUserEmail, setAddUserEmail] = useState('');
  const [addUserPassword, setAddUserPassword] = useState('');
  const [addUserRole, setAddUserRole] = useState('STAFF');
  const [isAdding, setIsAdding] = useState(false);
  const { toast } = useToast();

  const fetchUsers = async () => {
    try {
      const data = await apiClient.get<any[]>('/users');
      setUsers(data);
      setLoadFailed(false);
    } catch (error) {
      console.error('Failed to fetch team:', error);
      setLoadFailed(true);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchUsers();
  }, []);

  const updateMember = async (id: string, change: { role?: string; is_active?: boolean }) => {
    setBusyId(id);
    try {
      const updated = await apiClient.patch<any>(`/users/${id}`, change);
      setUsers(prev => prev.map(u => (u.id === id ? updated : u)));
      toast({ title: 'Team member updated' });
    } catch (error: any) {
      toast({ title: 'Not updated', description: error?.message || 'An error occurred', variant: 'destructive' });
    } finally {
      setBusyId(null);
    }
  };

  const canChange = (u: any) =>
    (me?.role === 'OWNER' || me?.role === 'MANAGER') && u.id !== me?.id && (u.role === 'MANAGER' || u.role === 'STAFF');

  const handleAddUser = async () => {
    if (!addUserName || !addUserEmail || !addUserPassword) {
      toast({ title: 'Missing fields', description: 'Please fill out all fields.', variant: 'destructive' });
      return;
    }
    if (addUserPassword.length < 8) {
      toast({ title: 'Password too short', description: 'Please use at least 8 characters.', variant: 'destructive' });
      return;
    }
    try {
      setIsAdding(true);
      await apiClient.post('/users', {
        name: addUserName,
        email: addUserEmail,
        password: addUserPassword,
        role: addUserRole
      });
      toast({ title: 'User Added', description: 'Team member has been successfully added.' });
      setIsAddUserOpen(false);
      setAddUserName('');
      setAddUserEmail('');
      setAddUserPassword('');
      setAddUserRole('STAFF');
      fetchUsers();
    } catch (error: any) {
      toast({ title: 'Failed to add user', description: error.message || 'An error occurred', variant: 'destructive' });
    } finally {
      setIsAdding(false);
    }
  };

  if (isLoading) return <div className="text-sm text-muted-foreground">Loading team...</div>;
  if (loadFailed) return <div className="text-sm text-muted-foreground">Could not load your team. Please refresh the page.</div>;

  return (
    <div className="space-y-4">
      {users.map(u => (
        <div key={u.id} className="flex flex-wrap items-center justify-between gap-3 p-4 border rounded-lg">
          <div className="flex items-center gap-4">
            <div className="h-10 w-10 rounded-full bg-primary/10 flex items-center justify-center">
              <span className="text-sm font-medium text-primary">
                {u.name?.split(' ').map((n: string) => n[0]).join('').substring(0, 2).toUpperCase()}
              </span>
            </div>
            <div>
              <p className="font-medium">{u.name}</p>
              <p className="text-sm text-muted-foreground">{u.email}</p>
            </div>
          </div>
          {canChange(u) ? (
            <div className="flex items-center gap-2">
              {u.is_active === false ? (
                <span className="text-sm text-muted-foreground">No access</span>
              ) : (
                <Select value={u.role} onValueChange={(role) => updateMember(u.id, { role })} disabled={busyId === u.id}>
                  <SelectTrigger className="h-9 w-32" aria-label={`Role of ${u.name}`}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="STAFF">Staff</SelectItem>
                    <SelectItem value="MANAGER">Manager</SelectItem>
                  </SelectContent>
                </Select>
              )}
              <Button
                variant="outline"
                size="sm"
                disabled={busyId === u.id}
                onClick={() => (u.is_active === false ? updateMember(u.id, { is_active: true }) : setToStop(u))}
              >
                {u.is_active === false ? 'Give access' : 'Stop access'}
              </Button>
            </div>
          ) : (
          <div className="text-sm font-medium text-primary">
            {u.role === 'SUPER_ADMIN' ? 'Super Admin' : u.role === 'OWNER' ? 'Owner' : u.role === 'MANAGER' ? 'Manager' : u.role === 'STAFF' ? 'Staff' : u.role}
          </div>
          )}
        </div>
      ))}
      
      <Dialog open={isAddUserOpen} onOpenChange={setIsAddUserOpen}>
        <DialogTrigger asChild>
          <Button variant="outline" className="w-full gap-2">
            <Users className="h-4 w-4" />
            Add Team Member
          </Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add Team Member</DialogTitle>
            <DialogDescription>Create a new account for your staff or manager.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label>Name</Label>
              <Input value={addUserName} onChange={(e) => setAddUserName(e.target.value)} placeholder="e.g. John Doe" />
            </div>
            <div className="space-y-2">
              <Label>Email</Label>
              <Input type="email" value={addUserEmail} onChange={(e) => setAddUserEmail(e.target.value)} placeholder="e.g. frontdesk@hotel.com" />
            </div>
            <div className="space-y-2">
              <Label>Temporary Password</Label>
              <Input type="password" value={addUserPassword} onChange={(e) => setAddUserPassword(e.target.value)} placeholder="At least 8 characters" />
            </div>
            <div className="space-y-2">
              <Label>Role</Label>
              <Select value={addUserRole} onValueChange={setAddUserRole}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="STAFF">Staff (Front Desk)</SelectItem>
                  <SelectItem value="MANAGER">Manager</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsAddUserOpen(false)} disabled={isAdding}>Cancel</Button>
            <Button onClick={handleAddUser} disabled={isAdding}>
              {isAdding && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Add User
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={!!toStop}
        title={`Stop access for ${toStop?.name}?`}
        description="They can no longer open this dashboard. You can give access back any time."
        action="Stop access"
        onCancel={() => setToStop(null)}
        onConfirm={() => { void updateMember(toStop.id, { is_active: false }); setToStop(null); }}
      />
    </div>
  );
}
