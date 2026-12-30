import { useState, useEffect, useRef, useCallback } from 'react';
import { useParams } from 'react-router-dom';
import { format, addDays, addMonths, startOfMonth } from 'date-fns';
import {
    Building2, Calendar as CalendarIcon, Users, Search,
    ChevronDown, Minus, Plus, X, MapPin, Loader2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Calendar } from '@/components/ui/calendar';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/core/lib/utils';
import { publicGet } from '@/core/api/publicBooking';
import { PARENT_ORIGIN } from '@/guest_booking/embed';
import { nextStay } from '@/guest_booking/dates';

// Below this many hotels a search box is just noise in the list.
const SEARCHABLE_FROM = 6;

interface ChainProperty {
    hotel_id: string;
    name: string;
    slug: string;
    city?: string;
    logo_url?: string | null;
    star_rating?: number;
    primary_color?: string | null;
}

interface ChainInfo {
    id: string;
    name: string;
    slug: string;
    logo_url?: string | null;
    primary_color?: string | null;
    properties: ChainProperty[];
    city_count?: number;
    widget_layout?: string;
    widget_bg_color?: string;
    widget_theme?: string;
    widget_show_price?: boolean;
    widget_show_loyalty?: boolean;
    widget_show_property_count?: boolean;
}

// ── Resolve API base same way as single hotel widget ─────────────────────────
function getApiUrl(): string {
    const hostname = window.location.hostname;
    if (hostname.includes('staybooker.ai')) return 'https://api.staybooker.ai/api/v1';
    if (import.meta.env.VITE_API_URL) return import.meta.env.VITE_API_URL;
    return 'https://ai-basedbooking-engine-production.up.railway.app/api/v1';
}

