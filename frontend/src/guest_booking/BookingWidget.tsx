import { useState, useEffect, useRef } from 'react';
import { useParams } from 'react-router-dom';
import { format, addDays } from 'date-fns';
import { useGuestPreferences, type CurrencyCode } from '@/core/contexts/GuestPreferencesContext';

import { RoomSearchHeader } from '@/guest_booking/components/public/booking/RoomSearchHeader';
import { FARWidget } from '@/guest_booking/components/public/FARWidget';
import { PARENT_ORIGIN, embedAllowed } from '@/guest_booking/embed';
import { calendarThemeCss, isLightColor } from '@/guest_booking/calendarTheme';


const API_BASE_URL = window.location.hostname.includes('staybooker.ai')
    ? 'https://api.staybooker.ai/api/v1'
    : (import.meta.env.VITE_API_URL as string | undefined) || 'https://ai-basedbooking-engine-production.up.railway.app/api/v1';

// A dropped request must not leave guests on the default colours: try twice.
async function fetchConfig(url: string, retries = 1): Promise<any> {
    try {
        const res = await fetch(url);
        if (res.ok) return await res.json();
    } catch { /* retried below */ }
    if (retries <= 0) return {};
    await new Promise(resolve => setTimeout(resolve, 800));
    return fetchConfig(url, retries - 1);
}

