import { useState, useEffect } from 'react';
import { formatMoney } from '@/core/utils/money';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { format } from 'date-fns';
import { Loader2, ArrowRight, User, Mail, ShieldAlert, CheckCircle, HelpCircle, XCircle, ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { publicGet, cancelBooking, EmailVerificationRequired, requestGuestCode, verifyGuestCode } from '@/core/api/publicBooking';
import { useToast } from '@/components/ui/use-toast';
import { BookingStepper } from '@/guest_booking/components/public/BookingStepper';
import { cn } from '@/core/lib/utils';

interface LookupForm {
    bookingNumber: string;
    email: string;
}

interface BookingCancelDetails {
    booking_number: string;
    guest_name: string;
    check_in: string;
    check_out: string;
    rooms: Array<{ room_type_name: string; total_price: number; cancellation_policy: string }>;
    total_amount: number;
    paid_amount: number;
    cancellation_policy: string;
    is_refundable: boolean;
    cancellation_hours: number | null;
    potential_fee: number;
    potential_refund: number;
    refund_status: string;
    status: string;
    cancellation_mode: 'instant' | 'request' | 'disabled';
}

export default function BookingCancel() {
    const { hotelSlug } = useParams();
    const navigate = useNavigate();
    const { toast } = useToast();
    
    const [hotel, setHotel] = useState<any>(null);
    const [loadingHotel, setLoadingHotel] = useState(true);
    const [bookingDetails, setBookingDetails] = useState<BookingCancelDetails | null>(null);
    const [loadingDetails, setLoadingDetails] = useState(false);
    const [isCancelling, setIsCancelling] = useState(false);
    const [cancelSuccess, setCancelSuccess] = useState(false);
    const [cancelResult, setCancelResult] = useState<any>(null);
    // Email proof is required when cancelling from a different browser than the one that booked.
    const [needsVerification, setNeedsVerification] = useState(false);
    const [verificationCode, setVerificationCode] = useState('');
    const [isSendingCode, setIsSendingCode] = useState(false);
    const [isVerifyingCode, setIsVerifyingCode] = useState(false);

    const { register, handleSubmit, getValues, formState: { errors } } = useForm<LookupForm>();

    useEffect(() => {
        if (hotelSlug) {
            setLoadingHotel(true);
            publicGet<any>(`/hotels/${hotelSlug}`)
                .then(res => {
                    setHotel(res);
                })
                .catch(err => {
                    console.error("Failed to load hotel details", err);
                })
                .finally(() => {
                    setLoadingHotel(false);
                });
        }
    }, [hotelSlug]);

    const handleLookup = async (data: LookupForm) => {
        setLoadingDetails(true);
        setBookingDetails(null);
        try {
            const res = await cancelBooking<BookingCancelDetails>(false, {
                booking_number: data.bookingNumber.trim().toUpperCase(),
                email: data.email.trim().toLowerCase()
            });
            setBookingDetails(res);
            setNeedsVerification(false);
        } catch (error: any) {
            if (error instanceof EmailVerificationRequired) {
                setNeedsVerification(true);
                await sendVerificationCode();
                return;
            }
            console.error(error);
            toast({
                variant: "destructive",
                title: "Booking Not Found",
                description: error?.message || "Please verify your Booking Reference and Email.",
            });
        } finally {
            setLoadingDetails(false);
        }
    };

    const sendVerificationCode = async () => {
        const email = getValues("email")?.trim().toLowerCase();
        if (!hotel?.id || !email) return;
        setIsSendingCode(true);
        try {
            await requestGuestCode(hotel.id, email);
            toast({ title: "Verification Code Sent", description: `We emailed a 6-digit code to ${email}.` });
        } catch (error: any) {
            toast({ variant: "destructive", title: "Could Not Send Code", description: error?.message || "Please try again in a minute." });
        } finally {
            setIsSendingCode(false);
        }
    };

    const handleVerifyCode = async () => {
        const email = getValues("email")?.trim().toLowerCase();
        if (!hotel?.id || !email || verificationCode.length !== 6) return;
        setIsVerifyingCode(true);
        try {
            await verifyGuestCode(hotel.id, email, verificationCode);
            setVerificationCode('');
            await handleLookup(getValues());
        } catch (error: any) {
            toast({ variant: "destructive", title: "Verification Failed", description: error?.message || "The code is invalid or expired." });
        } finally {
            setIsVerifyingCode(false);
        }
    };

    const handleConfirmCancellation = async () => {
        if (!bookingDetails) return;
        setIsCancelling(true);
        try {
            const email = getValues("email");

            const res = await cancelBooking(true, {
                booking_number: bookingDetails.booking_number,
                email: email.trim().toLowerCase()
            });
            setCancelResult(res);
            setCancelSuccess(true);
            toast({
                title: bookingDetails.cancellation_mode === 'request' ? "Cancellation Requested" : "Booking Cancelled",
                description: bookingDetails.cancellation_mode === 'request'
                    ? "Your cancellation request has been submitted for approval."
                    : "Your booking has been cancelled successfully.",
            });
        } catch (error: any) {
            if (error instanceof EmailVerificationRequired) {
                setBookingDetails(null);
                setNeedsVerification(true);
                await sendVerificationCode();
                return;
            }
            toast({
                variant: "destructive",
                title: "Cancellation Failed",
                description: error?.message || "Failed to cancel booking. Please contact hotel staff.",
            });
        } finally {
            setIsCancelling(false);
        }
    };

    const formatCurrency = (amount: number) => {
        return formatMoney(amount, hotel?.settings?.currency, 0);
    };

    const themeColor = hotel?.primary_color || '#d11026';

    // "2026-12-23" → "Wed, 23 Dec 2026" (date-only strings, no timezone shift)
    const formatStayDate = (value: string) => {
        const d = new Date(`${value}T00:00:00`);
        return isNaN(d.getTime()) ? value : format(d, 'EEE, d MMM yyyy');
    };

    const statusLabel = (status?: string) => {
        const s = (status || '').toLowerCase();
        if (s === 'cancel_requested') return 'Cancellation requested';
        if (s === 'pending') return 'Pending';
        if (s === 'checked_in') return 'Checked in';
        return 'Confirmed';
    };

    if (loadingHotel) {
        return (
            <div className="min-h-screen flex flex-col items-center justify-center bg-slate-50 gap-4">
                <Loader2 className="h-8 w-8 animate-spin text-indigo-600" />
                <p className="text-slate-500 font-medium">Loading cancellation portal...</p>
            </div>
        );
    }

    return (
        <div className="min-h-screen bg-slate-50 pb-20 selection:bg-indigo-500/10">
            {/* Header / Brand block */}
            <div className="w-full bg-white border-b border-slate-100 py-6 px-6 shadow-sm flex items-center justify-between">
                <div className="flex items-center gap-3">
                    {hotel?.logo_url ? (
                        <img src={hotel.logo_url} alt="" className="h-10 object-contain" />
                    ) : (
                        <div className="w-10 h-10 rounded-xl flex items-center justify-center text-white font-bold" style={{ backgroundColor: themeColor }}>
                            {(hotel?.name || 'H').trim().charAt(0).toUpperCase()}
                        </div>
                    )}
                    <span className="font-bold text-slate-800 text-lg">{hotel?.name || ''}</span>
                </div>
                <Link to={`/book/${hotelSlug}`}>
                    <Button variant="ghost" size="sm" className="rounded-full text-slate-500 gap-1">
                        <ArrowLeft className="w-4 h-4" /> Return to Rooms
                    </Button>
                </Link>
            </div>

            <div className="max-w-3xl mx-auto px-4 mt-12">
                <div className="mb-10 text-center">
                    <div className="inline-flex items-center gap-1.5 px-3.5 py-1 rounded-full bg-red-50 text-red-600 text-xs font-bold border border-red-100 mb-3">
                        <ShieldAlert className="w-3.5 h-3.5" /> Cancellation Portal
                    </div>
                    <h1 className="text-3xl font-black text-slate-900 tracking-tight mb-2">Cancel Your Reservation</h1>
                    <p className="text-slate-500 font-medium">Enter details below to check policies and confirm cancellation.</p>
                </div>

                {!cancelSuccess ? (
                    <div className="space-y-8">
                        {/* Lookup Form */}
                        <form id="lookup-form-data" onSubmit={handleSubmit(handleLookup)} className="bg-white rounded-[2rem] p-8 border border-slate-100 shadow-xl shadow-slate-200/40 space-y-6">
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                                <div className="space-y-2">
                                    <Label htmlFor="bookingNumber" className="text-[10px] uppercase tracking-widest text-slate-400 font-black">Booking Reference</Label>
                                    <Input
                                        id="bookingNumber"
                                        placeholder="e.g. BK20260523ABC"
                                        className="h-12 rounded-xl bg-slate-50 border-transparent focus:border-indigo-600 focus:bg-white transition-all font-bold tracking-widest"
                                        {...register('bookingNumber', { required: 'Booking number is required' })}
                                    />
                                    {errors.bookingNumber && <span className="text-xs text-red-500 font-semibold">{errors.bookingNumber.message}</span>}
                                </div>
                                <div className="space-y-2">
                                    <Label htmlFor="email" className="text-[10px] uppercase tracking-widest text-slate-400 font-black">Guest Email Address</Label>
                                    <Input
                                        id="email"
                                        type="email"
                                        name="email"
                                        placeholder="john@example.com"
                                        className="h-12 rounded-xl bg-slate-50 border-transparent focus:border-indigo-600 focus:bg-white transition-all"
                                        {...register('email', { required: 'Email address is required' })}
                                    />
                                    {errors.email && <span className="text-xs text-red-500 font-semibold">{errors.email.message}</span>}
                                </div>
                            </div>
                            <Button 
                                type="submit" 
                                className="w-full h-12 text-white font-bold rounded-xl shadow-md"
                                style={{ backgroundColor: themeColor }}
                                disabled={loadingDetails}
                            >
                                {loadingDetails ? (
                                    <>
                                        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Verifying booking...
                                    </>
                                ) : (
                                    'Review Cancellation Terms'
                                )}
                            </Button>
                        </form>

                        {/* Email verification (cancelling from a different browser) */}
                        {needsVerification && !bookingDetails && (
                            <div className="bg-white rounded-[2rem] p-8 border border-slate-100 shadow-xl shadow-slate-200/40 space-y-4 animate-enter">
                                <div className="flex items-center gap-2">
                                    <Mail className="h-4 w-4 text-slate-400" />
                                    <h4 className="text-xs font-black text-slate-400 uppercase tracking-widest">Verify Your Email</h4>
                                </div>
                                <p className="text-sm text-slate-500">Enter the 6-digit code we sent to your booking email to view and cancel this reservation.</p>
                                <Input
                                    inputMode="numeric"
                                    autoComplete="one-time-code"
                                    maxLength={6}
                                    placeholder="123456"
                                    value={verificationCode}
                                    onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, ''))}
                                    className="h-12 rounded-xl bg-slate-50 border-transparent focus:border-indigo-600 focus:bg-white transition-all font-bold tracking-[0.5em] text-center"
                                />
                                <div className="flex gap-3">
                                    <Button
                                        type="button"
                                        variant="outline"
                                        className="h-12 rounded-xl font-bold"
                                        onClick={sendVerificationCode}
                                        disabled={isSendingCode}
                                    >
                                        {isSendingCode ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Resend Code'}
                                    </Button>
                                    <Button
                                        type="button"
                                        className="flex-1 h-12 text-white font-bold rounded-xl shadow-md"
                                        style={{ backgroundColor: themeColor }}
                                        onClick={handleVerifyCode}
                                        disabled={isVerifyingCode || verificationCode.length !== 6}
                                    >
                                        {isVerifyingCode ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Verifying...</> : 'Verify & Continue'}
                                    </Button>
                                </div>
                            </div>
                        )}

                        {/* Booking Details & Fee Calculations */}
                        {bookingDetails && (
                            <Card className="rounded-[2.5rem] border-0 shadow-2xl overflow-hidden animate-enter">
                                <div className="bg-slate-900 text-white p-8">
                                    <div className="flex justify-between items-center mb-4">
                                        <span className="text-xs font-bold text-slate-400 uppercase tracking-widest">Booking Reference</span>
                                        <span className="bg-emerald-500/15 text-emerald-300 px-3 py-1 rounded-full text-xs font-bold uppercase tracking-wider">{statusLabel(bookingDetails.status)}</span>
                                    </div>
                                    <h3 className="text-2xl font-black tracking-tight">{bookingDetails.booking_number}</h3>
                                    <p className="text-slate-400 text-sm mt-1">Booked for: <span className="font-semibold text-white">{bookingDetails.guest_name}</span></p>
                                    
                                    <div className="grid grid-cols-2 gap-4 mt-6 pt-6 border-t border-slate-800">
                                        <div>
                                            <span className="text-[10px] text-slate-500 uppercase font-black">Check-in</span>
                                            <p className="font-bold text-white mt-0.5">{formatStayDate(bookingDetails.check_in)}</p>
                                        </div>
                                        <div>
                                            <span className="text-[10px] text-slate-500 uppercase font-black">Check-out</span>
                                            <p className="font-bold text-white mt-0.5">{formatStayDate(bookingDetails.check_out)}</p>
                                        </div>
                                    </div>
                                </div>

                                <CardContent className="p-8 md:p-10 space-y-8 bg-white">
                                    {/* Itinerary */}
                                    <div className="space-y-3">
                                        <h4 className="text-xs font-black text-slate-400 uppercase tracking-widest">Selected Rooms</h4>
                                        {bookingDetails.rooms.map((room, i) => (
                                            <div key={i} className="flex justify-between items-center p-4 rounded-xl bg-slate-50 border border-slate-100">
                                                <div>
                                                    <p className="font-bold text-slate-950">{room.room_type_name}</p>
                                                    <p className="text-xs text-slate-500 font-medium mt-0.5">Policy: {room.cancellation_policy}</p>
                                                </div>
                                                <span className="font-bold text-slate-950">{formatCurrency(room.total_price)}</span>
                                            </div>
                                        ))}
                                    </div>

                                    <Separator className="bg-slate-100" />

                                    {/* Cancellation Calculation Details */}
                                    <div className="space-y-4">
                                        <h4 className="text-xs font-black text-slate-400 uppercase tracking-widest">Cancellation summary</h4>
                                        
                                        <div className="space-y-3 p-6 rounded-2xl bg-slate-50 border border-slate-100">
                                            <div className="flex justify-between text-sm">
                                                <span className="text-slate-500 font-medium">Total Price</span>
                                                <span className="font-bold text-slate-900">{formatCurrency(bookingDetails.total_amount)}</span>
                                            </div>
                                            <div className="flex justify-between text-sm">
                                                <span className="text-slate-500 font-medium">Amount Paid</span>
                                                <span className="font-bold text-slate-900">{formatCurrency(bookingDetails.paid_amount)}</span>
                                            </div>
                                            <div className={cn("flex justify-between text-sm pt-2 border-t border-slate-200 border-dashed font-bold", bookingDetails.potential_fee > 0 ? "text-red-600" : "text-green-600")}>
                                                <span className="flex items-center gap-1.5"><HelpCircle className="w-4 h-4 shrink-0" /> {bookingDetails.potential_fee > 0 ? 'Late cancellation fee' : 'Cancellation fee'}</span>
                                                <span>{bookingDetails.potential_fee > 0 ? formatCurrency(bookingDetails.potential_fee) : 'Free'}</span>
                                            </div>
                                            <div className={cn("flex justify-between text-sm pt-2 border-t border-slate-200 border-dashed font-bold", bookingDetails.potential_refund > 0 ? "text-green-600" : "text-slate-500")}>
                                                <span className="flex items-center gap-1.5"><CheckCircle className="w-4 h-4 shrink-0" /> Refund</span>
                                                <span>{bookingDetails.paid_amount > 0 ? formatCurrency(bookingDetails.potential_refund) : 'Nothing paid online'}</span>
                                            </div>
                                        </div>

                                        {bookingDetails.potential_fee > 0 && (
                                            <p className="text-xs text-amber-800 bg-amber-50 p-4 rounded-xl border border-amber-100 leading-relaxed font-medium">
                                                {bookingDetails.paid_amount > 0
                                                    ? <>It is now past the free-cancellation deadline for this booking, so the hotel's late-cancellation fee of <b>{formatCurrency(bookingDetails.potential_fee)}</b> is kept from your payment{bookingDetails.potential_refund > 0 ? <> and <b>{formatCurrency(bookingDetails.potential_refund)}</b> will be refunded</> : null}.</>
                                                    : <>It is now past the free-cancellation deadline for this booking, so the hotel's late-cancellation fee of <b>{formatCurrency(bookingDetails.potential_fee)}</b> applies. You haven't paid anything online, so there is no refund; the hotel may contact you about this fee as per its policy.</>}
                                            </p>
                                        )}
                                    </div>

                                    {bookingDetails.cancellation_mode === 'disabled' ? (
                                        <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700 space-y-1">
                                            <p className="font-bold text-slate-900">This booking can't be cancelled online.</p>
                                            <p>Please contact {hotel?.name || 'the hotel'} to cancel or change it:</p>
                                            {hotel?.contact?.phone && <p>Phone: <a className="font-semibold underline" href={`tel:${hotel.contact.phone}`}>{hotel.contact.phone}</a></p>}
                                            {hotel?.contact?.email && <p>Email: <a className="font-semibold underline" href={`mailto:${hotel.contact.email}`}>{hotel.contact.email}</a></p>}
                                        </div>
                                    ) : (
                                    <>
                                    {/* Warning terms */}
                                    <p className="text-xs text-slate-400 font-medium leading-relaxed">
                                        {bookingDetails.cancellation_mode === 'request'
                                            ? 'By clicking "Submit Cancellation Request", you submit a request to the hotel to cancel your booking. Room inventory remains occupied until hotel approval.'
                                            : 'By clicking "Confirm Cancellation", your booking will be cancelled and the room released. This cannot be undone.'}
                                    </p>

                                    {/* Action buttons */}
                                    <div className="flex gap-4">
                                        <Button variant="outline" className="flex-1 h-14 text-slate-600 rounded-xl font-bold" onClick={() => setBookingDetails(null)}>
                                            Back
                                        </Button>
                                        <Button 
                                            variant="destructive"
                                            className="flex-1 h-14 rounded-xl font-black uppercase text-base"
                                            onClick={handleConfirmCancellation}
                                            disabled={isCancelling}
                                        >
                                            {isCancelling ? (
                                                <>
                                                    <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Processing...
                                                </>
                                            ) : (
                                                bookingDetails.cancellation_mode === 'request' ? 'Submit Cancellation Request' : 'Confirm Cancellation'
                                            )}
                                        </Button>
                                    </div>
                                    </>
                                    )}
                                </CardContent>
                            </Card>
                        )}
                    </div>
                ) : (
                    // Success View
                    <Card className="rounded-[2.5rem] border-0 shadow-2xl p-10 text-center space-y-6 bg-white animate-enter">
                        <div className="flex justify-center">
                            {cancelResult?.status === 'cancel_requested' ? (
                                <div className="w-20 h-20 bg-amber-100 rounded-full flex items-center justify-center text-amber-500 animate-pulse">
                                    <HelpCircle className="w-12 h-12" />
                                </div>
                            ) : (
                                <div className="w-20 h-20 bg-red-100 rounded-full flex items-center justify-center text-red-500">
                                    <XCircle className="w-12 h-12" />
                                </div>
                            )}
                        </div>
                        <div>
                            <h2 className="text-3xl font-black text-slate-900 tracking-tight">
                                {cancelResult?.status === 'cancel_requested' ? 'Cancellation Requested' : 'Booking Cancelled'}
                            </h2>
                            <p className="text-slate-500 mt-2 font-medium">
                                {cancelResult?.status === 'cancel_requested' ? (
                                    <>
                                        Your cancellation request for booking reference <span className="font-mono font-bold text-slate-800">{cancelResult?.booking_number}</span> has been submitted.
                                    </>
                                ) : (
                                    <>
                                        Your booking reference <span className="font-mono font-bold text-slate-800">{cancelResult?.booking_number}</span> has been cancelled.
                                    </>
                                )}
                            </p>
                        </div>

                        <Separator className="bg-slate-100" />

                        <div className="max-w-md mx-auto bg-slate-50 border border-slate-100 rounded-2xl p-6 text-sm space-y-3 text-left">
                            <div className="flex justify-between">
                                <span className="text-slate-500 font-medium">
                                    {cancelResult?.status === 'cancel_requested' ? 'Estimated Cancellation Fee:' : 'Cancellation Fee:'}
                                </span>
                                <span className="font-bold text-slate-900">{cancelResult?.cancellation_fee > 0 ? formatCurrency(cancelResult.cancellation_fee) : `${formatCurrency(0)} (Free)`}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-slate-500 font-medium">
                                    {cancelResult?.status === 'cancel_requested' ? 'Estimated Refund Amount:' : 'Refund Amount:'}
                                </span>
                                <span className="font-bold text-green-600">{formatCurrency(cancelResult?.refund_amount)}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-slate-500 font-medium">Refund / Request Status:</span>
                                <span className={cn(
                                    "font-extrabold uppercase text-xs px-2 py-0.5 rounded tracking-wider",
                                    cancelResult?.status === 'cancel_requested'
                                        ? "bg-amber-100 text-amber-800 border border-amber-200"
                                        : "bg-slate-200 text-slate-800"
                                )}>
                                    {cancelResult?.status === 'cancel_requested' ? 'Pending Approval'
                                        : ({ pending: 'Refund pending', retained: 'No refund', none: 'No refund due', expired: 'No refund due' } as Record<string, string>)[cancelResult?.refund_status] || cancelResult?.refund_status}
                                </span>
                            </div>
                        </div>

                        {cancelResult?.status === 'cancel_requested' && (
                            <p className="text-xs text-slate-400 max-w-md mx-auto leading-relaxed font-medium">
                                The hotel front office has been notified. They will review the request and update your reservation status. Room inventory will remain secured for you until then.
                            </p>
                        )}

                        <div className="pt-4">
                            <Link to={`/book/${hotelSlug}`}>
                                <Button className="rounded-xl px-8 h-12 font-bold text-white" style={{ backgroundColor: themeColor }}>
                                    Back to Home
                                </Button>
                            </Link>
                        </div>
                    </Card>
                )}
            </div>
        </div>
    );
}