export default function ChainBookingWidget() {
    const { chainSlug } = useParams<{ chainSlug: string }>();
    const widgetRef = useRef<HTMLDivElement>(null);

    // ── Chain data ──────────────────────────────────────────────────────────
    const [chain, setChain] = useState<ChainInfo | null>(null);
    const [isLoading, setIsLoading] = useState(true);

    const [selectedProperty, setSelectedProperty] = useState<ChainProperty | null>(null);
    const [checkInDate, setCheckInDate] = useState<Date | undefined>(new Date());
    const [checkOutDate, setCheckOutDate] = useState<Date | undefined>(addDays(new Date(), 1));
    const [adults, setAdults] = useState(2);
    const [children, setChildren] = useState(0);
    const [rooms, setRooms] = useState(1);
    // Per-day lowest rate + availability for the selected property.
    const [dayRates, setDayRates] = useState<Record<string, { min_price: number | null; available: boolean }>>({});
    const [calendarMonth, setCalendarMonth] = useState<Date>(startOfMonth(new Date()));

    // ── UI state ────────────────────────────────────────────────────────────
    const [isPropertyOpen, setIsPropertyOpen] = useState(false);
    const [isCalendarOpen, setIsCalendarOpen] = useState(false);
    const [isGuestOpen, setIsGuestOpen] = useState(false);
    const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
    const isMobile = viewportWidth < 640;
    // Two months only fit under the middle field of a wide bar.
    const monthsShown = viewportWidth < 900 ? 1 : 2;
    const [propertySearch, setPropertySearch] = useState('');

    // ── URL preview params (for live preview in Integration page) ───────────
    const urlParams = new URLSearchParams(
        typeof window !== 'undefined' ? window.location.search : ''
    );
    const previewColor = urlParams.get('preview_primary_color');

    // Appearance + features. Integration "Live Preview" passes preview_* params so
    // the brand admin sees changes instantly; the embedded widget falls back to the
    // saved chain config (defaults ON / modern / white).
    const previewBool = (key: string, cfgVal?: boolean): boolean => {
        const p = urlParams.get(key);
        if (p !== null) return p !== 'false' && p !== '0';
        return cfgVal !== false;
    };
    const layout = urlParams.get('preview_layout') || chain?.widget_layout || 'modern';
    const bgColor = urlParams.get('preview_bg_color') || chain?.widget_bg_color || '#FFFFFF';
    const showPrice = previewBool('preview_show_price', chain?.widget_show_price);
    const showLoyalty = previewBool('preview_show_loyalty', chain?.widget_show_loyalty);
    const showCount = previewBool('preview_show_count', chain?.widget_show_property_count);
    const hasCustomBg = !!bgColor && !['#ffffff', '#fff', ''].includes(bgColor.toLowerCase());

    // ── Fetch chain info ────────────────────────────────────────────────────
    const loadChain = useCallback(() => {
        if (!chainSlug) return;
        setIsLoading(true);
        fetch(`${getApiUrl()}/public/chain/${chainSlug}`)
            .then(res => res.ok ? res.json() : null)
            .then((data: ChainInfo | null) => {
                if (!data) return;
                setChain(data);
                if (data.properties?.length === 1) setSelectedProperty(data.properties[0]);
            })
            .catch(() => {})
            .finally(() => setIsLoading(false));
    }, [chainSlug]);
    useEffect(loadChain, [loadChain]);

    // ── Per-day rates for the visible months ───────────────────────────────
    useEffect(() => { setDayRates({}); }, [selectedProperty?.slug]);
    useEffect(() => {
        if (!selectedProperty) return;
        let cancelled = false;
        [calendarMonth, addMonths(calendarMonth, 1)].forEach(m => {
            publicGet<Record<string, { min_price: number | null; available: boolean }>>(
                `/hotels/${selectedProperty.slug}/calendar?month=${format(m, 'yyyy-MM')}`
            )
                .then(data => { if (!cancelled) setDayRates(prev => ({ ...prev, ...data })); })
                .catch(() => { /* prices are optional */ });
        });
        return () => { cancelled = true; };
    }, [selectedProperty?.slug, calendarMonth]);

    // ── Transparent body for iframe ─────────────────────────────────────────
    useEffect(() => {
        document.body.style.backgroundColor = 'transparent';
        document.documentElement.style.backgroundColor = 'transparent';
        return () => {
            document.body.style.backgroundColor = '';
            document.documentElement.style.backgroundColor = '';
        };
    }, []);

    // ── Responsive ─────────────────────────────────────────────────────────
    useEffect(() => {
        const check = () => setViewportWidth(window.innerWidth);
        check();
        window.addEventListener('resize', check);
        return () => window.removeEventListener('resize', check);
    }, []);

    // ── Notify parent window when calendar, property list or guest picker is open for styling/stacking adjustments ──
    useEffect(() => {
        if (window.parent !== window) {
            const isOpen = isPropertyOpen || isCalendarOpen || isGuestOpen;
            window.parent.postMessage({ type: 'RESIZE_OVERLAY', open: isOpen }, PARENT_ORIGIN);
        }
    }, [isPropertyOpen, isCalendarOpen, isGuestOpen]);

    // ── Tell the host page how tall we are ──────────────────────────────────
    // The embed snippet sets the iframe height from RESIZE_SEARCH_WIDGET, so it
    // has to cover the bar plus whichever picker is open, or the picker is cut off.
    useEffect(() => {
        const root = widgetRef.current;
        if (window.parent === window || isLoading || !root) return;
        let sent = 0;
        let shrinkTimer: ReturnType<typeof setTimeout> | undefined;
        const measure = () => {
            let height = root.getBoundingClientRect().height;
            document.querySelectorAll('[data-radix-popper-content-wrapper]').forEach(el => {
                height = Math.max(height, el.getBoundingClientRect().bottom + 24);
            });
            return Math.ceil(height);
        };
        const post = (height: number) => {
            if (height <= 0 || height === sent) return;
            sent = height;
            window.parent.postMessage({ type: 'RESIZE_SEARCH_WIDGET', height }, PARENT_ORIGIN);
        };
        const update = () => {
            clearTimeout(shrinkTimer);
            const height = measure();
            if (height >= sent) post(height);
            // Going from one picker to the next must not make the page jump.
            else shrinkTimer = setTimeout(() => post(measure()), 200);
        };
        update();
        const resize = new ResizeObserver(update);
        resize.observe(root);
        const mutations = new MutationObserver(update);
        mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
        return () => {
            clearTimeout(shrinkTimer);
            resize.disconnect();
            mutations.disconnect();
        };
    }, [isLoading, chain]);

    // A picker can open below the fold of the host page: bring it into view.
    useEffect(() => {
        if (window.parent === window || !(isPropertyOpen || isCalendarOpen || isGuestOpen)) return;
        const timer = setTimeout(() => {
            document.querySelector('[data-radix-popper-content-wrapper]')
                ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }, 250);
        return () => clearTimeout(timer);
    }, [isPropertyOpen, isCalendarOpen, isGuestOpen]);

    // ── Search handler → redirect to hotel booking page ─────────────────────
    const handleSearch = () => {
        if (!selectedProperty) {
            setIsPropertyOpen(true);
            return;
        }
        // Require a valid date range before navigating to the property's rooms page.
        if (!checkInDate || !checkOutDate || checkOutDate <= checkInDate) {
            setIsCalendarOpen(true);
            return;
        }
        const params = new URLSearchParams();
        if (checkInDate) params.set('check_in', format(checkInDate, 'yyyy-MM-dd'));
        if (checkOutDate) params.set('check_out', format(checkOutDate, 'yyyy-MM-dd'));
        params.set('adults', adults.toString());
        params.set('children', children.toString());
        params.set('rooms', rooms.toString());
        params.set('guests', (adults + children).toString());

        const targetUrl = `${window.location.origin}/book/${selectedProperty.slug}/rooms?${params.toString()}`;

        if (window.parent !== window) {
            window.open(targetUrl, '_blank');
        } else {
            window.location.href = targetUrl;
        }
    };

    // Always the brand colour: the bar must not change colour with the chosen hotel.
    const primaryColor = previewColor || chain?.primary_color || '#d11026';

    const filteredProperties = (chain?.properties || []).filter(p =>
        p.name.toLowerCase().includes(propertySearch.toLowerCase()) ||
        (p.city || '').toLowerCase().includes(propertySearch.toLowerCase())
    );

    // ── Loading state ───────────────────────────────────────────────────────
    if (isLoading) {
        return (
            <div className="w-full flex items-center justify-center p-8">
                <Loader2 className="w-6 h-6 animate-spin text-indigo-500" />
            </div>
        );
    }

    if (!chain) {
        return (
            <div ref={widgetRef} className="w-full p-4">
                <div className="bg-white rounded-2xl border border-slate-200 p-4 flex flex-wrap items-center justify-center gap-3 text-sm text-slate-600">
                    Hotel search could not load.
                    <button onClick={loadChain} className="font-semibold text-slate-900 underline underline-offset-4">
                        Try again
                    </button>
                </div>
            </div>
        );
    }

    const chainName = chain.name;
    const canSearch = chain.properties.length >= SEARCHABLE_FROM;

    // ── Layout style → card classes (same vocabulary as the single-hotel widget) ──
    let cardClass = 'overflow-visible ';
    let cardStyle: React.CSSProperties = {};
    if (layout === 'minimal') {
        cardClass += 'bg-transparent';
    } else if (layout === 'classic') {
        cardClass += 'bg-white rounded-2xl border border-slate-200 shadow-[0_8px_30px_rgb(0,0,0,0.08)]';
    } else if (layout === 'floating') {
        cardClass += 'bg-white/90 backdrop-blur-2xl rounded-[28px] shadow-[0_30px_60px_-15px_rgba(0,0,0,0.2)] border border-white ring-1 ring-slate-900/5';
    } else if (layout === 'ota') {
        cardClass += 'rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.15)] p-1.5';
        cardStyle = { backgroundImage: `linear-gradient(135deg, ${primaryColor}, ${primaryColor}dd)` };
    } else if (layout === 'glassmorphism') {
        cardClass += 'bg-white/50 backdrop-blur-md border border-white/40 rounded-[28px] shadow-[0_8px_32px_0_rgba(31,38,135,0.10)]';
    } else if (layout === 'far') {
        cardClass += 'bg-white rounded-xl border border-slate-100 shadow-md';
    } else {
        // modern
        cardClass += 'bg-white rounded-2xl shadow-lg border border-slate-100';
    }
    // Custom background colour overrides the white card (minimal stays transparent,
    // ota keeps its brand gradient) — the inner input row stays white, so we add a
    // little padding to let the brand colour frame it (same trick as the OTA style).
    if (hasCustomBg && layout !== 'ota' && layout !== 'minimal') {
        cardStyle = { ...cardStyle, backgroundColor: bgColor };
        cardClass += ' p-1.5';
    }

    return (
        <div ref={widgetRef} className="light w-full font-sans p-2 lg:p-4">
            <style>{`
                .chain-btn {
                    background-color: ${primaryColor} !important;
                    color: white !important;
                    box-shadow: 0 4px 12px 0 ${primaryColor}30;
                    transition: all 0.2s ease-in-out;
                }
                .chain-btn:hover {
                    filter: brightness(1.08);
                    box-shadow: 0 6px 16px 0 ${primaryColor}40;
                }
                .chain-accent { color: ${primaryColor} !important; }
                .chain-border-focus:focus-within {
                    border-color: ${primaryColor} !important;
                    box-shadow: 0 0 0 2px ${primaryColor}22 !important;
                }
                .chain-radio-active {
                    border-color: ${primaryColor} !important;
                    background-color: ${primaryColor}15 !important;
                }
                .rdp-day_selected {
                    background-color: ${primaryColor} !important;
                    color: white !important;
                }
                .rdp-day_today:not(.rdp-day_selected) {
                    color: ${primaryColor} !important;
                    border-color: ${primaryColor}80 !important;
                }
                .rdp-day_selected.rdp-day_today,
                .rdp-day_selected.rdp-day_today span {
                    color: white !important;
                }

            `}</style>

            {/* ── Chain branding header ────────────────────────────────── */}
            <div className="flex items-center gap-2 mb-3 px-1">
                {chain?.logo_url ? (
                    <img src={chain.logo_url} alt={chainName} className="h-7 w-auto object-contain" />
                ) : (
                    <div
                        className="w-7 h-7 rounded-lg flex items-center justify-center"
                        style={{ backgroundColor: `${primaryColor}20` }}
                    >
                        <Building2 className="w-4 h-4" style={{ color: primaryColor }} />
                    </div>
                )}
                <span className="text-sm font-semibold text-slate-800">
                    {chainName}
                </span>

                <div className="flex items-center gap-1.5 ml-auto">
                    {showLoyalty && (
                        <span
                            className="hidden sm:inline-flex items-center gap-1 text-[10px] font-bold px-2 py-1 rounded-full"
                            style={{ backgroundColor: `${primaryColor}15`, color: primaryColor }}
                        >
                            ★ Members save more
                        </span>
                    )}
                    {showCount && (chain?.properties?.length ?? 0) > 0 && (
                        <span className="hidden sm:inline-flex items-center gap-1 text-[10px] font-bold px-2 py-1 rounded-full bg-slate-100 text-slate-500">
                            {chain!.properties.length} {chain!.properties.length === 1 ? 'property' : 'properties'}
                            {(chain?.city_count ?? 0) > 0 && ` · ${chain!.city_count} ${chain!.city_count === 1 ? 'city' : 'cities'}`}
                        </span>
                    )}
                </div>
            </div>

            {/* ── Main widget card ─────────────────────────────────────── */}
            <div className={cardClass} style={cardStyle}>
                <div className={cn(
                    'flex flex-col sm:flex-row bg-white rounded-2xl overflow-hidden',
                    !isMobile && 'divide-x divide-slate-100'
                )}>

                    {/* Property selector */}
                    <div className={cn('flex-1 min-w-0', isMobile && 'border-b border-slate-100')}>
                        <Popover open={isPropertyOpen} onOpenChange={setIsPropertyOpen}>
                            <PopoverTrigger asChild>
                                <button className="w-full h-16 px-4 flex items-center gap-3 hover:bg-slate-50/70 transition-colors rounded-tl-2xl rounded-bl-2xl text-left group">
                                    <div
                                        className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0"
                                        style={{ backgroundColor: `${primaryColor}15` }}
                                    >
                                        <MapPin className="w-4 h-4" style={{ color: primaryColor }} />
                                    </div>
                                    <div className="flex-1 min-w-0">
                                        <p className="text-[11px] font-medium text-slate-500 leading-none mb-1">
                                            Property
                                        </p>
                                        <p className={cn(
                                            'text-sm font-bold truncate leading-tight transition-colors',
                                            selectedProperty ? 'text-slate-800' : 'text-slate-500'
                                        )}>
                                            {selectedProperty ? selectedProperty.name : 'Select a property'}
                                        </p>
                                    </div>
                                    <ChevronDown className="w-4 h-4 text-slate-400 shrink-0 group-hover:text-slate-600 transition-colors" />
                                </button>
                            </PopoverTrigger>
                            <PopoverContent
                                className="w-80 max-w-[calc(100vw-1rem)] p-0 rounded-2xl shadow-2xl border border-slate-100 overflow-hidden"
                                align="start"
                                side="bottom"
                                avoidCollisions={false}
                                sideOffset={8}
                            >
                                {canSearch && (
                                <div className="p-3 border-b border-slate-100">
                                    <div className="flex items-center gap-2 bg-slate-50 rounded-xl px-3 py-2 border border-slate-100">
                                        <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                        <input
                                            autoFocus={!isMobile}
                                            placeholder="Search by hotel or city..."
                                            value={propertySearch}
                                            onChange={e => setPropertySearch(e.target.value)}
                                            className="flex-1 bg-transparent text-base sm:text-xs text-slate-700 placeholder:text-slate-400 focus:outline-none font-medium"
                                        />
                                        {propertySearch && (
                                            <button onClick={() => setPropertySearch('')}>
                                                <X className="w-3.5 h-3.5 text-slate-400 hover:text-slate-600" />
                                            </button>
                                        )}
                                    </div>
                                </div>
                                )}

                                {/* Property list */}
                                <div className="max-h-64 overflow-y-auto py-1">
                                    {filteredProperties.length === 0 ? (
                                        <div className="p-6 text-center text-xs text-slate-400">
                                            No properties found
                                        </div>
                                    ) : (
                                        filteredProperties.map(property => (
                                            <button
                                                key={property.hotel_id}
                                                onClick={() => {
                                                    setSelectedProperty(property);
                                                    setIsPropertyOpen(false);
                                                    setPropertySearch('');
                                                }}
                                                className={cn(
                                                    'w-full flex items-center gap-3 px-4 py-3 hover:bg-slate-50 transition-colors text-left',
                                                    selectedProperty?.hotel_id === property.hotel_id && 'chain-radio-active'
                                                )}
                                            >
                                                <div
                                                    className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0 overflow-hidden"
                                                    style={{ backgroundColor: `${primaryColor}15` }}
                                                >
                                                    {property.logo_url ? (
                                                        <img src={property.logo_url} alt="" className="w-full h-full object-cover" />
                                                    ) : (
                                                        <Building2 className="w-4 h-4" style={{ color: primaryColor }} />
                                                    )}
                                                </div>
                                                <div className="min-w-0 flex-1">
                                                    <p className="text-sm font-bold text-slate-800 truncate leading-tight">
                                                        {property.name}
                                                    </p>
                                                    {property.city && (
                                                        <p className="text-[10px] text-slate-400 font-medium flex items-center gap-1 mt-0.5">
                                                            <MapPin className="w-2.5 h-2.5" />
                                                            {property.city}
                                                        </p>
                                                    )}
                                                </div>
                                                {selectedProperty?.hotel_id === property.hotel_id && (
                                                    <div
                                                        className="w-2 h-2 rounded-full shrink-0"
                                                        style={{ backgroundColor: primaryColor }}
                                                    />
                                                )}
                                            </button>
                                        ))
                                    )}
                                </div>
                            </PopoverContent>
                        </Popover>
                    </div>

                    {/* Date picker */}
                    <div className={cn('flex-1 min-w-0', isMobile && 'border-b border-slate-100')}>
                        <Popover open={isCalendarOpen} onOpenChange={setIsCalendarOpen}>
                            <PopoverTrigger asChild>
                                <button className="w-full h-16 px-4 flex items-center gap-3 hover:bg-slate-50/70 transition-colors text-left group">
                                    <div
                                        className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0"
                                        style={{ backgroundColor: `${primaryColor}15` }}
                                    >
                                        <CalendarIcon className="w-4 h-4" style={{ color: primaryColor }} />
                                    </div>
                                    <div className="flex-1 min-w-0">
                                        <p className="text-[11px] font-medium text-slate-500 leading-none mb-1">
                                            Dates
                                        </p>
                                        <p className="text-sm font-bold text-slate-800 leading-none">
                                            {checkInDate ? format(checkInDate, 'dd MMM') : 'Check-in'}
                                            {' → '}
                                            {checkOutDate ? format(checkOutDate, 'dd MMM') : 'Check-out'}
                                        </p>
                                    </div>
                                </button>
                            </PopoverTrigger>
                            <PopoverContent
                                className="p-0 bg-white text-slate-800 rounded-2xl shadow-2xl border border-slate-100 overflow-hidden calendar-container"
                                style={{ width: isMobile ? 'calc(100vw - 32px)' : 'auto', maxWidth: '720px' }}
                                align="center"
                                side="bottom"
                                avoidCollisions={false}
                                sideOffset={8}
                            >
                                <div className="px-4 pt-4 pb-3 border-b border-slate-100 flex items-center justify-between">
                                    <div>
                                        <p className="text-sm font-semibold text-slate-900">Select dates</p>
                                        <p className="text-[11px] text-slate-400 mt-0.5">Tap check-in, then check-out</p>
                                    </div>
                                    <button
                                        onClick={() => setIsCalendarOpen(false)}
                                        className="p-1.5 rounded-lg hover:bg-slate-100 transition-colors"
                                    >
                                        <X className="w-4 h-4 text-slate-500" />
                                    </button>
                                </div>
                                <div className="p-3">
                                    <Calendar
                                        mode="range"
                                        showOutsideDays={false}
                                        onMonthChange={(m: Date) => setCalendarMonth(startOfMonth(m))}
                                        numberOfMonths={monthsShown}
                                        selected={{ from: checkInDate, to: checkOutDate }}
                                        onSelect={(_range: any, day: Date) => {
                                            const stay = nextStay(checkInDate, checkOutDate, day);
                                            setCheckInDate(stay.from);
                                            setCheckOutDate(stay.to);
                                            if (stay.to) setIsCalendarOpen(false);
                                        }}
                                        disabled={(date: Date) => date < new Date(new Date().setHours(0, 0, 0, 0))}
                                        className="p-0"
                                        classNames={{
                                            cell: 'h-9 w-9 sm:h-11 sm:w-11 text-center text-xs p-0 relative focus-within:relative focus-within:z-20',
                                            day: 'h-9 w-9 sm:h-11 sm:w-11 p-0 font-normal group aria-selected:opacity-100 hover:bg-slate-100 rounded-xl transition-all',
                                            day_selected: 'font-semibold',
                                            day_today: 'font-semibold underline underline-offset-4',
                                            head_cell: 'text-slate-500 font-medium text-[11px] w-9 sm:w-11 pb-2 text-center',
                                            caption: 'flex justify-center pt-1 pb-3 relative items-center',
                                            caption_label: 'text-sm font-semibold text-slate-900',
                                            nav_button: 'h-8 w-8 text-slate-600 rounded-md hover:bg-slate-100 transition-colors flex items-center justify-center p-0',
                                            months: 'flex flex-col items-center md:items-start md:flex-row space-y-3 md:space-x-4 md:space-y-0',
                                        }}
                                        modifiersStyles={{
                                            selected: { backgroundColor: primaryColor, color: '#fff' },
                                        }}
                                        components={{
                                            DayContent: ({ date, activeModifiers }: any) => {
                                                const todayObj = new Date(new Date().setHours(0, 0, 0, 0));
                                                const isPast = date < todayObj || !!activeModifiers?.outside;
                                                
                                                if (!selectedProperty) {
                                                    return (
                                                        <div className="flex flex-col items-center justify-center h-full w-full p-0.5">
                                                            <span className="text-[13px] font-medium leading-none">{date.getDate()}</span>
                                                        </div>
                                                    );
                                                }
                                                
                                                // Real per-day lowest rate from the property's calendar.
                                                const day = dayRates[format(date, 'yyyy-MM-dd')];
                                                const soldOut = !isPast && day && !day.available;
                                                const price = !isPast && showPrice && day?.available ? day.min_price : null;
                                                return (
                                                    <div className="flex flex-col items-center justify-center h-full w-full p-0.5">
                                                        <span className={cn('text-[13px] font-medium leading-none', soldOut && 'text-slate-400')}>{date.getDate()}</span>
                                                        {soldOut ? (
                                                            <span className="text-[11px] leading-none mt-1 text-slate-400">✕</span>
                                                        ) : price ? (
                                                            <span className="text-[11px] font-medium leading-none mt-1 text-emerald-700 group-aria-selected:text-white">
                                                                {price >= 10000 ? `${(price / 1000).toFixed(1).replace(/\.0$/, '')}k` : Math.round(price).toLocaleString('en-IN')}
                                                            </span>
                                                        ) : null}
                                                    </div>
                                                );
                                            }
                                        }}
                                    />
                                    {selectedProperty && (
                                        <div className="border-t border-slate-100 pt-3 mt-2 text-center text-xs text-slate-500">
                                            Lowest nightly rate shown under each date · ✕ sold out · final price confirmed on the next step
                                        </div>
                                    )}
                                </div>
                            </PopoverContent>
                        </Popover>
                    </div>

                    {/* Guests picker */}
                    <div className={cn('flex-1 min-w-0', isMobile && 'border-b border-slate-100')}>
                        <Popover open={isGuestOpen} onOpenChange={setIsGuestOpen}>
                            <PopoverTrigger asChild>
                                <button className="w-full h-16 px-4 flex items-center gap-3 hover:bg-slate-50/70 transition-colors text-left group">
                                    <div
                                        className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0"
                                        style={{ backgroundColor: `${primaryColor}15` }}
                                    >
                                        <Users className="w-4 h-4" style={{ color: primaryColor }} />
                                    </div>
                                    <div className="flex-1 min-w-0">
                                        <p className="text-[11px] font-medium text-slate-500 leading-none mb-1">
                                            Guests & Rooms
                                        </p>
                                        <p className="text-sm font-bold text-slate-800 leading-none">
                                            {adults + children} Guest{adults + children !== 1 ? 's' : ''}, {rooms} Room{rooms !== 1 ? 's' : ''}
                                        </p>
                                    </div>
                                </button>
                            </PopoverTrigger>
                            <PopoverContent
                                className="w-80 max-w-[calc(100vw-1rem)] p-6 bg-white text-slate-800 border-slate-100 shadow-2xl rounded-3xl"
                                align="center"
                                side="bottom"
                                avoidCollisions={false}
                            >
                                <div className="space-y-5">
                                    {[
                                        { label: 'Rooms', sub: 'Total rooms', value: rooms, setValue: setRooms, min: 1, max: 5 },
                                        { label: 'Adults', sub: 'Ages 13+', value: adults, setValue: setAdults, min: 1, max: 10 },
                                        { label: 'Children', sub: 'Ages 0–12', value: children, setValue: setChildren, min: 0, max: 6 },
                                    ].map(({ label, sub, value, setValue, min, max }) => (
                                        <div key={label} className="flex items-center justify-between">
                                            <div>
                                                <p className="font-bold text-sm text-slate-900">{label}</p>
                                                <p className="text-xs text-slate-500">{sub}</p>
                                            </div>
                                            <div className="flex items-center gap-3 bg-slate-50 p-1 rounded-xl border border-slate-100">
                                                <Button
                                                    variant="ghost"
                                                    size="icon"
                                                    className="h-8 w-8 rounded-lg hover:bg-white hover:shadow-sm"
                                                    onClick={() => setValue(v => Math.max(min, v - 1))}
                                                    disabled={value <= min}
                                                >
                                                    <Minus className="h-3 w-3" />
                                                </Button>
                                                <span className="w-5 text-center text-sm font-black text-slate-900">{value}</span>
                                                <Button
                                                    variant="ghost"
                                                    size="icon"
                                                    className="h-8 w-8 rounded-lg hover:bg-white hover:shadow-sm"
                                                    onClick={() => setValue(v => Math.min(max, v + 1))}
                                                    disabled={value >= max}
                                                >
                                                    <Plus className="h-3 w-3" />
                                                </Button>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </PopoverContent>
                        </Popover>
                    </div>

                    {/* Search button */}
                    <div className="flex items-center p-2.5 shrink-0">
                        <button
                            onClick={handleSearch}
                            className="chain-btn h-11 px-6 rounded-xl font-bold text-sm transition-all active:scale-95 shadow-md flex items-center gap-2 w-full sm:w-auto justify-center"
                        >
                            <Search className="w-4 h-4" />
                            {isMobile ? 'Search' : 'Check Availability'}
                        </button>
                    </div>
                </div>

                {/* Required field hint */}
                {!selectedProperty && (
                    <div className={cn(
                        'px-4 py-2 text-xs font-medium flex items-center gap-1',
                        layout === 'ota' ? 'text-white' : 'text-slate-600'
                    )}>
                        <MapPin className="w-3 h-3" />
                        Please select a property to continue
                    </div>
                )}
            </div>
        </div>
    );
}