export default function BookingWidget() {
    const { hotelSlug } = useParams<{ hotelSlug: string }>();
    const [config, setConfig] = useState<any>(null);
    // 0 = abhi pata nahi; kabhi bhi fake placeholder price guest ko mat dikhao
    const [startingPrice, setStartingPrice] = useState<number>(0);
    // Add refresh trigger for SSE updates
    const [refreshTrigger, setRefreshTrigger] = useState(0);

    // SSE Listener for real-time config & rate updates
    useEffect(() => {
        if (!hotelSlug) return;
        let es: EventSource | null = null;

        fetch(`${API_BASE_URL}/public/hotels/${hotelSlug}`)
            .then(res => res.json())
            .then(hotel => {
                if (hotel?.id) {
                    es = new EventSource(`${API_BASE_URL}/public/hotels/${hotel.id}/rate-updates`);
                    es.onmessage = (event) => {
                        try {
                            const data = JSON.parse(event.data);
                            if (data.type === 'hotel_update' || data.type === 'rate_update') {
                                setRefreshTrigger(t => t + 1);
                            }
                        } catch (_) {}
                    };
                }
            })
            .catch(() => {});

        return () => {
            if (es) es.close();
        };
    }, [hotelSlug]);

    // Calendar prices are in the hotel's own currency.
    const { setBaseCurrency } = useGuestPreferences();
    useEffect(() => {
        if (config?.currency) setBaseCurrency(config.currency as CurrencyCode);
    }, [config?.currency]);  // eslint-disable-line react-hooks/exhaustive-deps

    // Fetch Widget Configuration and Starting Price
    useEffect(() => {
        if (!hotelSlug) return;

        // Fetch config and rooms in parallel
        const checkInStr = format(new Date(), 'yyyy-MM-dd');
        const checkOutStr = format(addDays(new Date(), 1), 'yyyy-MM-dd');
        Promise.all([
            fetchConfig(`${API_BASE_URL}/public/hotels/slug/${hotelSlug}/widget-config`),
            fetch(`${API_BASE_URL}/public/hotels/${hotelSlug}/rooms?check_in=${checkInStr}&check_out=${checkOutStr}`).then(res => res.ok ? res.json() : [])
        ]).then(([configData, rooms]) => {
            setConfig(configData);
            
            if (rooms && rooms.length > 0) {
                let lowest = Infinity;
                const featuredRoomId = configData.featured_room_type_id;
                const featuredRoom = featuredRoomId && featuredRoomId !== 'lowest' 
                    ? rooms.find((r: any) => r.id === featuredRoomId) 
                    : null;
                    
                if (featuredRoom) {
                    featuredRoom.rate_options?.forEach((o: any) => {
                        if (o.price_per_night < lowest) lowest = o.price_per_night;
                    });
                } else {
                    rooms.forEach((r: any) => {
                        r.rate_options?.forEach((o: any) => {
                            if (o.price_per_night < lowest) lowest = o.price_per_night;
                        });
                    });
                }
                
                if (lowest !== Infinity && lowest > 0) {
                    setStartingPrice(lowest);
                }
                
                // Extract unique room types for the filter dropdown
                const seen = new Set<string>();
                const types: Array<{ id: string; name: string }> = [];
                rooms.forEach((r: any) => {
                    if (r.id && r.name && !seen.has(r.id)) {
                        seen.add(r.id);
                        types.push({ id: r.id, name: r.name });
                    }
                });
                setRoomTypes(types);
            }
        }).catch(err => {
            console.error("Failed to fetch widget data:", err);
            setConfig({});
        });
    }, [hotelSlug, refreshTrigger]);

    // Ensure iframe body is transparent and hide scrollbars
    useEffect(() => {
        document.body.style.backgroundColor = 'transparent';
        document.documentElement.style.backgroundColor = 'transparent';
        document.body.style.overflowY = 'hidden';
        document.documentElement.style.overflowY = 'hidden';
        return () => {
            document.body.style.backgroundColor = '';
            document.documentElement.style.backgroundColor = '';
            document.body.style.overflowY = '';
            document.documentElement.style.overflowY = '';
        };
    }, []);

    // State
    const [checkInDate, setCheckInDate] = useState<Date | undefined>(new Date());
    const [checkOutDate, setCheckOutDate] = useState<Date | undefined>(addDays(new Date(), 1));
    const [roomsCount, setRoomsCount] = useState(1);
    const [adults, setAdults] = useState(2);
    const [children, setChildren] = useState(0);
    const [promoCode, setPromoCode] = useState('');
    const [searchType, setSearchType] = useState<'room' | 'package'>('room');
    const [flexibleDates, setFlexibleDates] = useState(false);
    // Room types extracted from rooms fetch — for filter dropdown
    const [roomTypes, setRoomTypes] = useState<Array<{ id: string; name: string }>>([]);
    const [selectedRoomTypeId, setSelectedRoomTypeId] = useState<string>('');

    // Apply advance_purchase_days from config once loaded. Default selection is
    // always 1 night — min_nights is a minimum-stay rule enforced when the guest
    // actually picks dates (see RoomSearchHeader's onSelect and handleSearch
    // below), not a default range to pre-select on load. Pre-selecting the full
    // min_nights span made the calendar look like it had auto-extended the
    // guest's stay (e.g. a 5-night min showed 23→28 instead of 23→24).
    useEffect(() => {
        if (!config) return;
        const advanceDays = config.advance_purchase_days ?? 0;
        const newCheckIn = addDays(new Date(), advanceDays);
        setCheckInDate(newCheckIn);
        setCheckOutDate(addDays(newCheckIn, 1));
    }, [config?.advance_purchase_days]); // eslint-disable-line react-hooks/exhaustive-deps

    // Calendar UI State
    const [isCalendarOpen, setIsCalendarOpen] = useState(false);
    const [isGuestOpen, setIsGuestOpen] = useState(false);
    const [isMobile, setIsMobile] = useState(false);

    const pickerOpenRef = useRef(false);
    pickerOpenRef.current = isCalendarOpen || isGuestOpen;

    // Refs — declared before effects that use them
    const widgetRef = useRef<HTMLDivElement>(null);
    const lastHeightRef = useRef(0);

    // Use ResizeObserver on the widget's own container — not window.innerWidth —
    // so that breakpoints work correctly when embedded in any host site iframe.
    useEffect(() => {
        const el = widgetRef.current;
        if (!el) return;
        const ro = new ResizeObserver((entries) => {
            // An open phone sheet widens the iframe to the whole screen: that is
            // no reason to switch to the desktop pickers.
            if (pickerOpenRef.current) return;
            const w = entries[0]?.contentRect.width ?? el.getBoundingClientRect().width;

            setIsMobile(w < 640);
        });
        ro.observe(el);
        // Initial measure
        const w = el.getBoundingClientRect().width;
        if (w > 0) { setIsMobile(w < 640); }
        return () => ro.disconnect();
        // The widget renders a skeleton until config arrives, so widgetRef is
        // null on first mount — re-run once the real container exists, or
        // isMobile stays false forever and phones get the desktop calendar.
    }, [!!config]);  // eslint-disable-line react-hooks/exhaustive-deps

    // Notify parent window when calendar or guest picker is open for styling/stacking adjustments

    // Loader ko apni asli content height bhejte rehte hain — hardcoded iframe
    // heights ki jagah har layout/breakpoint pe exact fit. Popovers fixed-position
    // hote hain isliye unka bottom alag se max() mein lete hain.
    // debouncePostHeight: height change hone par sirf ek postMessage bhejo,
    // loop nahi — ResizeObserver → iframe resize → layout change → observer loop
    // rokne ke liye 80ms debounce use karo.
    const postHeightRafRef = useRef<number>(0);
    const postHeight = () => {
        if (window.parent === window) return;
        cancelAnimationFrame(postHeightRafRef.current);
        postHeightRafRef.current = requestAnimationFrame(() => {
            const widgetEl = document.getElementById('widget-main-container');
            // We must find the actual visual container (e.g. RoomSearchHeader or FARWidget)
            // because the <style> tags injected above have a height of 0.
            const mainContainer = widgetEl ? Array.from(widgetEl.children).find(c => c.tagName !== 'STYLE') : null;
            
            const baseHeight = mainContainer
                ? mainContainer.getBoundingClientRect().height + 48 // +48px for box-shadow & bottom margins
                : document.body.scrollHeight;

            let overlayHeight = baseHeight;
            document.querySelectorAll('[data-radix-popper-content-wrapper]').forEach((el) => {
                overlayHeight = Math.max(overlayHeight, el.getBoundingClientRect().bottom + 16);
            });

            overlayHeight = Math.ceil(overlayHeight);
            const finalBaseHeight = Math.ceil(baseHeight);

            // 4px threshold — 2px se kam tha isliye SubPixel animations pe bhi fire hota tha
            if (Math.abs(overlayHeight - lastHeightRef.current) < 4) return;
            lastHeightRef.current = overlayHeight;

            window.parent.postMessage({
                type: 'WIDGET_HEIGHT',
                height: overlayHeight,
                baseHeight: finalBaseHeight
            }, PARENT_ORIGIN);
        });
    };

    // Turned off in Integration, or embedded on a site the hotel has not allowed.
    // The dashboard preview keeps showing it.
    const isOff = !!config && !new URLSearchParams(window.location.search).has('preview_layout')
        && (config.widget_enabled === false || !embedAllowed(config.allowed_domains));

    // Ready + height reporting
    useEffect(() => {
        if (window.parent === window) return;
        if (isOff) {
            window.parent.postMessage({ type: 'WIDGET_DISABLED' }, PARENT_ORIGIN);
            return;
        }
        // The layout lets the loader pin a floating bar to the guest's screen.
        window.parent.postMessage({ type: 'WIDGET_READY', layout: config?.widget_layout }, PARENT_ORIGIN);
        const raf = requestAnimationFrame(postHeight);
        const ro = new ResizeObserver(() => requestAnimationFrame(postHeight));
        ro.observe(document.body);
        return () => {
            cancelAnimationFrame(raf);
            ro.disconnect();
        };
    }, [config, isOff]);

    useEffect(() => {
        if (window.parent === window) return;
        const isOpen = isCalendarOpen || isGuestOpen;

        // RESIZE_OVERLAY pehle bhejo — widget-v3.js turant iframe ko
        // position:fixed + provisionalOpenHeight (550px) kar deta hai.
        // On phones the date and guest pickers are full-screen bottom sheets: ask the
        // loader to make the iframe cover the viewport so it isn't squeezed
        // into the little box where the search bar sits.
        const sheet = isMobile && isOpen;
        window.parent.postMessage({ type: 'RESIZE_OVERLAY', open: isOpen, sheet }, PARENT_ORIGIN);
        if (sheet) return;

        if (isOpen) {
            // Calendar/guest picker ke liye ek accurate measurement bhejo.
            //
            // KEY FIX: baseHeight = sirf widget bar height (isMobile ? compact : bar).
            // widget-v3.js 'barHeight' ko baseHeight se update karta hai.
            // Agar hum overlayHeight ko baseHeight se bhejein toh scroll/resize
            // pe applyHeights() barHeight badi samajh ke height chhoti nahi karega.
            // YAHI shaking ka root cause tha.
            const sendOverlayHeight = () => {
                if (window.parent === window) return;
                cancelAnimationFrame(postHeightRafRef.current);
                postHeightRafRef.current = requestAnimationFrame(() => {
                    const mainContainer = document.getElementById('widget-main-container');
                    const barH = Math.ceil(
                        mainContainer
                            ? mainContainer.getBoundingClientRect().height
                            : document.body.scrollHeight
                    );

                    let overlayH = barH;
                    document.querySelectorAll('[data-radix-popper-content-wrapper]').forEach((el) => {
                        overlayH = Math.max(overlayH, el.getBoundingClientRect().bottom + 24);
                    });
                    overlayH = Math.ceil(overlayH);

                    if (Math.abs(overlayH - lastHeightRef.current) < 4) return;
                    lastHeightRef.current = overlayH;

                    window.parent.postMessage({
                        type: 'WIDGET_HEIGHT',
                        height: overlayH,
                        // baseHeight = actual bar height ONLY — never the overlay total.
                        // widget-v3.js uses this as barHeight for layout-shift-free shrink.
                        baseHeight: barH,
                    }, PARENT_ORIGIN);
                });
            };

            const t1 = setTimeout(sendOverlayHeight, 100);  // calendar DOM render ke baad
            const t2 = setTimeout(sendOverlayHeight, 450);  // Radix animation settle ke baad
            return () => { clearTimeout(t1); clearTimeout(t2); };
        }

        // Close: exit animation ke baad correct shrunk height bhejo
        const t1 = setTimeout(postHeight, 200);
        const t2 = setTimeout(postHeight, 550);
        return () => { clearTimeout(t1); clearTimeout(t2); };
    }, [isCalendarOpen, isGuestOpen, isMobile]);  // eslint-disable-line react-hooks/exhaustive-deps

    // NOTE: arbitrary per-hotel custom JS is intentionally NOT executed in the
    // public widget. Running tenant-supplied JS via new Function() is a code
    // execution sink (a compromised hotelier account / DB row would run script
    // in every guest's payment widget). Leading OTAs never allow tenant JS in
    // their booking widgets — custom theming is limited to sanitized CSS only.

    const handleSearch = () => {
        // Require a valid date range before navigating. The guest's chosen dates
        // are sent as-is — we never silently lengthen the stay to satisfy a
        // hotelier "minimum nights" setting; that must be a visible, opt-in
        // offer, not a forced override of what the guest picked.
        if (!checkInDate || !checkOutDate || checkOutDate <= checkInDate) {
            setIsCalendarOpen(true);
            return;
        }

        const targetUrl = `${window.location.origin}/book/${hotelSlug}/rooms`;

        const totalGuests = adults + children;

        const params = new URLSearchParams();
        if (checkInDate) params.append('check_in', format(checkInDate, 'yyyy-MM-dd'));
        params.append('check_out', format(checkOutDate, 'yyyy-MM-dd'));

        params.append('guests', totalGuests.toString());
        params.append('adults', adults.toString());
        params.append('children', children.toString());
        params.append('rooms', roomsCount.toString());

        if (selectedRoomTypeId) params.append('room_type_id', selectedRoomTypeId);
        if (promoCode) params.append('promo_code', promoCode);

        if (window.parent !== window) {
            window.open(`${targetUrl}?${params.toString()}`, '_blank');
        } else {
            window.location.href = `${targetUrl}?${params.toString()}`;
        }
    };

    const urlParams = new URLSearchParams(window.location.search);

    const getNormalizedColor = (col?: string | null) => {
        return col || '#d11026';
    };
    const primaryHex = getNormalizedColor(urlParams.get('preview_primary_color') || config?.primary_color);
    const bgColor = urlParams.get('preview_bg_color') || config?.widget_background_color || '#ffffff';
    const widgetTheme = urlParams.get('preview_theme') || config?.widget_theme || 'light';
    const isBgLight = isLightColor(bgColor);

    const layoutStyle = urlParams.get('preview_layout') || config?.widget_layout || 'modern';

    // Feature toggles. The Integration "Live Preview" passes these as preview_*
    // params so a hotelier sees the effect of each switch instantly; the embedded
    // widget falls back to the saved config (default ON when unset).
    const previewBool = (key: string, cfg: any): boolean => {
        const p = urlParams.get(key);
        if (p !== null) return p !== 'false' && p !== '0';
        return cfg !== false;
    };
    const showPromo = previewBool('preview_show_promo', config?.widget_show_promo);
    const showPackages = previewBool('preview_show_packages', config?.widget_show_packages);
    const showFlexibleDates = previewBool('preview_show_flexible', config?.widget_show_flexible_dates);

    // Removed config === null check to allow instant paint (solves the 5-second blank delay)

    const stateBag = {
        config, setConfig, startingPrice, setStartingPrice, checkInDate, setCheckInDate,
        checkOutDate, setCheckOutDate, roomsCount, setRoomsCount, adults, setAdults,
        children, setChildren, promoCode, setPromoCode, isCalendarOpen, setIsCalendarOpen,
        isGuestOpen, setIsGuestOpen, isMobile, setIsMobile, handleSearch,
        primaryHex, bgColor,
    };

    // Until the hotel's widget config loads, paint a NEUTRAL skeleton — not the
    // default-branded "modern" widget. Previously the instant paint used fallback
    // layout/colour, so guests briefly saw a generic Staybooker widget before it
    // snapped to the hotelier's chosen style (the "default flash"). A plain shimmer
    // keeps instant paint (no blank delay) without showing the wrong widget. All
    // hooks above run unconditionally, so this early return is safe.
    if (!config) {
        return (
            <div id="widget-main-container" className="light w-full flex justify-center font-sans p-2 lg:p-4">
                <div className="w-full max-w-5xl h-16 rounded-2xl bg-slate-100 dark:bg-slate-800 animate-pulse" aria-hidden="true" />
            </div>
        );
    }

    if (isOff) return null;

    return (
        <div id="widget-main-container" ref={widgetRef} className="light w-full flex justify-center font-sans p-2 lg:p-4 relative z-50 overflow-visible">
            <style>{`
                .custom-theme-btn {
                    background-color: ${primaryHex} !important;
                    color: white !important;
                }
                .custom-theme-text:not(.rdp-day_selected) {
                    color: ${primaryHex} !important;
                }
                .custom-theme-bg-light {
                    background-color: ${primaryHex}15 !important;
                    color: ${primaryHex} !important;
                }
                .group:hover .group-hover\\:custom-theme-btn {
                    background-color: ${primaryHex} !important;
                    color: white !important;
                }
                .custom-theme-border:hover, .focus-within\\:custom-theme-border:focus-within {
                    border-color: ${primaryHex} !important;
                }
                .rdp-day_selected {
                    background-color: ${primaryHex} !important;
                    color: white !important;
                    box-shadow: 0 4px 14px 0 ${primaryHex}40;
                }
                .rdp-caption {
                    background-color: ${primaryHex} !important;
                }
                .rdp-day_disabled {
                    opacity: 1 !important;
                }
                .rdp-day_disabled span {
                    color: #94a3b8 !important;
                }

                ${window.self !== window.parent ? `
                /* height:auto rakhna zaroori hai — body.scrollHeight se hi
                   parent loader ko exact content height report hoti hai */
                html, body, #root {
                    height: auto !important;
                    margin: 0 !important;
                    padding: 0 !important;
                    background-color: transparent !important;
                    overflow-x: hidden !important;
                    overflow-y: auto !important;
                }
                ` : ''}

                ${calendarThemeCss(widgetTheme, primaryHex, bgColor)}

                /* Fix checkin/checkout date text color conflict */
                .rdp-day_selected,
                .rdp-day_selected.custom-theme-text,
                .rdp-day_selected.rdp-day_today {
                    color: white !important;
                }
                .rdp-day_selected.rdp-day_today {
                    background-color: ${primaryHex} !important;
                    border-color: transparent !important;
                }
                .rdp-day_selected.rdp-day_today span {
                    color: white !important;
                }
            `}</style>
            
            {/* Custom CSS overrides saved in DB settings */}
            {config?.widget_custom_css && (
                <style>{config.widget_custom_css}</style>
            )}

            {layoutStyle === 'far' ? (
                <FARWidget {...stateBag} />
            ) : (
                <RoomSearchHeader
                    searchType={searchType}
                    setSearchType={setSearchType}
                    checkInDate={checkInDate}
                    setCheckInDate={setCheckInDate}
                    checkOutDate={checkOutDate}
                    setCheckOutDate={setCheckOutDate}
                    adults={adults}
                    setAdults={setAdults}
                    children={children}
                    setChildren={setChildren}
                    roomsCount={roomsCount}
                    setRoomsCount={setRoomsCount}
                    promoCode={promoCode}
                    setPromoCode={setPromoCode}
                    isCalendarOpen={isCalendarOpen}
                    setIsCalendarOpen={setIsCalendarOpen}
                    isGuestOpen={isGuestOpen}
                    setIsGuestOpen={setIsGuestOpen}
                    flexibleDates={flexibleDates}
                    setFlexibleDates={setFlexibleDates}
                    themeColor={primaryHex}
                    isMobile={isMobile}
                    startingPrice={startingPrice}
                    handleSearch={handleSearch}
                    hotelSlug={hotelSlug}
                    calendarRefreshTrigger={refreshTrigger}
                    currency={config?.currency || 'INR'}
                    hideAdvancedOptions={true}
                    layoutStyle={layoutStyle}
                    minNights={config?.min_nights ?? 1}
                    advancePurchaseDays={config?.advance_purchase_days ?? 0}
                    showPromoCode={showPromo}
                    showPackages={showPackages}
                    showFlexibleDates={showFlexibleDates}
                    bgColor={bgColor}
                    isBgLight={isBgLight}
                />
            )}
        </div>
    );
}
