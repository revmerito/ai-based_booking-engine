import { cn } from '@/core/lib/utils';
import { useState, useRef, useEffect } from 'react';
import { formatMoney } from '@/core/utils/money';
import { motion, AnimatePresence } from 'framer-motion';
import {
    MessageCircle, X, Send,
    Coffee, MapPin, Clock,
    Sparkles, CreditCard, ArrowRight, ArrowLeft
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { ScrollArea } from '@/components/ui/scroll-area';
import ReactMarkdown from 'react-markdown';
import { PARENT_ORIGIN, embedAllowed } from '@/guest_booking/embed';


interface Message {
    role: 'user' | 'assistant';
    content: string;
}

interface ChatWidgetProps {
    hotelSlug: string;
    primaryColor?: string;
    bottomOffset?: string;
    isStaticPreview?: boolean;
    /** Chain chat: one brand colour whichever hotel is chosen. */
    brandColor?: string;
    defaultOpen?: boolean;
    /** Chain chat: back to the list of hotels. */
    onBack?: () => void;
}

// Phones get a full-screen chat. Inside the embed the closed launcher iframe is
// tiny, so its own width says nothing about the device: the loader, which knows
// the host viewport, passes ?layout=phone instead.
export const chatOnPhone = () => typeof window !== 'undefined' && (
    new URLSearchParams(window.location.search).get('layout') === 'phone'
    || (window.parent === window && window.innerWidth <= 768)
);

interface BookingData {
    checkInDate: string;
    checkOutDate: string;
    guests: number;
    adults: number;
    children: number;
    rooms: Array<{
        id: string | number;
        name: string;
        base_price: number;
        rate_options: Array<{
            id: string;
            name: string;
            price_per_night: number;
            total_price: number;
        }>;
    }>;
    totalRoomPrice: number;
    guest_info: {
        firstName: string;
        lastName: string;
        email: string;
        phone: string;
    };
}

// Helper to determine text color based on background
export function getContrastText(hexcolor: string) {
    if (!hexcolor || !hexcolor.startsWith('#')) return '#fff';
    try {
        const r = parseInt(hexcolor.substring(1, 3), 16);
        const g = parseInt(hexcolor.substring(3, 5), 16);
        const b = parseInt(hexcolor.substring(5, 7), 16);
        const yiq = ((r * 299) + (g * 587) + (b * 114)) / 1000;
        return (yiq >= 128) ? '#1e293b' : '#ffffff'; // slate-800 or white
    } catch (e) {
        return '#fff';
    }
}

// Helper to format dates beautifully
const formatDate = (dateStr: string) => {
    if (!dateStr) return '';
    try {
        const d = new Date(dateStr);
        return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    } catch {
        return dateStr;
    }
};

// Helper to get number of nights
const getNights = (inDate: string, outDate: string) => {
    try {
        const d1 = new Date(inDate);
        const d2 = new Date(outDate);
        const diff = d2.getTime() - d1.getTime();
        return Math.max(1, Math.round(diff / (1000 * 60 * 60 * 24)));
    } catch {
        return 1;
    }
};

const getApiUrl = () => {
    const hostname = window.location.hostname;
    if (hostname.includes('staybooker.ai')) {
        return 'https://api.staybooker.ai/api/v1';
    }
    if (import.meta.env.VITE_API_URL) return import.meta.env.VITE_API_URL;
    return 'https://ai-basedbooking-engine-production.up.railway.app/api/v1';
};

export function ChatWidget({ hotelSlug, primaryColor: initialPrimaryColor = '#d11026', bottomOffset = 'bottom-4', isStaticPreview = false, brandColor, defaultOpen = false, onBack }: ChatWidgetProps) {
    const [isOpen, setIsOpen] = useState(defaultOpen);
    const [logoFailed, setLogoFailed] = useState(false);
    const [hotelInfo, setHotelInfo] = useState<{ name: string, primary_color: string, logo_url?: string, currency?: string } | null>(null);
    const [messages, setMessages] = useState<Message[]>([]);
    const [input, setInput] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    // 'loading' shows nothing, so guests never see a wrong colour first.
    const [status, setStatus] = useState<'loading' | 'ready' | 'off'>('loading');
    const isPhone = !isStaticPreview && chatOnPhone();
    const scrollRef = useRef<HTMLDivElement>(null);

    const getNormalizedColor = (col?: string | null) => {
        return col || '#d11026';
    };
    const primaryColor = getNormalizedColor(brandColor || hotelInfo?.primary_color || initialPrimaryColor);

    // Fetch Hotel Config
    useEffect(() => {
        const fetchConfig = async () => {
            try {
                const res = await fetch(`${getApiUrl()}/public/hotels/slug/${hotelSlug}/widget-config`);
                if (res.ok) {
                    const data = await res.json();
                    if (!isStaticPreview && (data.guest_bot_enabled === false || !embedAllowed(data.allowed_domains))) {
                        setStatus('off');
                        return;
                    }
                    setHotelInfo({ name: data.hotel_name, primary_color: data.primary_color, logo_url: data.logo_url, currency: data.currency });
                    setMessages([{ role: 'assistant', content: `Hi! I'm the ${data.hotel_name} concierge. Ask me about rooms, prices and the hotel, or tell me your dates and I'll help you book.` }]);
                } else {
                    setMessages([{ role: 'assistant', content: "Hi! I'm the hotel concierge. Ask me about rooms, prices and the hotel, or tell me your dates and I'll help you book." }]);
                }
            } catch (e) {
                setMessages([{ role: 'assistant', content: "Hi! I'm the hotel concierge. Ask me about rooms, prices and the hotel, or tell me your dates and I'll help you book." }]);
            }
            setStatus('ready');
        };
        fetchConfig();
    }, [hotelSlug, isStaticPreview]);

    // Auto-scroll to bottom
    useEffect(() => {
        if (scrollRef.current) {
            scrollRef.current.scrollIntoView({ behavior: 'smooth' });
        }
    }, [messages, isLoading]);

    // Notify parent window about state changes for resizing
    useEffect(() => {
        if (status !== 'ready') return;
        const message = isOpen ? 'CHAT_OPEN' : 'CHAT_CLOSE';
        window.parent.postMessage({ type: message, hotelSlug }, PARENT_ORIGIN);
    }, [isOpen, hotelSlug, status]);

    // The loader swaps its placeholder for this chat, or removes both.
    useEffect(() => {
        if (window.parent === window || status === 'loading') return;
        window.parent.postMessage({ type: status === 'off' ? 'CHAT_DISABLED' : 'CHAT_READY', hotelSlug }, PARENT_ORIGIN);
    }, [hotelSlug, status]);

    // AI booking → checkout: state sessionStorage se travel karti hai kyunki
    // window.open() same-origin tab mein sessionStorage copy karta hai. Pehle
    // yeh CHECKOUT_REDIRECT postMessage tha jo na loader handle kar pata tha
    // (booking_id kabhi hota hi nahi) na /checkout/:id route exist karta hai.
    const openCheckout = (bookingData: BookingData) => {
        try {
            sessionStorage.setItem('pending_booking_state', JSON.stringify({
                ...bookingData,
                hotel_slug: hotelSlug,
                source: 'ai_agent',
                guest_prefill: bookingData.guest_info,
            }));
        } catch { /* storage blocked — checkout apne fallbacks pe chalega */ }
        const checkoutUrl = `${window.location.origin}/book/${hotelSlug}/checkout`;
        if (window.parent !== window) {
            // NOTE: 'noopener' yahan use nahi kar sakte — woh sessionStorage
            // copy hone se rok deta hai (same-origin page hai, risk nahi)
            window.open(checkoutUrl, '_blank');
        } else {
            window.location.href = checkoutUrl;
        }
    };

    // Shows the answer while it is written. The last message is the one being written.
    const ask = async (text: string) => {
        const question = text.trim();
        if (!question || isLoading) return;
        const history = messages.map(m => ({ role: m.role, content: m.content }));
        setMessages(prev => [...prev, { role: 'user', content: question }]);
        setIsLoading(true);

        let shown = '';
        const show = (content: string) => {
            const started = !!shown;
            shown = content;
            setMessages(prev => {
                const kept = started ? prev.slice(0, -1) : prev;
                return content ? [...kept, { role: 'assistant', content }] : kept;
            });
        };

        try {
            const res = await fetch(`${getApiUrl()}/public/chat/guest/stream`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ hotel_slug: hotelSlug, message: question, history }),
            });
            if (res.status === 429) {
                show('Too many messages at the moment. Please try again in a while, or contact the hotel directly.');
                return;
            }
            if (!res.ok || !res.body) throw new Error('Failed to fetch');

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let complete = false;
            for (;;) {
                const { done, value } = await reader.read();
                buffer += decoder.decode(value, { stream: !done });
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
                    const evt = JSON.parse(line.slice(6));
                    if (evt.reset) show('');
                    // A booking card comes only from the server's final answer, never from the model's own text.
                    else if (evt.token) show((shown + evt.token).split('ACTION:BOOKING_LINK|')[0]);
                    else if (evt.final) { complete = true; show(evt.final); }
                }
                if (done) break;
            }
            if (!complete) throw new Error('Answer was cut off');
        } catch (error) {
            console.error(error);
            show("I'm having trouble connecting. Please try again or contact the hotel directly.");
        } finally {
            setIsLoading(false);
        }
    };

    const handleSend = () => {
        setInput('');
        ask(input);
    };

    if (status !== 'ready') return null;

    return (
        <div className={cn(
            'z-50 flex flex-col items-end font-sans transition-all duration-300',
            isStaticPreview ? 'absolute bottom-4 right-4' : (isPhone && isOpen) ? 'fixed inset-0' : `fixed ${bottomOffset} right-4`
        )}>
            <AnimatePresence>
                {isOpen && (
                    <motion.div
                        initial={{ opacity: 0, scale: 0.95, y: 15 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.95, y: 15 }}
                        transition={{ duration: 0.25, ease: 'easeOut' }}
                        className={isPhone
                            ? "w-full h-full overflow-hidden bg-white"
                            : "mb-3 w-[360px] max-w-[calc(100vw-1.5rem)] shadow-[0_12px_40px_-8px_rgba(15,23,42,0.28)] rounded-2xl overflow-hidden border border-slate-200/70 bg-white"}
                    >
                        <Card className={isPhone
                            ? "border-0 shadow-none h-[100dvh] flex flex-col bg-white overflow-hidden rounded-none"
                            : "border-0 shadow-none h-[calc(100vh-112px)] max-h-[560px] min-h-[280px] flex flex-col bg-white overflow-hidden rounded-2xl"}>
                            {/* Header: hotel identity, one clear status line, close */}
                            <CardHeader
                                className="flex flex-row items-center justify-between gap-3 px-4 py-3 pt-[max(0.75rem,env(safe-area-inset-top))] space-y-0 shrink-0"
                                style={{ backgroundColor: primaryColor, color: getContrastText(primaryColor) }}
                            >
                                <div className="flex items-center gap-3 min-w-0">
                                    {onBack && (
                                        <button
                                            type="button"
                                            className="h-9 w-9 -ml-2 -mr-1 shrink-0 rounded-full flex items-center justify-center hover:bg-white/15 active:bg-white/25 transition-colors"
                                            aria-label="Choose another hotel"
                                            onClick={onBack}
                                        >
                                            <ArrowLeft className="w-5 h-5" />
                                        </button>
                                    )}
                                    <div className="relative shrink-0">
                                        <div className="w-10 h-10 rounded-full bg-white flex items-center justify-center overflow-hidden ring-2 ring-white/30">
                                            {hotelInfo?.logo_url && !logoFailed ? (
                                                <img src={hotelInfo.logo_url} alt="" className="w-full h-full object-contain p-1" onError={() => setLogoFailed(true)} />
                                            ) : (
                                                <span className="text-base font-bold" style={{ color: primaryColor }}>
                                                    {(hotelInfo?.name || 'H').trim().charAt(0).toUpperCase()}
                                                </span>
                                            )}
                                        </div>
                                        <span className="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full bg-emerald-400 border-2" style={{ borderColor: primaryColor }} />
                                    </div>
                                    <div className="min-w-0">
                                        <p className="text-[15px] font-semibold leading-tight truncate">{hotelInfo?.name || 'Hotel concierge'}</p>
                                        <p className="text-xs opacity-80 leading-tight mt-0.5">AI concierge · replies instantly</p>
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    className="h-9 w-9 shrink-0 rounded-full flex items-center justify-center hover:bg-white/15 active:bg-white/25 transition-colors"
                                    aria-label="Close chat"
                                    onClick={() => setIsOpen(false)}
                                >
                                    <X className="w-5 h-5" />
                                </button>
                            </CardHeader>

                            <CardContent className="p-0 flex-1 flex flex-col overflow-hidden bg-white">
                                <ScrollArea className="flex-1 px-4 py-4">
                                    <div className="space-y-3">
                                        {messages.map((msg, idx) => {
                                            const parts = msg.content.split("ACTION:BOOKING_LINK|");
                                            const chatText = parts[0].replace(/\[IMAGES: .*?\]/g, '').replace(/https:\/\/.*?\.(jpg|jpeg|png|webp)(\?.*?)?/gi, '').trim();
                                            const bookingJson = parts[1];
                                            let bookingData: BookingData | null = null;

                                            if (bookingJson) {
                                                try {
                                                    bookingData = JSON.parse(bookingJson);
                                                } catch (e) {
                                                    console.error("Booking link JSON parse error", e);
                                                }
                                            }

                                            return (
                                                <div
                                                    key={idx}
                                                    className={`flex items-start gap-2 ${msg.role === 'user' ? 'flex-row-reverse' : 'flex-row'} animate-in fade-in slide-in-from-bottom-2 duration-300`}
                                                >
                                                    {msg.role !== 'user' && (
                                                        <div className="w-7 h-7 mt-0.5 rounded-full flex items-center justify-center shrink-0 overflow-hidden text-[11px] font-bold"
                                                             style={{ backgroundColor: `${primaryColor}14`, color: primaryColor }}>
                                                            {hotelInfo?.logo_url && !logoFailed
                                                                ? <img src={hotelInfo.logo_url} alt="" className="w-full h-full object-contain p-0.5" />
                                                                : (hotelInfo?.name || 'H').trim().charAt(0).toUpperCase()}
                                                        </div>
                                                    )}

                                                    <div className={cn("flex flex-col", msg.role === 'user' ? "max-w-[82%] items-end" : "max-w-[85%]")}>
                                                        {chatText && (
                                                            <div
                                                                className={`px-3.5 py-2.5 text-[14px] leading-relaxed relative ${msg.role === 'user'
                                                                    ? 'rounded-2xl rounded-br-md'
                                                                    : 'rounded-2xl rounded-tl-md bg-slate-100 text-slate-800'
                                                                    }`}
                                                                style={msg.role === 'user' ? {
                                                                    backgroundColor: primaryColor,
                                                                    color: getContrastText(primaryColor)
                                                                } : undefined}
                                                            >
                                                                <div className="max-w-none break-words">
                                                                    <ReactMarkdown
                                                                        // Answers can quote web pages: no picture of theirs loads by itself.
                                                                        disallowedElements={['img']}
                                                                        components={{
                                                                            p: ({ children }) => <p className="m-0 mb-1.5 last:mb-0 leading-relaxed">{children}</p>,
                                                                            strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
                                                                            a: ({ href, children }) => (
                                                                                <a href={href} className="font-semibold underline underline-offset-2 hover:opacity-85 transition-opacity" target="_blank" rel="noopener noreferrer" style={msg.role === 'user' ? undefined : { color: primaryColor }}>
                                                                                    {children}
                                                                                </a>
                                                                            ),
                                                                            ul: ({ children }) => <ul className="mb-2 list-disc pl-4 space-y-0.5">{children}</ul>,
                                                                            li: ({ children }) => <li>{children}</li>,
                                                                        }}
                                                                    >
                                                                        {chatText}
                                                                    </ReactMarkdown>
                                                                </div>
                                                            </div>
                                                        )}

                                                        {/* Room Image Gallery Injection */}
                                                        {msg.role === 'assistant' && (
                                                            <div className="mt-2 grid grid-cols-2 gap-2">
                                                                {/* 1. Handle [IMAGES: ...] tag */}
                                                                {msg.content.includes("[IMAGES:") && msg.content.match(/\[IMAGES: (.*?)\]/)?.[1].split(',').map((url, idx) => (
                                                                    <div key={`tagged-${idx}`} className="relative aspect-[4/3] rounded-xl overflow-hidden border border-slate-100 shadow-sm group">
                                                                        <img
                                                                            src={url.trim()}
                                                                            alt="Room"
                                                                            className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
                                                                            onError={(e) => (e.currentTarget.style.display = 'none')}
                                                                        />
                                                                    </div>
                                                                ))}

                                                                {/* 2. Handle Naked Supabase URLs (Fallback) */}
                                                                {!msg.content.includes("[IMAGES:") && msg.content.match(/https:\/\/iupgzyilraahuwqnkgqq\.supabase\.co\/storage\/v1\/object\/public\/hotel-assets\/[a-zA-Z0-9-]+\.(jpg|jpeg|png|webp)/gi)?.map((url, idx) => (
                                                                    <div key={`naked-${idx}`} className="relative aspect-[4/3] rounded-xl overflow-hidden border border-slate-100 shadow-sm group">
                                                                        <img
                                                                            src={url.trim()}
                                                                            alt="Room"
                                                                            className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
                                                                            onError={(e) => (e.currentTarget.style.display = 'none')}
                                                                        />
                                                                    </div>
                                                                ))}
                                                            </div>
                                                        )}

                                                        {/* Premium Reservation Receipt Ticket Card */}
                                                        {msg.role === 'assistant' && bookingData && (
                                                            <div className="mt-2 bg-white border border-slate-200 rounded-2xl shadow-[0_4px_15px_rgba(0,0,0,0.05)] overflow-hidden animate-in fade-in slide-in-from-bottom-2 duration-300">
                                                                {/* Ticket Header */}
                                                                <div className="bg-slate-50 px-3.5 py-2.5 border-b border-slate-100 flex items-center justify-between">
                                                                    <div className="flex items-center gap-1.5">
                                                                        <span className="flex h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                                                                        <span className="text-[10px] font-extrabold text-slate-500 uppercase tracking-wider">OFFER SUMMARY</span>
                                                                    </div>
                                                                    <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                                                                </div>

                                                                {/* Room Details */}
                                                                <div className="p-3.5 space-y-3">
                                                                    <div>
                                                                        <h4 className="text-[14px] font-extrabold text-slate-800 leading-tight">
                                                                            {bookingData.rooms?.[0]?.name || 'Standard Room'}
                                                                        </h4>
                                                                        <p className="text-[11px] text-slate-500 mt-0.5">
                                                                            {bookingData.guests} Guest{bookingData.guests > 1 ? 's' : ''} ({bookingData.adults} Adult{bookingData.adults > 1 ? 's' : ''}{bookingData.children > 0 ? `, ${bookingData.children} Child${bookingData.children > 1 ? 'ren' : ''}` : ''})
                                                                        </p>
                                                                    </div>

                                                                    {/* Check-in / Check-out Grid */}
                                                                    <div className="grid grid-cols-2 gap-3 bg-slate-50/50 p-2.5 rounded-xl border border-slate-100">
                                                                        <div>
                                                                            <span className="text-[9px] font-semibold text-slate-400 uppercase tracking-wider block">Check-in</span>
                                                                            <span className="text-[11px] font-bold text-slate-700">{formatDate(bookingData.checkInDate)}</span>
                                                                        </div>
                                                                        <div className="border-l border-slate-200 pl-3">
                                                                            <span className="text-[9px] font-semibold text-slate-400 uppercase tracking-wider block">Check-out</span>
                                                                            <span className="text-[11px] font-bold text-slate-700">{formatDate(bookingData.checkOutDate)}</span>
                                                                        </div>
                                                                    </div>
                                                                </div>

                                                                {/* Ticket Tear Line (Notches on sides + dashed line) */}
                                                                <div className="relative flex items-center justify-between px-0 my-0.5">
                                                                    <div className="w-3 h-6 bg-[#fafafa] border-r border-slate-200 rounded-r-full -ml-[1px]" />
                                                                    <div className="flex-1 border-t border-dashed border-slate-200" />
                                                                    <div className="w-3 h-6 bg-[#fafafa] border-l border-slate-200 rounded-l-full -mr-[1px]" />
                                                                </div>

                                                                {/* Price & Action */}
                                                                <div className="p-3.5 pt-1 space-y-3">
                                                                    <div className="flex items-center justify-between">
                                                                        <div>
                                                                            <span className="text-[9px] font-medium text-slate-400 block">Rate Option ({getNights(bookingData.checkInDate, bookingData.checkOutDate)} Night{getNights(bookingData.checkInDate, bookingData.checkOutDate) > 1 ? 's' : ''})</span>
                                                                            <span className="text-[11px] font-bold text-slate-600 truncate max-w-[120px] block">
                                                                                {bookingData.rooms?.[0]?.rate_options?.[0]?.name || 'Standard Rate'}
                                                                            </span>
                                                                        </div>
                                                                        <div className="text-right">
                                                                            <span className="text-[9px] font-medium text-slate-400 block">Total Price</span>
                                                                            <span className="text-[15px] font-black" style={{ color: primaryColor }}>
                                                                                {formatMoney(bookingData.totalRoomPrice, hotelInfo?.currency, 0)}
                                                                            </span>
                                                                        </div>
                                                                    </div>

                                                                    {/* Guest Summary Info */}
                                                                    {bookingData.guest_info && (
                                                                        <div className="bg-slate-50/50 px-2.5 py-1.5 rounded-xl text-[10px] text-slate-600 flex items-center justify-between border border-slate-100">
                                                                            <span className="truncate max-w-[120px] font-medium">
                                                                                {bookingData.guest_info.firstName} {bookingData.guest_info.lastName}
                                                                            </span>
                                                                            <span className="font-bold text-slate-700">{bookingData.guest_info.phone}</span>
                                                                        </div>
                                                                    )}

                                                                    <Button
                                                                        onClick={() => openCheckout(bookingData!)}
                                                                        className="w-full text-white font-bold py-5 shadow-sm rounded-xl flex items-center justify-center gap-1.5 group transition-all text-xs"
                                                                        style={{
                                                                            background: `linear-gradient(135deg, ${primaryColor}, ${primaryColor}dd)`
                                                                        }}
                                                                    >
                                                                        <CreditCard className="w-3.5 h-3.5" />
                                                                        Confirm & Book Now
                                                                        <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
                                                                    </Button>
                                                                </div>
                                                            </div>
                                                        )}
                                                    </div>
                                                </div>
                                            );
                                        })}

                                        {/* Suggested questions on the welcome screen */}
                                        {messages.length === 1 && !isLoading && (
                                            <div className="pl-9 pt-1 flex flex-wrap gap-2 animate-in fade-in slide-in-from-bottom-2 duration-300">
                                                {[
                                                    { icon: Sparkles, label: 'Romantic getaway', prompt: "I'm planning a romantic getaway, help me find the best room" },
                                                    { icon: Coffee, label: 'Family trip', prompt: 'Family trip with kids, looking for a spacious room' },
                                                    { icon: MapPin, label: 'Amenities', prompt: 'What amenities and facilities are available at the hotel?' },
                                                    { icon: Clock, label: 'Check-in & policies', prompt: 'What are the check-in time, check-out time and cancellation policy?' },
                                                ].map(({ icon: Icon, label, prompt }) => (
                                                    <button
                                                        key={label}
                                                        type="button"
                                                        onClick={() => ask(prompt)}
                                                        className="inline-flex items-center gap-1.5 text-[13px] font-medium px-3 py-1.5 rounded-full border bg-white transition-colors hover:bg-slate-50 active:scale-[0.98]"
                                                        style={{ borderColor: `${primaryColor}40`, color: primaryColor }}
                                                    >
                                                        <Icon className="w-3.5 h-3.5" />
                                                        {label}
                                                    </button>
                                                ))}
                                            </div>
                                        )}

                                        {isLoading && messages[messages.length - 1]?.role === 'user' && (
                                            <div className="flex items-start gap-2 flex-row animate-in fade-in slide-in-from-bottom-1 duration-300">
                                                <div className="w-7 h-7 rounded-full shrink-0" style={{ backgroundColor: `${primaryColor}14` }} />
                                                <div className="bg-slate-100 rounded-2xl rounded-tl-md px-4 py-3">
                                                    <div className="flex gap-1.5 px-0.5 py-1">
                                                        <span className="w-1.5 h-1.5 bg-slate-400 rounded-full animate-bounce" style={{ animationDelay: '0ms' }} />
                                                        <span className="w-1.5 h-1.5 bg-slate-400 rounded-full animate-bounce" style={{ animationDelay: '150ms' }} />
                                                        <span className="w-1.5 h-1.5 bg-slate-400 rounded-full animate-bounce" style={{ animationDelay: '300ms' }} />
                                                    </div>
                                                </div>
                                            </div>
                                        )}
                                        <div ref={scrollRef} />
                                    </div>
                                </ScrollArea>

                                {/* Input Panel */}
                                <div className="px-3 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] bg-white border-t border-slate-100">
                                    <form
                                        onSubmit={(e) => {
                                            e.preventDefault();
                                            handleSend();
                                        }}
                                        className="relative flex items-center gap-2"
                                    >
                                        <Input
                                            value={input}
                                            onChange={(e) => setInput(e.target.value)}
                                            placeholder="Type your message…"
                                            aria-label="Message"
                                            disabled={isLoading}
                                            className="text-slate-900 placeholder:text-slate-400 focus-visible:ring-0 focus-visible:ring-offset-0 border-slate-200 rounded-full pl-4 pr-12 h-11 text-[16px] sm:text-[14px] bg-slate-50 transition-colors focus:bg-white focus:border-slate-300"
                                        />
                                        <Button
                                            type="submit"
                                            size="icon"
                                            disabled={isLoading || !input.trim()}
                                            aria-label="Send"
                                            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-full h-8 w-8 bg-slate-200 hover:opacity-95 text-white transition-all active:scale-95 flex items-center justify-center border-0"
                                            style={!isLoading && input.trim() ? { backgroundColor: primaryColor } : {}}
                                        >
                                            <Send className="w-3.5 h-3.5" />
                                        </Button>
                                    </form>
                                    <p className="text-[10px] text-slate-400 text-center mt-1.5">AI answers can be wrong. Please confirm details before you book.</p>
                                </div>
                            </CardContent>
                        </Card>
                    </motion.div>
                )}
            </AnimatePresence>

            <AnimatePresence>
                {!(isPhone && isOpen) && (
                    <motion.button
                        key="chat-button"
                        type="button"
                        aria-label={isOpen ? 'Close chat' : 'Chat with the hotel'}
                        initial={{ scale: 0.8, opacity: 0, y: 20 }}
                        animate={{ scale: 1, opacity: 1, y: 0 }}
                        exit={{ scale: 0.8, opacity: 0, y: 20 }}
                        onClick={() => setIsOpen(!isOpen)}
                        whileHover={{ y: -2 }}
                        whileTap={{ scale: 0.96 }}
                        className={cn(
                            "flex items-center gap-2.5 shadow-[0_8px_24px_-6px_rgba(15,23,42,0.35)] rounded-full transition-shadow hover:shadow-[0_10px_28px_-6px_rgba(15,23,42,0.45)]",
                            isOpen || isPhone ? "h-14 w-14 justify-center" : "h-14 pl-2 pr-5"
                        )}
                        style={{ backgroundColor: primaryColor, color: getContrastText(primaryColor) }}
                    >
                        {isOpen ? (
                            <X className="w-6 h-6" />
                        ) : (
                            <>
                                <span className={cn("flex items-center justify-center rounded-full overflow-hidden", isPhone ? "w-14 h-14" : "w-10 h-10 bg-white")}>
                                    {/* Hotel's own logo (Settings → Branding); otherwise a neutral chat icon. */}
                                    {hotelInfo?.logo_url && !logoFailed && !isPhone ? (
                                        <img src={hotelInfo.logo_url} alt="" className="w-full h-full object-contain p-1" onError={() => setLogoFailed(true)} />
                                    ) : (
                                        <MessageCircle className="w-6 h-6" style={isPhone ? undefined : { color: primaryColor }} />
                                    )}
                                </span>
                                {!isPhone && (
                                    <span className="flex flex-col items-start leading-tight text-left">
                                        <span className="text-[15px] font-semibold">Chat with us</span>
                                        <span className="text-[11px] opacity-80">Rooms, prices &amp; bookings</span>
                                    </span>
                                )}
                            </>
                        )}
                    </motion.button>
                )}
            </AnimatePresence>
        </div>
    );
}
