import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { requestGuestCode, verifyGuestCode } from '@/core/api/publicBooking';

interface EmailCodeFormProps {
    hotelId: string;
    email: string;
    /** Called once the email is proven; the caller then loads the guest's rewards. */
    onVerified: () => void | Promise<void>;
    onCancel?: () => void;
}

/** Emails the guest a 6-digit code and checks it. Sends the first code on mount. */
export function EmailCodeForm({ hotelId, email, onVerified, onCancel }: EmailCodeFormProps) {
    const [code, setCode] = useState('');
    const [busy, setBusy] = useState<'send' | 'verify' | null>(null);
    const [note, setNote] = useState<{ error: boolean; text: string } | null>(null);
    const sentTo = useRef('');

    const send = async () => {
        setBusy('send');
        setNote(null);
        try {
            await requestGuestCode(hotelId, email);
            setNote({ error: false, text: `We emailed a 6-digit code to ${email}.` });
        } catch (err) {
            setNote({ error: true, text: (err as Error)?.message || 'Could not send the code. Please try again in a minute.' });
        } finally {
            setBusy(null);
        }
    };

    useEffect(() => {
        const target = `${hotelId}|${email}`;
        if (sentTo.current === target) return;
        sentTo.current = target;
        setCode('');
        void send();
    }, [hotelId, email]); // eslint-disable-line react-hooks/exhaustive-deps

    const verify = async () => {
        if (code.length !== 6 || busy) return;
        setBusy('verify');
        setNote(null);
        try {
            await verifyGuestCode(hotelId, email, code);
            await onVerified();
        } catch (err) {
            setNote({ error: true, text: (err as Error)?.message || 'The code is invalid or expired.' });
        } finally {
            setBusy(null);
        }
    };

    return (
        <div className="w-full space-y-2">
            <div className="flex gap-2">
                <input
                    aria-label="Verification code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    placeholder="6-digit code"
                    value={code}
                    onChange={e => setCode(e.target.value.replace(/\D/g, ''))}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void verify(); } }}
                    className="h-10 min-w-0 flex-1 px-4 rounded-xl border border-slate-200 bg-white text-sm focus:outline-none focus:border-amber-500 font-semibold tracking-widest"
                />
                <Button type="button" size="sm" className="h-10 rounded-xl px-5 font-bold text-white shrink-0 bg-amber-500 hover:bg-amber-600"
                    onClick={verify} disabled={code.length !== 6 || busy !== null}>
                    {busy === 'verify' ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Verify'}
                </Button>
            </div>
            {note && <p role="status" className={`text-xs font-medium ${note.error ? 'text-red-600' : 'text-slate-500'}`}>{note.text}</p>}
            <div className="flex gap-4 text-xs font-bold text-slate-500">
                <button type="button" className="hover:text-slate-800 disabled:opacity-50" onClick={send} disabled={busy !== null}>
                    {busy === 'send' ? 'Sending…' : 'Resend code'}
                </button>
                {onCancel && <button type="button" className="hover:text-slate-800" onClick={onCancel}>Change email</button>}
            </div>
        </div>
    );
}
