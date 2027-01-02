import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

/** The entries of a comma-separated list that are not email addresses. */
export const badEmails = (list?: string) =>
    (list || '').split(/[,;\n]/).map((email) => email.trim()).filter((email) => email && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email));

/** Who at the hotel gets a copy of booking emails. Used on Notifications and on Email & WhatsApp. */
export function CcEmailsField({ formData, handleUpdate }: {
    formData: { contact?: { email?: string }; settings: { email_cc_list?: string } };
    handleUpdate: (section: string, field: string, value: string) => void;
}) {
    const wrong = badEmails(formData.settings.email_cc_list);
    const main = formData.contact?.email;
    return (
        <div className="space-y-2">
            <Label htmlFor="emailCcList">CC: also send booking emails to</Label>
            <Input
                id="emailCcList"
                placeholder="manager@hotel.com, frontdesk@hotel.com"
                value={formData.settings.email_cc_list || ''}
                onChange={(e) => handleUpdate('settings', 'email_cc_list', e.target.value)}
                aria-invalid={wrong.length > 0}
            />
            {wrong.length > 0 && <p className="text-xs text-destructive">Not a correct email: {wrong.join(', ')}</p>}
            <p className="text-xs text-muted-foreground">
                {main
                    ? <>The hotel copy always goes to <span className="font-medium text-foreground">{main}</span> (Hotel Profile). </>
                    : 'No hotel email is set in Hotel Profile yet, so only these addresses get the hotel copy. '}
                Separate more addresses with a comma. Each one gets its own email, so guests never see staff addresses.
            </p>
        </div>
    );
}
