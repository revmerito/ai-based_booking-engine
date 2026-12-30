import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { MessageCircle, X } from 'lucide-react';
import { cn } from '@/core/lib/utils';
import { ChatWidget, chatOnPhone, getContrastText } from '@/guest_booking/components/public/ChatWidget';
import { PropertyList } from '@/guest_booking/components/public/PropertyList';
import { fetchChain, type ChainInfo, type ChainProperty } from '@/guest_booking/chain';
import { PARENT_ORIGIN, embedAllowed } from '@/guest_booking/embed';

const post = (type: string) => {
    if (window.parent !== window) window.parent.postMessage({ type }, PARENT_ORIGIN);
};

/**
 * Chat for a brand with several hotels: the guest picks a hotel, then talks to
 * that hotel's own concierge, and can go back to pick another one.
 */
export default function ChainChatEmbed() {
    const { chainSlug } = useParams<{ chainSlug: string }>();
    const [chain, setChain] = useState<ChainInfo | null>(null);
    const [hotel, setHotel] = useState<ChainProperty | null>(null);
    const [isOpen, setIsOpen] = useState(false);
    const isPhone = chatOnPhone();

    useEffect(() => {
        const surfaces = [document.body, document.documentElement];
        surfaces.forEach(el => { el.style.backgroundColor = 'transparent'; el.style.overflow = 'hidden'; });
        return () => surfaces.forEach(el => { el.style.backgroundColor = ''; el.style.overflow = ''; });
    }, []);

    useEffect(() => {
        if (!chainSlug) return;
        fetchChain(chainSlug)
            .then(data => {
                // Only hotels whose plan has the guest bot, on sites they allow.
                const properties = data.properties.filter(p => p.guest_bot_enabled && embedAllowed(p.allowed_domains));
                if (properties.length === 0) return post('CHAT_DISABLED');
                setChain({ ...data, properties });
                post('CHAT_READY');
            })
            .catch(() => post('CHAT_DISABLED'));
    }, [chainSlug]);

    // While a hotel's chat is showing, it reports its own open and closed state.
    useEffect(() => {
        if (chain && !hotel && chain.properties.length > 1) post(isOpen ? 'CHAT_OPEN' : 'CHAT_CLOSE');
    }, [chain, hotel, isOpen]);

    if (!chain) return null;

    const color = chain.primary_color || '#4f46e5';
    const only = chain.properties.length === 1 ? chain.properties[0] : null;
    const active = hotel || only;
    if (active) {
        return (
            <ChatWidget
                key={active.slug}
                hotelSlug={active.slug}
                brandColor={color}
                defaultOpen={!only}
                onBack={only ? undefined : () => { setHotel(null); setIsOpen(true); }}
            />
        );
    }

    const text = getContrastText(color);
    return (
        <div className={cn('light z-50 flex flex-col items-end font-sans fixed', isPhone && isOpen ? 'inset-0' : 'bottom-4 right-4')}>
            {isOpen && (
                <div
                    role="dialog"
                    aria-label="Choose a hotel to chat with"
                    className={cn(
                        'bg-white overflow-hidden flex flex-col',
                        isPhone
                            ? 'w-full h-[100dvh]'
                            : 'mb-3 w-[360px] max-w-[calc(100vw-1.5rem)] max-h-[min(560px,calc(100vh-112px))] rounded-2xl border border-slate-200/70 shadow-[0_12px_40px_-8px_rgba(15,23,42,0.28)]',
                    )}
                >
                    <div
                        className="flex items-center justify-between gap-3 px-4 py-3 pt-[max(0.75rem,env(safe-area-inset-top))] shrink-0"
                        style={{ backgroundColor: color, color: text }}
                    >
                        <div className="min-w-0">
                            <p className="text-[15px] font-semibold leading-tight truncate">{chain.name}</p>
                            <p className="text-xs opacity-80 leading-tight mt-0.5">Which hotel can we help you with?</p>
                        </div>
                        <button
                            type="button"
                            aria-label="Close chat"
                            onClick={() => setIsOpen(false)}
                            className="h-9 w-9 shrink-0 rounded-full flex items-center justify-center hover:bg-white/15 transition-colors"
                        >
                            <X className="w-5 h-5" />
                        </button>
                    </div>
                    <PropertyList
                        properties={chain.properties}
                        onSelect={setHotel}
                        primaryColor={color}
                        isMobile={isPhone}
                        listClassName="flex-1 min-h-0"
                    />
                </div>
            )}
            {!(isPhone && isOpen) && (
                <button
                    type="button"
                    aria-label={isOpen ? 'Close chat' : 'Chat with us'}
                    onClick={() => setIsOpen(open => !open)}
                    className={cn(
                        'flex items-center gap-2.5 h-14 rounded-full shadow-[0_8px_24px_-6px_rgba(15,23,42,0.35)] shrink-0',
                        isOpen || isPhone ? 'w-14 justify-center' : 'pl-2 pr-5',
                    )}
                    style={{ backgroundColor: color, color: text }}
                >
                    {isOpen ? <X className="w-6 h-6" /> : isPhone ? <MessageCircle className="w-6 h-6" /> : (
                        <>
                            <span className="w-10 h-10 rounded-full bg-white flex items-center justify-center">
                                <MessageCircle className="w-6 h-6" style={{ color }} />
                            </span>
                            <span className="flex flex-col items-start leading-tight text-left">
                                <span className="text-[15px] font-semibold">Chat with us</span>
                                <span className="text-[11px] opacity-80">Rooms, prices &amp; bookings</span>
                            </span>
                        </>
                    )}
                </button>
            )}
        </div>
    );
}
