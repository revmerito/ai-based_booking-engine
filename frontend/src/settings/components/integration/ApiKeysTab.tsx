import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Plus, Trash2, Copy, Key, Loader2, Power, PowerOff } from 'lucide-react';
import { useState } from 'react';
import { API_BASE_URL } from '@/core/api/client';

const partnerUrl = new URL(`${API_BASE_URL}/partner`, window.location.origin).href;
const EXAMPLES = [
    { label: 'Your room types', code: `curl "${partnerUrl}/rooms" -H "X-API-Key: YOUR_KEY"` },
    { label: 'Free rooms and prices for a stay', code: `curl "${partnerUrl}/availability?check_in=YYYY-MM-DD&check_out=YYYY-MM-DD&adults=2" -H "X-API-Key: YOUR_KEY"` },
];

interface ApiKey {
    id: string;
    name: string;
    key_prefix: string;
    is_active: boolean;
    request_count: number;
    created_at: string;
    last_used_at?: string | null;
}

interface CreatedKey {
    secret_key: string;
}

interface ApiKeysTabProps {
    apiKeys: ApiKey[];
    onCreateKey: (name: string) => Promise<CreatedKey | void>;
    onDeleteKey: (id: string) => Promise<void>;
    onToggleKey: (id: string) => Promise<void>;
    copyToClipboard: (text: string) => void;
}

export const ApiKeysTab = ({ apiKeys, onCreateKey, onDeleteKey, onToggleKey, copyToClipboard }: ApiKeysTabProps) => {
    const [showNewKeyDialog, setShowNewKeyDialog] = useState(false);
    const [newKeyName, setNewKeyName] = useState('');
    const [createdKey, setCreatedKey] = useState<CreatedKey | null>(null);
    const [isCreating, setIsCreating] = useState(false);

    const handleCreate = async () => {
        if (!newKeyName.trim()) return;
        setIsCreating(true);
        try {
            const data = await onCreateKey(newKeyName);
            if (data) setCreatedKey(data);
            setNewKeyName('');
            setShowNewKeyDialog(false);
        } finally {
            setIsCreating(false);
        }
    };

    return (
        <Card>
            <CardHeader>
                <div className="flex items-center justify-between">
                    <div>
                        <CardTitle>API Keys</CardTitle>
                        <CardDescription>
                            Let your own website or software read your rooms, prices and availability
                        </CardDescription>
                    </div>
                    <Button onClick={() => setShowNewKeyDialog(true)}>
                        <Plus className="w-4 h-4 mr-2" />
                        Create API Key
                    </Button>
                </div>
            </CardHeader>
            <CardContent>
                {createdKey && (
                    <Alert className="mb-4 border-green-500 bg-green-50">
                        <AlertDescription>
                            <div className="space-y-2">
                                <p className="font-semibold text-green-800">⚠️ Save this key now! It won't be shown again.</p>
                                <div className="flex items-center gap-2">
                                    <code className="flex-1 p-2 bg-background rounded border font-mono text-sm overflow-x-auto">
                                        {createdKey.secret_key}
                                    </code>
                                    <Button
                                        size="sm"
                                        onClick={() => copyToClipboard(createdKey.secret_key)}
                                    >
                                        <Copy className="w-4 h-4" />
                                    </Button>
                                </div>
                                <Button
                                    size="sm"
                                    variant="outline"
                                    onClick={() => setCreatedKey(null)}
                                >
                                    I've saved it
                                </Button>
                            </div>
                        </AlertDescription>
                    </Alert>
                )}

                {showNewKeyDialog && (
                    <div className="mb-4 p-4 border rounded-lg space-y-4 bg-muted/30">
                        <div>
                            <Label>Key Name</Label>
                            <Input
                                placeholder="e.g., Main Website, Mobile App"
                                value={newKeyName}
                                onChange={(e) => setNewKeyName(e.target.value)}
                            />
                        </div>
                        <div className="flex gap-2">
                            <Button onClick={handleCreate} disabled={isCreating}>
                                {isCreating ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                                Create
                            </Button>
                            <Button variant="outline" onClick={() => setShowNewKeyDialog(false)}>
                                Cancel
                            </Button>
                        </div>
                    </div>
                )}

                <div className="space-y-2">
                    {apiKeys.length === 0 ? (
                        <p className="text-muted-foreground text-center py-8">
                            No API keys yet. Create one to get started.
                        </p>
                    ) : (
                        apiKeys.map((key) => (
                            <div
                                key={key.id}
                                className="flex items-center justify-between p-4 border rounded-lg hover:bg-muted/10 transition-colors"
                            >
                                <div className="flex-1">
                                    <div className="flex items-center gap-2">
                                        <p className="font-medium">{key.name}</p>
                                        <Badge variant={key.is_active ? 'default' : 'secondary'}>
                                            {key.is_active ? 'Active' : 'Inactive'}
                                        </Badge>
                                    </div>
                                    <p className="text-sm text-muted-foreground font-mono mt-1">
                                        {key.key_prefix}
                                    </p>
                                    <p className="text-xs text-muted-foreground mt-1">
                                        Created: {new Date(key.created_at).toLocaleDateString('en-GB')} •
                                        Used: {key.request_count} times
                                        {key.last_used_at ? ` • Last used: ${new Date(key.last_used_at).toLocaleDateString('en-GB')}` : ''}
                                    </p>
                                </div>
                                <div className="flex items-center gap-1">
                                    {/* Disable is the reversible alternative to deleting a key —
                                        revoke access now, re-enable later without re-issuing it. */}
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        onClick={() => onToggleKey(key.id)}
                                        title={key.is_active ? 'Disable this key' : 'Enable this key'}
                                    >
                                        {key.is_active
                                            ? <PowerOff className="w-4 h-4 text-amber-600" />
                                            : <Power className="w-4 h-4 text-emerald-600" />}
                                    </Button>
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        onClick={() => onDeleteKey(key.id)}
                                    >
                                        <Trash2 className="w-4 h-4 text-destructive" />
                                    </Button>
                                </div>
                            </div>
                        ))
                    )}
                </div>

                <div className="mt-6 pt-6 border-t space-y-4">
                    <div>
                        <p className="text-sm font-semibold">How to use a key</p>
                        <p className="text-xs text-muted-foreground mt-1">
                            Give these to your developer. Keep the key on your server, never in a web page. Keys can only read;
                            they cannot make or change bookings.
                        </p>
                    </div>
                    {EXAMPLES.map(({ label, code }) => (
                        <div key={label}>
                            <Label className="mb-2 block text-xs">{label}</Label>
                            <div className="flex items-start gap-2">
                                <pre className="flex-1 min-w-0 p-3 bg-muted rounded-lg overflow-x-auto text-xs font-mono">{code}</pre>
                                <Button size="sm" variant="outline" aria-label={`Copy: ${label}`} onClick={() => copyToClipboard(code)}>
                                    <Copy className="w-4 h-4" />
                                </Button>
                            </div>
                        </div>
                    ))}
                </div>
            </CardContent>
        </Card>
    );
};
