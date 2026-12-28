import { useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';

interface PolicyConsentProps {
    settings?: { terms_conditions?: string; privacy_policy?: string };
}

/** Consent line that opens the hotel's own policies; hidden when it has none. */
export function PolicyConsent({ settings }: PolicyConsentProps) {
    const [open, setOpen] = useState<{ label: string; text: string } | null>(null);
    const policies = [
        { label: 'Terms', text: settings?.terms_conditions?.trim() },
        { label: 'Privacy Policy', text: settings?.privacy_policy?.trim() },
    ].filter((p): p is { label: string; text: string } => !!p.text);
    if (policies.length === 0) return null;

    return (
        <>
            <p className="text-xs text-slate-500 max-w-xs mx-auto leading-relaxed">
                By proceeding, you agree to our{' '}
                {policies.map((policy, i) => (
                    <span key={policy.label}>
                        {i > 0 && ' and '}
                        {/^https?:\/\//i.test(policy.text)
                            ? <a href={policy.text} target="_blank" rel="noopener noreferrer" className="text-primary underline">{policy.label}</a>
                            : <button type="button" className="text-primary underline" onClick={() => setOpen(policy)}>{policy.label}</button>}
                    </span>
                ))}.
            </p>
            <Dialog open={!!open} onOpenChange={value => { if (!value) setOpen(null); }}>
                <DialogContent className="max-h-[80vh] overflow-y-auto">
                    <DialogHeader><DialogTitle>{open?.label}</DialogTitle></DialogHeader>
                    <p className="whitespace-pre-wrap text-sm text-slate-600">{open?.text}</p>
                </DialogContent>
            </Dialog>
        </>
    );
}
