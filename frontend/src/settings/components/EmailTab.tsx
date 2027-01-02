import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Save, Loader2, Mail, Palette, Send, ShieldCheck, MessageSquare } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { TabsContent } from '@/components/ui/tabs';
import { useToast } from '@/core/hooks/use-toast';
import { apiClient } from '@/core/api/client';
import { previewBookingEmail } from '@/core/api/publicBooking';
import { useHotelPath } from '@/core/lib/hotelPath';
import { CcEmailsField } from './CcEmailsField';


/**
 * Email settings — HOTELIER-FACING.
 *
 * Multi-tenant security: this tab is intentionally limited to display
 * and template concerns. All provider credentials (SMTP password,
 * Brevo API key, SMTP host/port/username) are configured by the
 * super-admin in their dashboard and are NOT shown here. Sending
 * credentials would be a credential leak — any hotelier who leaves
 * the platform would have to rotate every shared SMTP/Brevo key.
 *
 * Hoteliers control: sender display name, reply-to, CC list, custom
 * booking email template, signature.
 */
export function EmailTab({ formData, handleUpdate, handleSave, isSaving, hotel }: any) {
    const { toast } = useToast();
    const [isTesting, setIsTesting] = useState(false);
    const [testEmail, setTestEmail] = useState('');
    const { to } = useHotelPath();
    const [event, setEvent] = useState<'booking_confirmed' | 'booking_cancelled'>('booking_confirmed');
    const [staff, setStaff] = useState(false);
    const [preview, setPreview] = useState({ subject: '', html: '', failed: false });

    const handleTestConnection = async () => {
        if (!testEmail) {
            toast({
                title: "Email Required",
                description: "Please enter an email address to send the test email to.",
                variant: "destructive"
            });
            return;
        }

        setIsTesting(true);
        try {
            await apiClient.post(`/hotels/${hotel.id}/test-email-connection`, {
                settings: formData.settings,
                test_email: testEmail
            });
            toast({
                title: "Test Successful!",
                description: "A test email has been sent successfully. Please check your inbox.",
            });
        } catch (error: any) {
            toast({
                title: "Test Failed",
                description: error.message || "Failed to send test email. Please contact your platform admin to verify provider credentials.",
                variant: "destructive"
            });
        } finally {
            setIsTesting(false);
        }
    };

    const settings = formData.settings;
    const confirmedTemplate = settings.email_template_booking_confirmed || settings.email_template || '';
    const message = (event === 'booking_confirmed' ? settings.email_message_confirmed : settings.email_message_cancelled) || '';
    const template = (event === 'booking_confirmed' ? confirmedTemplate : settings.email_template_booking_cancelled) || '';
    const signature = settings.email_signature || '';
    const slug = hotel?.slug;

    useEffect(() => {
        if (!slug) return;
        let current = true;
        // Wait for a pause in typing before asking for a new preview.
        const timer = setTimeout(() => {
            previewBookingEmail(slug, { event, staff, message, signature, template })
                .then((result) => { if (current) setPreview({ ...result, failed: false }); })
                .catch(() => { if (current) setPreview({ subject: '', html: '', failed: true }); });
        }, 500);
        return () => { current = false; clearTimeout(timer); };
    }, [slug, event, staff, message, signature, template]);

    const saveButton = (
        <div className="flex justify-end">
            <Button onClick={handleSave} disabled={isSaving} className="gap-2">
                {isSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                Save Email Settings
            </Button>
        </div>
    );

    return (
        <TabsContent value="email" className="space-y-6 mt-0">
            {/* WHO SENDS AND RECEIVES */}
            <Card>
                <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                        <Mail className="h-5 w-5 text-primary" />
                        Sender & CC
                    </CardTitle>
                    <CardDescription>Who booking emails come from, and who at the hotel gets a copy.</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                    <CcEmailsField formData={formData} handleUpdate={handleUpdate} />
                    <div className="grid gap-4 md:grid-cols-2">
                        <div className="space-y-2">
                            <Label htmlFor="emailSenderName">Sender Name</Label>
                            <Input
                                id="emailSenderName"
                                placeholder={hotel?.name || 'e.g. Grand Plaza Reservations'}
                                value={settings.email_sender_name || ''}
                                onChange={(e) => handleUpdate('settings', 'email_sender_name', e.target.value)}
                            />
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor="emailReplyTo">Reply-To Email Address</Label>
                            <Input
                                id="emailReplyTo"
                                type="email"
                                placeholder={formData.contact?.email || 'reservations@yourhotel.com'}
                                value={settings.email_reply_to || ''}
                                onChange={(e) => handleUpdate('settings', 'email_reply_to', e.target.value)}
                            />
                            <p className="text-xs text-muted-foreground">
                                Guest replies come here. Empty means the hotel's contact email.
                            </p>
                        </div>
                    </div>
                    {saveButton}
                </CardContent>
            </Card>

            {/* DESIGN */}
            <Card>
                <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                        <Palette className="h-5 w-5 text-primary" />
                        Booking Email Design
                    </CardTitle>
                    <CardDescription>
                        Logo and colour come from{' '}
                        <Link className="text-primary underline" to={to('/settings/branding')}>Branding</Link>, address and phone from{' '}
                        <Link className="text-primary underline" to={to('/settings/hotel')}>Hotel Profile</Link>, and rules from{' '}
                        <Link className="text-primary underline" to={to('/settings/policies')}>Policies</Link>.
                    </CardDescription>
                </CardHeader>
                <CardContent className="grid gap-6 xl:grid-cols-2">
                    <div className="space-y-4">
                        <div className="space-y-2">
                            <Label htmlFor="emailMessageConfirmed">Message when a booking is confirmed</Label>
                            <Textarea
                                id="emailMessageConfirmed"
                                rows={3}
                                maxLength={1000}
                                placeholder="Dear {GUEST_NAME}, thank you for choosing {HOTEL_NAME}. We look forward to welcoming you."
                                value={settings.email_message_confirmed || ''}
                                onFocus={() => setEvent('booking_confirmed')}
                                onChange={(e) => handleUpdate('settings', 'email_message_confirmed', e.target.value)}
                            />
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor="emailMessageCancelled">Message when a booking is cancelled</Label>
                            <Textarea
                                id="emailMessageCancelled"
                                rows={3}
                                maxLength={1000}
                                placeholder="Dear {GUEST_NAME}, your booking at {HOTEL_NAME} has been cancelled."
                                value={settings.email_message_cancelled || ''}
                                onFocus={() => setEvent('booking_cancelled')}
                                onChange={(e) => handleUpdate('settings', 'email_message_cancelled', e.target.value)}
                            />
                            <p className="text-xs text-muted-foreground">
                                You can use {'{GUEST_NAME}'}, {'{HOTEL_NAME}'}, {'{CHECK_IN}'}, {'{CHECK_OUT}'} and {'{BOOKING_REFERENCE}'}. Empty uses our text.
                            </p>
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor="emailSignature">Signature</Label>
                            <Textarea
                                id="emailSignature"
                                rows={3}
                                placeholder={'Warm regards,\nThe Team at {HOTEL_NAME}'}
                                value={settings.email_signature || ''}
                                onChange={(e) => handleUpdate('settings', 'email_signature', e.target.value)}
                            />
                        </div>
                        <details className="rounded-lg border p-3" open={!!(confirmedTemplate || settings.email_template_booking_cancelled) || undefined}>
                            <summary className="cursor-pointer text-sm font-medium">Advanced: use your own HTML</summary>
                            <p className="mt-2 text-xs text-muted-foreground">
                                Your HTML replaces our whole design for guests. Keep these empty to use our design.
                                Extra tags: {'{ROOM_NAME}'}, {'{NIGHTS}'}, {'{TOTAL_AMOUNT}'}, {'{PAID_AMOUNT}'}, {'{BALANCE_AMOUNT}'}, {'{REFUND_AMOUNT}'}, {'{CURRENCY}'}, {'{LOGO_URL}'}, {'{HOTEL_PHONE}'}, {'{HOTEL_EMAIL}'}
                            </p>
                            <div className="mt-3 space-y-2">
                                <Label htmlFor="emailTemplateConfirmed">Booking confirmed (HTML)</Label>
                                <Textarea
                                    id="emailTemplateConfirmed"
                                    rows={5}
                                    className="font-mono text-xs"
                                    value={confirmedTemplate}
                                    onFocus={() => setEvent('booking_confirmed')}
                                    onChange={(e) => {
                                        handleUpdate('settings', 'email_template_booking_confirmed', e.target.value);
                                        // The older single template would come back when this one is emptied.
                                        handleUpdate('settings', 'email_template', '');
                                    }}
                                />
                            </div>
                            <div className="mt-3 space-y-2">
                                <Label htmlFor="emailTemplateCancelled">Booking cancelled (HTML)</Label>
                                <Textarea
                                    id="emailTemplateCancelled"
                                    rows={5}
                                    className="font-mono text-xs"
                                    value={settings.email_template_booking_cancelled || ''}
                                    onFocus={() => setEvent('booking_cancelled')}
                                    onChange={(e) => handleUpdate('settings', 'email_template_booking_cancelled', e.target.value)}
                                />
                            </div>
                        </details>
                        {saveButton}
                    </div>

                    <div className="space-y-3">
                        <div className="flex flex-wrap items-center gap-2">
                            {([['booking_confirmed', 'Confirmed'], ['booking_cancelled', 'Cancelled']] as const).map(([id, label]) => (
                                <Button key={id} type="button" size="sm" variant={event === id ? 'default' : 'outline'} aria-pressed={event === id} onClick={() => setEvent(id)}>{label}</Button>
                            ))}
                            <span className="mx-1 h-5 w-px bg-border" />
                            {([[false, 'Guest email'], [true, 'Hotel copy']] as const).map(([id, label]) => (
                                <Button key={label} type="button" size="sm" variant={staff === id ? 'secondary' : 'ghost'} aria-pressed={staff === id} onClick={() => setStaff(id)}>{label}</Button>
                            ))}
                        </div>
                        {preview.subject && <p className="truncate text-sm"><span className="text-muted-foreground">Subject:</span> {preview.subject}</p>}
                        {preview.html ? (
                            <iframe title="Booking email preview" sandbox="" srcDoc={preview.html} className="h-[640px] w-full rounded-lg border bg-white" />
                        ) : (
                            <div className="flex h-[240px] items-center justify-center rounded-lg border text-sm text-muted-foreground">
                                {preview.failed ? 'Preview is not available right now. Your emails are not affected.' : <Loader2 className="h-5 w-5 animate-spin" />}
                            </div>
                        )}
                        <p className="text-xs text-muted-foreground">Sample booking. Save Branding or Hotel Profile changes first to see them here.</p>
                    </div>
                </CardContent>
            </Card>

            {/* WHATSAPP TEMPLATES */}
            <Card>
                <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                        <MessageSquare className="h-5 w-5 text-primary" />
                        WhatsApp Templates
                    </CardTitle>
                    <CardDescription>
                        Set the template names of your pre-approved Meta WhatsApp templates for automated alerts.
                    </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                    <div className="grid gap-4 md:grid-cols-2">
                        <div className="space-y-2">
                            <Label htmlFor="waTemplateConfirmed">Booking Confirmation Template Name</Label>
                            <Input
                                id="waTemplateConfirmed"
                                placeholder="e.g. booking_confirmation_guest"
                                value={formData.settings.whatsapp_template_booking_confirmed || ''}
                                onChange={(e) => handleUpdate('settings', 'whatsapp_template_booking_confirmed', e.target.value)}
                            />
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor="waTemplateCancelled">Booking Cancellation Template Name</Label>
                            <Input
                                id="waTemplateCancelled"
                                placeholder="e.g. booking_cancellation_guest"
                                value={formData.settings.whatsapp_template_booking_cancelled || ''}
                                onChange={(e) => handleUpdate('settings', 'whatsapp_template_booking_cancelled', e.target.value)}
                            />
                        </div>
                    </div>
                    <div className="flex justify-end mt-4">
                        <Button onClick={handleSave} disabled={isSaving} className="gap-2">
                            {isSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                            Save WhatsApp Settings
                        </Button>
                    </div>
                </CardContent>
            </Card>

            {/* TEST CONNECTION */}
            <Card>
                <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                        <Send className="h-5 w-5 text-primary" />
                        Test Your Configuration
                    </CardTitle>
                    <CardDescription>
                        Sends your saved booking email with a sample booking, so you can see it in a real inbox.
                    </CardDescription>
                </CardHeader>
                <CardContent>
                    <div className="flex gap-4 items-end">
                        <div className="space-y-2 flex-1 max-w-sm">
                            <Label htmlFor="testEmail">Send Test Email To</Label>
                            <Input
                                id="testEmail"
                                type="email"
                                placeholder="your-email@example.com"
                                value={testEmail}
                                onChange={(e) => setTestEmail(e.target.value)}
                            />
                        </div>
                        <Button onClick={handleTestConnection} disabled={isTesting} variant="outline" className="gap-2">
                            {isTesting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                            Send Test Email
                        </Button>
                    </div>
                </CardContent>
            </Card>

            {/* PROVIDER STATUS — read-only */}
            <Card className="border-emerald-100 bg-emerald-50/30">
                <CardHeader>
                    <CardTitle className="flex items-center gap-2 text-emerald-950">
                        <ShieldCheck className="h-5 w-5 text-emerald-600" />
                        Email Provider Status
                    </CardTitle>
                    <CardDescription>
                        For security reasons, email provider credentials (SMTP, Brevo) are managed
                        centrally by your platform admin. Contact them if you need changes.
                    </CardDescription>
                </CardHeader>
                <CardContent>
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
                        <ProviderStatus
                            label="Brevo"
                            isOn={!!hotel?.settings?.has_brevo_key}
                        />
                        <ProviderStatus
                            label="SMTP"
                            isOn={!!hotel?.settings?.has_smtp_config}
                        />
                        <ProviderStatus
                            label="Custom SMTP Password"
                            isOn={!!hotel?.settings?.has_smtp_password}
                        />
                    </div>
                </CardContent>
            </Card>
        </TabsContent>
    );
}

function ProviderStatus({ label, isOn }: { label: string; isOn: boolean }) {
    return (
        <div className={`p-3 rounded-xl border ${isOn ? 'border-emerald-200 bg-emerald-50' : 'border-slate-200 bg-slate-50'}`}>
            <p className="text-xs font-bold text-slate-600 uppercase tracking-wider">{label}</p>
            <p className={`text-sm mt-1 font-medium ${isOn ? 'text-emerald-700' : 'text-slate-500'}`}>
                {isOn ? '✓ Configured' : '— Not set'}
            </p>
        </div>
    );
}
