import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useParams } from 'react-router-dom';
import { format } from 'date-fns';
import { Building2, ChevronDown, MapPin, X } from 'lucide-react';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/core/lib/utils';
import { useGuestPreferences, type CurrencyCode } from '@/core/contexts/GuestPreferencesContext';
import { FARWidget } from '@/guest_booking/components/public/FARWidget';
import { PropertyList } from '@/guest_booking/components/public/PropertyList';
import { RoomSearchHeader } from '@/guest_booking/components/public/booking/RoomSearchHeader';
import { calendarThemeCss, isLightColor } from '@/guest_booking/calendarTheme';
import { fetchChain, useStayOffers, type ChainInfo, type ChainProperty } from '@/guest_booking/chain';
import { hasLoader, isPlainIframe, useChainEmbed } from '@/guest_booking/chainEmbed';
import { defaultStay, stayProblem } from '@/guest_booking/dates';

const NO_PROPERTIES: ChainProperty[] = [];

/**
 * The single-hotel search bar with a hotel picker in front. Embedded through
 * widget-v3.js, or as the plain iframe that older sites still use.
 */
export default function ChainBookingWidget() {
    const { chainSlug } = useParams<{ chainSlug: string }>();
    const widgetRef = useRef<HTMLDivElement>(null);

    const [chain, setChain] = useState<ChainInfo | null>(null);
    const [isLoading, setIsLoading] = useState(true);

    const [selected, setSelected] = useState<ChainProperty | null>(null);
    const [checkInDate, setCheckInDate] = useState<Date | undefined>(() => defaultStay().from);
    const [checkOutDate, setCheckOutDate] = useState<Date | undefined>(() => defaultStay().to);
    const datesPicked = useRef(false);
    const [adults, setAdults] = useState(2);
    const [children, setChildren] = useState(0);
    const [rooms, setRooms] = useState(1);

    const [isPropertyOpen, setIsPropertyOpen] = useState(false);
    const [isCalendarOpen, setIsCalendarOpen] = useState(false);
    const [isGuestOpen, setIsGuestOpen] = useState(false);
    const isOpen = isPropertyOpen || isCalendarOpen || isGuestOpen;

    // An open phone sheet widens the iframe to the whole screen: that is no
    // reason to switch to the desktop pickers, so the width waits until it closes.
    const [width, setWidth] = useState(() => window.innerWidth);
    useEffect(() => {
        if (isOpen) return;
        const update = () => setWidth(window.innerWidth);
        window.addEventListener('resize', update);
        return () => window.removeEventListener('resize', update);
    }, [isOpen]);
    const isMobile = width < 640;

    // Integration's Live Preview passes unsaved settings as preview_* params.
    const params = new URLSearchParams(window.location.search);
    const setting = (key: string, saved?: string | null) => params.get(`preview_${key}`) || saved || '';
    const toggle = (key: string, saved?: boolean) => {
        const value = params.get(`preview_${key}`);
        return value !== null ? value !== 'false' && value !== '0' : saved !== false;
    };
    // Always the brand colour: the bar must not change colour with the hotel.
    const primaryColor = setting('primary_color', chain?.primary_color) || '#4f46e5';
    const bgColor = setting('bg_color', chain?.widget_bg_color) || '#ffffff';
    const theme = setting('theme', chain?.widget_theme) || 'light';
    const savedLayout = setting('layout', chain?.widget_layout) || 'modern';
    // Only the loader can pin the bar to the guest's screen.
    const layout = savedLayout === 'floating' && !hasLoader() ? 'modern' : savedLayout;
    const showPrice = toggle('show_price', chain?.widget_show_price);
    const showLoyalty = !!chain?.loyalty_enabled && toggle('show_loyalty', chain?.widget_show_loyalty);
    const showCount = toggle('show_count', chain?.widget_show_property_count);
    const isCompact = layout === 'far';
    const isOta = layout === 'ota';

    const properties = chain?.properties || NO_PROPERTIES;

    const selectProperty = useCallback((property: ChainProperty) => {
        setSelected(property);
        setIsPropertyOpen(false);
        if (!datesPicked.current) {
            const stay = defaultStay(property);
            setCheckInDate(stay.from);
            setCheckOutDate(stay.to);
        }
    }, []);

    const loadChain = useCallback(() => {
        if (!chainSlug) return;
        setIsLoading(true);
        fetchChain(chainSlug)
            .then(data => {
                setChain(data);
                if (data.properties?.length === 1) selectProperty(data.properties[0]);
            })
            .catch(() => { /* the bar offers "Try again" */ })
            .finally(() => setIsLoading(false));
    }, [chainSlug, selectProperty]);
    useEffect(loadChain, [loadChain]);

    // Calendar prices are in the hotel's own currency.
    const { setBaseCurrency } = useGuestPreferences();
    useEffect(() => {
        if (selected?.currency) setBaseCurrency(selected.currency as CurrencyCode);
    }, [selected?.currency]);  // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        const surfaces = [document.body, document.documentElement];
        surfaces.forEach(el => { el.style.backgroundColor = 'transparent'; });
        return () => surfaces.forEach(el => { el.style.backgroundColor = ''; });
    }, []);

    const stay = { from: checkInDate, to: checkOutDate, adults, children, rooms };
    const offers = useStayOffers(properties, stay, isPropertyOpen || isCompact);
    // One "from" price only makes sense when every hotel sells in one currency.
    const fromPrice = useMemo(() => {
        if (new Set(properties.map(p => p.currency)).size > 1) return 0;
        const prices = Object.values(offers).flatMap(o => ('price' in o ? [o.price] : []));
        return prices.length ? Math.min(...prices) : 0;
    }, [offers, properties]);

    useChainEmbed(widgetRef, { ready: !isLoading, layout: chain ? layout : 'modern', open: isOpen, sheet: isMobile });

    const openRooms = (property: ChainProperty, from: Date, to: Date) => {
        const query = new URLSearchParams({
            check_in: format(from, 'yyyy-MM-dd'),
            check_out: format(to, 'yyyy-MM-dd'),
            adults: String(adults),
            children: String(children),
            rooms: String(rooms),
            guests: String(adults + children),
        });
        const url = `${window.location.origin}/book/${property.slug}/rooms?${query}`;
        if (window.parent !== window) window.open(url, '_blank');
        else window.location.href = url;
    };

    const datesReady = !!checkInDate && !!checkOutDate && checkOutDate > checkInDate;
    const problem = selected && datesReady ? stayProblem(checkInDate, checkOutDate, selected) : null;

    const handleSearch = () => {
        if (!selected) setIsPropertyOpen(true);
        else if (!datesReady || problem) setIsCalendarOpen(true);
        else openRooms(selected, checkInDate, checkOutDate);
    };

    if (isLoading) {
        return (
            <div className="light w-full p-2 lg:p-4" role="status" aria-label="Loading hotel search">
                <div className="w-full max-w-6xl mx-auto h-[76px] rounded-xl bg-slate-100 animate-pulse" />
            </div>
        );
    }

    if (!chain) {
        return (
            <div ref={widgetRef} className="light w-full p-4">
                <div className="bg-white rounded-2xl border border-slate-200 p-4 flex flex-wrap items-center justify-center gap-3 text-sm text-slate-600">
                    Hotel search could not load.
                    <button onClick={loadChain} className="font-semibold text-slate-900 underline underline-offset-4">
                        Try again
                    </button>
                </div>
            </div>
        );
    }

    const list = (
        <PropertyList
            properties={properties}
            selectedId={selected?.hotel_id}
            onSelect={property => {
                if (!isCompact) return selectProperty(property);
                // Compact has no date fields: go straight to the hotel's rooms.
                setIsPropertyOpen(false);
                const first = defaultStay(property);
                openRooms(property, first.from, first.to);
            }}
            primaryColor={primaryColor}
            offers={offers}
            showPrice={showPrice}
            isMobile={isMobile}
            listClassName={isMobile ? 'flex-1 min-h-0' : 'max-h-72'}
        />
    );

    // Same surfaces as the date and guest pickers: popover, or a sheet on phones.
    const propertyPicker = isMobile
        ? isPropertyOpen && createPortal(
            <div
                className="fixed inset-0 z-[2147483646] bg-black/40 flex flex-col justify-end"
                role="dialog"
                aria-modal="true"
                aria-label="Choose a hotel"
                onClick={() => setIsPropertyOpen(false)}
            >
                <div
                    className="bg-white rounded-t-3xl shadow-2xl flex flex-col w-full max-w-lg mx-auto max-h-[92dvh] pb-[max(0.75rem,env(safe-area-inset-bottom))] animate-in slide-in-from-bottom duration-200"
                    onClick={e => e.stopPropagation()}
                >
                    <div className="px-4 pt-4 pb-3 border-b border-slate-100 flex items-center justify-between shrink-0">
                        <p className="text-sm font-semibold text-slate-900">Choose a hotel</p>
                        <button type="button" onClick={() => setIsPropertyOpen(false)} className="p-1.5 rounded-lg hover:bg-slate-100 transition-colors" aria-label="Close">
                            <X className="w-4 h-4 text-slate-500" />
                        </button>
                    </div>
                    {list}
                </div>
            </div>,
            document.body,
        )
        : (
            <PopoverContent
                className="w-[340px] max-w-[calc(100vw-1rem)] p-0 bg-white rounded-2xl shadow-2xl border border-slate-100 overflow-hidden"
                align={isCompact ? 'end' : 'start'}
                sideOffset={8}
                avoidCollisions={!isPlainIframe()}
                collisionPadding={8}
            >
                {list}
            </PopoverContent>
        );

    const propertyField = (
        <Popover open={isPropertyOpen} onOpenChange={setIsPropertyOpen}>
            <PopoverTrigger asChild>
                <button
                    type="button"
                    className={cn(
                        'w-full flex items-center text-left bg-white relative',
                        isOta
                            ? 'gap-2 sm:gap-3 px-3 sm:px-4 h-[64px] rounded-lg hover:bg-slate-50 transition-colors'
                            : 'gap-3 px-4 h-[68px] rounded-[20px] border transition-all duration-300 hover:shadow-[0_8px_20px_rgba(0,0,0,0.06)] hover:-translate-y-0.5',
                    )}
                    style={isOta ? undefined : {
                        borderColor: isPropertyOpen ? primaryColor : 'rgba(226, 232, 240, 0.6)',
                        boxShadow: isPropertyOpen ? `0 0 0 4px ${primaryColor}15` : undefined,
                    }}
                >
                    {isOta ? <MapPin className="w-5 h-5 text-slate-400 shrink-0" /> : (
                        <span className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0" style={{ backgroundColor: `${primaryColor}15`, color: primaryColor }}>
                            <MapPin className="w-5 h-5" />
                        </span>
                    )}
                    <span className="min-w-0 flex-1">
                        <span className={cn('block', isOta ? 'text-[11px] font-medium text-slate-500 leading-4' : 'text-[10px] font-black text-slate-400 uppercase tracking-widest')}>Hotel</span>
                        <span className={cn('block truncate', isOta ? 'text-[15px] font-semibold leading-5' : 'text-sm font-extrabold', selected ? 'text-slate-900' : 'text-slate-600')}>
                            {selected ? selected.name : 'Select a hotel'}
                        </span>
                    </span>
                    <ChevronDown className={cn('w-4 h-4 text-slate-400 shrink-0 transition-transform', isPropertyOpen && 'rotate-180')} />
                </button>
            </PopoverTrigger>
            {propertyPicker}
        </Popover>
    );

    return (
        <div ref={widgetRef} className="light w-full font-sans p-2 lg:p-4 scroll-mt-20">
            <style>{calendarThemeCss(theme, primaryColor, bgColor)}</style>
            {/* A plain iframe can end below the guest's screen: start phone sheets at its top. */}
            {isPlainIframe() && <style>{'[aria-modal="true"] { justify-content: flex-start !important; }'}</style>}

            {/* A pinned or compact bar has no room for the brand line. */}
            {!isCompact && layout !== 'floating' && (
                <div className="max-w-6xl mx-auto flex items-center gap-2 mb-3 px-1">
                    {chain.logo_url ? (
                        <img src={chain.logo_url} alt={chain.name} className="h-7 w-auto object-contain" />
                    ) : (
                        <span className="w-7 h-7 rounded-lg flex items-center justify-center" style={{ backgroundColor: `${primaryColor}20` }}>
                            <Building2 className="w-4 h-4" style={{ color: primaryColor }} />
                        </span>
                    )}
                    <span className="text-sm font-semibold text-slate-800">{chain.name}</span>
                    <span className="hidden sm:flex items-center gap-1.5 ml-auto text-xs font-medium">
                        {showLoyalty && (
                            <span className="px-2 py-1 rounded-full" style={{ backgroundColor: `${primaryColor}15`, color: primaryColor }}>
                                ★ Members save more
                            </span>
                        )}
                        {showCount && properties.length > 0 && (
                            <span className="px-2 py-1 rounded-full bg-slate-100 text-slate-600">
                                {properties.length} {properties.length === 1 ? 'hotel' : 'hotels'}
                                {!!chain.city_count && ` · ${chain.city_count} ${chain.city_count === 1 ? 'city' : 'cities'}`}
                            </span>
                        )}
                    </span>
                </div>
            )}

            {isCompact ? (
                <Popover open={isPropertyOpen} onOpenChange={setIsPropertyOpen}>
                    <PopoverAnchor asChild>
                        <div className="max-w-5xl mx-auto">
                            <FARWidget
                                startingPrice={showPrice ? fromPrice : 0}
                                primaryHex={primaryColor}
                                bgColor={bgColor}
                                config={{ currency: properties[0]?.currency }}
                                handleSearch={() => setIsPropertyOpen(true)}
                            />
                        </div>
                    </PopoverAnchor>
                    {propertyPicker}
                </Popover>
            ) : (
                <RoomSearchHeader
                    leading={propertyField}
                    note={selected && problem ? `${selected.name}: ${problem.toLowerCase()}. Please change your dates.` : null}
                    searchType="room"
                    setSearchType={() => {}}
                    checkInDate={checkInDate}
                    setCheckInDate={d => { datesPicked.current = true; setCheckInDate(d); }}
                    checkOutDate={checkOutDate}
                    setCheckOutDate={d => { datesPicked.current = true; setCheckOutDate(d); }}
                    adults={adults}
                    setAdults={setAdults}
                    children={children}
                    setChildren={setChildren}
                    roomsCount={rooms}
                    setRoomsCount={setRooms}
                    promoCode=""
                    setPromoCode={() => {}}
                    isCalendarOpen={isCalendarOpen}
                    setIsCalendarOpen={setIsCalendarOpen}
                    isGuestOpen={isGuestOpen}
                    setIsGuestOpen={setIsGuestOpen}
                    flexibleDates={false}
                    setFlexibleDates={() => {}}
                    themeColor={primaryColor}
                    isMobile={isMobile}
                    startingPrice={0}
                    handleSearch={handleSearch}
                    hotelSlug={selected?.slug}
                    showPrices={showPrice}
                    hideAdvancedOptions
                    layoutStyle={layout}
                    minNights={selected?.min_nights || 1}
                    advancePurchaseDays={selected?.advance_purchase_days || 0}
                    showPromoCode={false}
                    showPackages={false}
                    showFlexibleDates={false}
                    bgColor={bgColor}
                    isBgLight={isLightColor(bgColor)}
                    monthsShown={width < 900 ? 1 : 2}
                    avoidCollisions={!isPlainIframe()}
                />
            )}
        </div>
    );
}
