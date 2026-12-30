import { format, addMonths, startOfMonth, differenceInCalendarDays } from 'date-fns';
import { useState, useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Calendar as CalendarIcon, Search, User, ChevronDown, Plus, Minus, X, ArrowRight, Hotel as HotelIcon, Sparkles } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger, PopoverAnchor } from '@/components/ui/popover';
import { Calendar } from '@/components/ui/calendar';
import { Button } from '@/components/ui/button';
import { cn } from '@/core/lib/utils';
import { useCurrencyConverter } from '@/core/contexts/GuestPreferencesContext';
import { publicGet } from '@/core/api/publicBooking';
import { useTranslation } from 'react-i18next';
import type { PromoStatus } from '@/guest_booking/promo';

// Months stacked in the phone date sheet (scrolls vertically, like OTA apps).
const MOBILE_MONTHS = 6;

interface CalendarDay { min_price: number | null; available: boolean; }

interface RoomSearchHeaderProps {
    searchType: 'room' | 'package';
    setSearchType: (val: 'room' | 'package') => void;
    checkInDate: Date | undefined;
    setCheckInDate: (date: Date | undefined) => void;
    checkOutDate: Date | undefined;
    setCheckOutDate: (date: Date | undefined) => void;
    adults: number;
    setAdults: (n: number) => void;
    children: number;
    setChildren: (n: number) => void;
    roomsCount: number;
    setRoomsCount: (n: number) => void;
    promoCode: string;
    setPromoCode: (val: string) => void;
    isCalendarOpen: boolean;
    setIsCalendarOpen: (val: boolean) => void;
    isGuestOpen: boolean;
    setIsGuestOpen: (val: boolean) => void;
    flexibleDates: boolean;
    setFlexibleDates: (val: boolean) => void;
    themeColor: string;
    isMobile: boolean;
    startingPrice: number;
    handleSearch: () => void;
    hotelSlug?: string;
    currency?: string;
    calendarRefreshTrigger?: number;
    hideAdvancedOptions?: boolean;
    layoutStyle?: string;
    minNights?: number;
    advancePurchaseDays?: number;
    showPromoCode?: boolean;
    promoStatus?: PromoStatus | null;
    showPackages?: boolean;
    showFlexibleDates?: boolean;
    bgColor?: string;
    isBgLight?: boolean;
    /** First field of the bar, e.g. the chain widget's hotel picker. */
    leading?: ReactNode;
    /** Short message under the fields, e.g. why these dates can't be booked. */
    note?: string | null;
    /** Off hides the calendar's prices; sold-out days still show. */
    showPrices?: boolean;
    /** Months in the desktop calendar. */
    monthsShown?: 1 | 2;
    /** Off in a plain iframe, which grows downwards to fit the open picker. */
    avoidCollisions?: boolean;
}

export function RoomSearchHeader({
    searchType,
    setSearchType,
    checkInDate,
    setCheckInDate,
    checkOutDate,
    setCheckOutDate,
    adults,
    setAdults,
    children,
    setChildren,
    roomsCount,
    setRoomsCount,
    promoCode,
    setPromoCode,
    isCalendarOpen,
    setIsCalendarOpen,
    isGuestOpen,
    setIsGuestOpen,
    flexibleDates,
    setFlexibleDates,
    themeColor,
    isMobile,
    startingPrice,
    handleSearch,
    hotelSlug,
    currency = 'INR',
    calendarRefreshTrigger,
    hideAdvancedOptions = false,
    layoutStyle = 'modern',
    minNights = 1,
    advancePurchaseDays = 0,
    showPromoCode = true,
    promoStatus = null,
    showPackages = true,
    showFlexibleDates = true,
    bgColor,
    isBgLight = true,
    leading,
    note,
    showPrices = true,
    monthsShown = 2,
    avoidCollisions = true,
}: RoomSearchHeaderProps) {
    const [calendarData, setCalendarData] = useState<Record<string, CalendarDay>>({});
    const [displayMonth, setDisplayMonth] = useState<Date>(startOfMonth(new Date()));
    
    // BUG FIX (Calendar Field Tracking):
    // Previously, the widget didn't know if the user was trying to pick Check-In or Check-Out.
    // This state tracks exactly which field is currently active, allowing us to interpret their calendar clicks accurately.
    const [activeDateType, setActiveDateType] = useState<'checkIn' | 'checkOut'>('checkIn');
    const fetchedMonths = useRef<Set<string>>(new Set());
    // Months whose prices are still in flight — drives the per-cell skeleton
    // shimmer so the calendar reads as "loading" instead of "no prices".
    const [loadingMonths, setLoadingMonths] = useState<Set<string>>(new Set());
    const { format: formatPrice, convert, guestCurrency } = useCurrencyConverter();
    const { t } = useTranslation();

    const formatPriceCompact = (price: number) => {
        const converted = convert(price);
        const p = Math.round(converted);
        
        let _symbol = '';
        if (guestCurrency === 'INR') _symbol = '₹';
        else if (guestCurrency === 'USD') _symbol = '$';
        else if (guestCurrency === 'EUR') _symbol = '€';
        else if (guestCurrency === 'GBP') _symbol = '£';

        const body = p >= 100000
            ? `${(p / 100000).toFixed(p % 100000 === 0 ? 0 : 1)}L`
            : p >= 1000
                ? `${(p / 1000).toFixed(p % 1000 === 0 ? 0 : 1)}k`
                : `${p}`;
        return _symbol ? `${_symbol}${body}` : `${p}`;
    };

    // Another hotel picked in the chain widget: its dates start without prices,
    // and a late answer for the previous hotel is dropped.
    const currentSlug = useRef(hotelSlug);
    useEffect(() => {
        if (currentSlug.current === hotelSlug) return;
        currentSlug.current = hotelSlug;
        fetchedMonths.current.clear();
        setCalendarData({});
    }, [hotelSlug]);

    // Fetch calendar data for a month string "YYYY-MM"
    const fetchMonth = async (monthStr: string) => {
        if (!hotelSlug) return;
        setLoadingMonths(prev => new Set(prev).add(monthStr));
        try {
            const data = await publicGet<Record<string, CalendarDay>>(
                `/hotels/${hotelSlug}/calendar?month=${encodeURIComponent(monthStr)}`
            );
            if (currentSlug.current === hotelSlug) setCalendarData(prev => ({ ...prev, ...data }));
        } catch {
            // silent — calendar will just show no prices
        } finally {
            setLoadingMonths(prev => {
                const next = new Set(prev);
                next.delete(monthStr);
                return next;
            });
        }
    };

    // Fetch visible months whenever displayMonth, hotelSlug, or refresh trigger changes
    useEffect(() => {
        if (!hotelSlug) return;
        const count = isMobile ? MOBILE_MONTHS : 2;
        const months = Array.from({ length: count }, (_, i) => format(addMonths(displayMonth, i), 'yyyy-MM'));
        // On refresh trigger, clear cache so we re-fetch
        if (calendarRefreshTrigger !== undefined) {
            fetchedMonths.current.clear();
        }
        months.forEach(m => {
            if (!fetchedMonths.current.has(m)) {
                fetchedMonths.current.add(m);
                fetchMonth(m);
            }
        });
    }, [hotelSlug, displayMonth, calendarRefreshTrigger, isMobile]);  // eslint-disable-line react-hooks/exhaustive-deps

    const mobileSheetRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!isMobile || !isCalendarOpen) return;
        setDisplayMonth(startOfMonth(new Date()));
        const t = setTimeout(() => {
            const el = mobileSheetRef.current?.querySelector('.rdp-day_range_start, [aria-selected="true"]');
            el?.scrollIntoView({ block: 'center' });
        }, 60);
        return () => clearTimeout(t);
    }, [isMobile, isCalendarOpen]);  // eslint-disable-line react-hooks/exhaustive-deps

    // Shared calendar body — rendered inside a Popover on desktop and a
    // full-screen bottom sheet on mobile (see render below).
    const calendarPanel = (
        <>
            <div className="px-4 pt-4 pb-3 border-b border-slate-100 flex items-center justify-between shrink-0">
                <div>
                    <p className="text-sm font-semibold text-slate-900">Select dates</p>
                    <p className="text-xs text-slate-500 mt-0.5">
                        {!isMobile ? 'Choose your check-in, then check-out'
                            : checkInDate && checkOutDate ? 'Tap a date to change, or Done to confirm' : activeDateType === 'checkOut' && checkInDate ? 'Now pick your check-out date' : 'Pick your check-in date'}
                    </p>
                </div>
                <button onClick={() => setIsCalendarOpen(false)} className="p-1.5 rounded-lg hover:bg-slate-100 transition-colors">
                    <X className="w-4 h-4 text-slate-500" />
                </button>
            </div>
            {/* Bounded height + internal scroll so the calendar and
                legend are never clipped by the popover/sheet. */}
            {isMobile && (
                // One weekday row pinned above the scrolling months (per-month
                // header rows are hidden on phones), like OTA app calendars.
                <div className="flex px-3 py-2 border-b border-slate-100 shrink-0">
                    {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map(d => (
                        <span key={d} className="flex-1 text-center text-[12px] font-medium text-slate-500">{d}</span>
                    ))}
                </div>
            )}
            <div className={cn("overflow-y-auto flex-1 min-h-0", isMobile ? "px-3 pt-1 pb-3 overscroll-contain" : "p-3 overflow-x-auto max-h-[700px]")}>
                <style>{`
                    .rdp-day_selected,
                    .rdp-day_selected:hover {
                        background-color: ${themeColor} !important;
                        color: white !important;
                    }
                    .rdp-day_today:not(.rdp-day_selected) {
                        color: ${themeColor} !important;
                    }
                    .rdp-day_selected.rdp-day_today {
                        color: white !important;
                    }
                `}</style>
                <Calendar
                    mode="range"
                    showOutsideDays={false}
                    numberOfMonths={isMobile ? MOBILE_MONTHS : monthsShown}
                    // Phones: months stacked vertically and scrolled — no arrows.
                    {...(isMobile ? { month: displayMonth, disableNavigation: true } : {})}
                    selected={{ from: checkInDate, to: checkOutDate }}
                    onSelect={(range: any, selectedDay: Date) => {
                        // BUG FIX (react-day-picker Range UX):
                        // DayPicker's native "range" mode behaves weirdly (e.g., clicking inside a range resets it).
                        // Instead of relying blindly on `range`, we use `selectedDay` + `activeDateType` to manually enforce user intent.
                        //
                        // The guest's clicked date is always respected as-is — we never silently lengthen
                        // their stay to satisfy a hotelier "minimum nights" setting. A min-nights upsell must
                        // be surfaced as a visible, opt-in offer (see the loyalty stay-offer nudge), never a
                        // forced date change the guest didn't ask for.
                        if (activeDateType === 'checkIn' || !checkInDate) {
                            setCheckInDate(selectedDay);
                            // If the existing check-out is no longer after the new check-in, clear it
                            if (checkOutDate && checkOutDate <= selectedDay) {
                                setCheckOutDate(undefined);
                            }
                            setActiveDateType('checkOut');
                        } else {
                            // User is picking check-out
                            if (selectedDay <= checkInDate) {
                                // If they click a date before check-in, they probably meant to change check-in!
                                setCheckInDate(selectedDay);
                                setCheckOutDate(undefined);
                                setActiveDateType('checkOut');
                            } else {
                                setCheckOutDate(selectedDay);
                                // The stay is complete. Phones confirm with Done.
                                if (!isMobile) setIsCalendarOpen(false);
                            }
                        }
                    }}
                    disabled={(date) => {
                        const today = new Date();
                        today.setHours(0, 0, 0, 0);
                        if (advancePurchaseDays > 0) {
                            today.setDate(today.getDate() + advancePurchaseDays);
                        }
                        
                        // Disable past dates and advance purchase
                        if (date < today) return true;
                        
                        // Enforce minNights when selecting checkOut
                        if (activeDateType === 'checkOut' && checkInDate) {
                            const minCheckOut = new Date(checkInDate);
                            minCheckOut.setDate(minCheckOut.getDate() + minNights);
                            minCheckOut.setHours(0, 0, 0, 0);
                            
                            const checkInDay = new Date(checkInDate);
                            checkInDay.setHours(0, 0, 0, 0);
                            
                            if (date >= checkInDay && date < minCheckOut) return true;
                        }
                        
                        return false;
                    }}
                    className="p-0"
                    classNames={isMobile ? {
                        // Phone: fluid 7-column grid across the full sheet width,
                        // 48px-tall cells so day + price are easy to tap and read.
                        months: "flex flex-col w-full space-y-5",
                        month: "w-full space-y-1",
                        table: "w-full border-collapse",
                        head: "hidden",
                        row: "flex w-full mt-1",
                        cell: "flex-1 h-12 text-center p-0 relative focus-within:relative focus-within:z-20",
                        day: "w-full h-12 p-0 font-normal group aria-selected:opacity-100 active:bg-slate-100 rounded-xl transition-colors",
                        day_selected: "text-white font-semibold",
                        day_today: "font-semibold underline underline-offset-4",
                        caption: "flex justify-start pt-3 pb-1 px-1 relative items-center",
                        caption_label: "text-base font-bold text-slate-900",
                        nav: "hidden",
                    } : {
                        cell: "h-10 w-10 text-center text-[11px] p-0 relative [&:has([aria-selected].day-range-end)]:rounded-r-lg first:[&:has([aria-selected])]:rounded-l-lg last:[&:has([aria-selected])]:rounded-r-lg focus-within:relative focus-within:z-20",
                        day: "h-10 w-10 p-0 font-normal group aria-selected:opacity-100 hover:bg-slate-100 rounded-lg transition-all",
                        day_selected: "text-white font-semibold",
                        day_today: "font-semibold underline underline-offset-4",
                        head_cell: "text-slate-500 font-medium text-[11px] w-10 pb-2 text-center",
                        caption: "flex justify-center pt-1 pb-3 relative items-center",
                        caption_label: "text-sm font-semibold text-slate-900",
                        nav_button: "h-8 w-8 text-slate-600 rounded-md hover:bg-slate-100 transition-colors flex items-center justify-center p-0",
                        months: "flex flex-row space-x-4"
                    }}
                    modifiersStyles={{
                        selected: { backgroundColor: themeColor, color: '#fff' },
                        range_middle: { backgroundColor: `${themeColor}1f`, color: '#0f172a', borderRadius: 0 },
                        today: { color: themeColor, fontWeight: 700 }
                    }}
                    onMonthChange={(month: Date) => setDisplayMonth(startOfMonth(month))}
                    components={{
                        DayContent: ({ date, activeModifiers }: any) => {
                            const todayObj = new Date(new Date().setHours(0, 0, 0, 0));
                            // Days spilling in from the next/previous month carry no price.
                            const isPast = date < todayObj || !!activeModifiers?.outside;
                            const key = format(date, 'yyyy-MM-dd');
                            const dayData = calendarData[key];
                            const isSoldOut = dayData ? !dayData.available : false;
                            const price = showPrices ? dayData?.min_price ?? null : null;
                            // Show a shimmer in the price line while this date's month
                            // is still being fetched (data not yet arrived).
                            // Nights inside the range get a light tint, so keep their text dark.
                            const inMiddle = !!activeModifiers?.range_middle;
                            const isLoading = !dayData && !isPast && loadingMonths.has(format(date, 'yyyy-MM'));

                            return (
                                <div className="flex flex-col items-center justify-center h-full w-full p-0.5">
                                    <span className={cn(
                                        "text-[13px] font-medium leading-none",
                                        isPast ? "text-slate-400" : inMiddle ? "text-slate-900" : "text-slate-800 group-aria-selected:text-white"
                                    )}>
                                        {date.getDate()}
                                    </span>
                                    {!isPast && (
                                        isLoading ? (
                                            <span className="mt-1 h-[7px] w-6 rounded-full bg-slate-200 animate-pulse" aria-hidden="true" />
                                        ) : (
                                        <span className={cn(
                                            "text-[11px] leading-none mt-1",
                                            isSoldOut
                                                ? "text-slate-400"
                                                : price !== null
                                                    ? (inMiddle ? "font-medium text-emerald-700" : "font-medium text-emerald-700 group-aria-selected:text-white")
                                                    : "text-slate-300"
                                        )}>
                                            {isSoldOut ? "✕" : price !== null ? formatPriceCompact(price) : ''}
                                        </span>
                                        )
                                    )}
                                </div>
                            );
                        }
                    }}
                />
                {hotelSlug && <div className="border-t border-slate-100 pt-3 mt-2 text-center text-xs text-slate-500">
                    {showPrices && 'Lowest nightly rate shown under each date · '}<span className="text-slate-400">✕</span> sold out
                </div>}
            </div>
        </>
    );

    const guestPanel = (
                        <div className="space-y-6">
                            <div className="flex items-center justify-between">
                                <div>
                                    <p className="font-medium text-sm text-slate-900">Rooms</p>
                                    <p className="text-xs text-slate-500">Number of rooms</p>
                                </div>
                                <div className="flex items-center gap-4 bg-slate-50 p-1 rounded-xl border border-slate-100">
                                    <Button variant="ghost" size="icon" className="h-10 w-10 sm:h-8 sm:w-8 rounded-lg hover:bg-white hover:shadow-sm transition-all" onClick={() => setRoomsCount(Math.max(1, roomsCount - 1))} disabled={roomsCount <= 1}>
                                        <Minus className="h-3 w-3" />
                                    </Button>
                                    <span className="w-4 text-center text-sm font-semibold text-slate-900">{roomsCount}</span>
                                    <Button variant="ghost" size="icon" className="h-10 w-10 sm:h-8 sm:w-8 rounded-lg hover:bg-white hover:shadow-sm transition-all" onClick={() => setRoomsCount(Math.min(5, roomsCount + 1))} disabled={roomsCount >= 5}>
                                        <Plus className="h-3 w-3" />
                                    </Button>
                                </div>
                            </div>
                            <div className="h-px bg-slate-50" />
                            <div className="flex items-center justify-between">
                                <div>
                                    <p className="font-medium text-sm text-slate-900">Adults</p>
                                    <p className="text-xs text-slate-500">Ages 13+</p>
                                </div>
                                <div className="flex items-center gap-4 bg-slate-50 p-1 rounded-xl border border-slate-100">
                                    <Button variant="ghost" size="icon" className="h-10 w-10 sm:h-8 sm:w-8 rounded-lg hover:bg-white hover:shadow-sm transition-all" onClick={() => setAdults(Math.max(1, adults - 1))} disabled={adults <= 1}>
                                        <Minus className="h-3 w-3" />
                                    </Button>
                                    <span className="w-4 text-center text-sm font-semibold text-slate-900">{adults}</span>
                                    <Button variant="ghost" size="icon" className="h-10 w-10 sm:h-8 sm:w-8 rounded-lg hover:bg-white hover:shadow-sm transition-all" onClick={() => setAdults(Math.min(10, adults + 1))} disabled={adults >= 10}>
                                        <Plus className="h-3 w-3" />
                                    </Button>
                                </div>
                            </div>
                            <div className="h-px bg-slate-50" />
                            <div className="flex items-center justify-between">
                                <div>
                                    <p className="font-medium text-sm text-slate-900">Children</p>
                                    <p className="text-xs text-slate-500">Ages 0-12</p>
                                </div>
                                <div className="flex items-center gap-4 bg-slate-50 p-1 rounded-xl border border-slate-100">
                                    <Button variant="ghost" size="icon" className="h-10 w-10 sm:h-8 sm:w-8 rounded-lg hover:bg-white hover:shadow-sm transition-all" onClick={() => setChildren(Math.max(0, children - 1))} disabled={children <= 0}>
                                        <Minus className="h-3 w-3" />
                                    </Button>
                                    <span className="w-4 text-center text-sm font-semibold text-slate-900">{children}</span>
                                    <Button variant="ghost" size="icon" className="h-10 w-10 sm:h-8 sm:w-8 rounded-lg hover:bg-white hover:shadow-sm transition-all" onClick={() => setChildren(Math.min(6, children + 1))} disabled={children >= 6}>
                                        <Plus className="h-3 w-3" />
                                    </Button>
                                </div>
                            </div>
                        </div>
    );

    let containerClasses = "w-full max-w-6xl mx-auto transition-all duration-500 ease-out " + (leading ? "mb-3 " : "mb-6 sm:mb-10 ");
    let containerStyle: React.CSSProperties = {};
    
    if (layoutStyle === 'minimal') {
        containerClasses += "bg-transparent p-2 sm:p-4";
    } else if (layoutStyle === 'classic') {
        containerClasses += "bg-white p-6 sm:p-8 rounded-2xl shadow-[0_8px_30px_rgb(0,0,0,0.08)] border border-slate-100 max-w-4xl";
    } else if (layoutStyle === 'floating') {
        containerClasses = "fixed bottom-6 left-6 right-6 z-50 bg-white/90 backdrop-blur-2xl p-4 sm:p-5 rounded-[28px] shadow-[0_30px_60px_-15px_rgba(0,0,0,0.2)] border border-white mx-auto ring-1 ring-slate-900/5 " + (leading ? "max-w-6xl" : "max-w-4xl");
    } else if (layoutStyle === 'ota') {
        // Classic hotel-site search bar: a thin brand-coloured frame around
        // plain white fields, one quiet type scale, a solid Search button.
        containerClasses += "p-1.5 rounded-xl shadow-[0_8px_24px_-12px_rgba(15,23,42,0.35)] max-w-5xl mx-auto";
        containerStyle = { backgroundColor: themeColor };
    } else if (layoutStyle === 'glassmorphism') {
        containerClasses += "bg-white/40 backdrop-blur-md border border-white/40 shadow-[0_8px_32px_0_rgba(31,38,135,0.07)] p-4 sm:p-6 rounded-[32px] max-w-5xl mx-auto";
    } else {
        // modern
        containerClasses += "bg-white/70 backdrop-blur-3xl p-4 sm:p-6 rounded-[32px] shadow-[0_20px_40px_-15px_rgba(0,0,0,0.08)] border border-white max-w-5xl mx-auto ring-1 ring-white/50";
    }

    const hasCustomBg = !!bgColor && !['#ffffff', '#fff', ''].includes(bgColor.toLowerCase());
    if (hasCustomBg && layoutStyle !== 'ota' && layoutStyle !== 'minimal') {
        containerStyle = { ...containerStyle, backgroundColor: bgColor };
    }

    const isOta = layoutStyle === 'ota';
    // The year only fits when the date fields are wide.
    const otaDate = isMobile || leading ? 'EEE, d MMM' : 'EEE, d MMM yyyy';

    return (
        <div id="hotelier-search-widget" className={containerClasses} style={containerStyle}>
            {!hideAdvancedOptions && !isOta && showPackages && (
                <div className="flex justify-center mb-4">
                    <div className="flex bg-slate-100/80 p-1.5 rounded-2xl border border-slate-200/50 backdrop-blur-sm">
                        <button
                            onClick={() => setSearchType('room')}
                            className={cn(
                                "px-8 py-2.5 rounded-xl text-xs font-black uppercase tracking-widest transition-all duration-300 flex items-center gap-2",
                                searchType === 'room' ? "bg-white shadow-sm ring-1 ring-slate-200" : "text-slate-400 hover:text-slate-600"
                            )}
                            style={searchType === 'room' ? { color: themeColor } : {}}
                        >
                            <HotelIcon className="w-3.5 h-3.5" />
                            Rooms
                        </button>
                        <button
                            onClick={() => setSearchType('package')}
                            className={cn(
                                "px-8 py-2.5 rounded-xl text-xs font-black uppercase tracking-widest transition-all duration-300 flex items-center gap-2",
                                searchType === 'package' ? "bg-white shadow-sm ring-1 ring-slate-200" : "text-slate-400 hover:text-slate-600"
                            )}
                            style={searchType === 'package' ? { color: themeColor } : {}}
                        >
                            <Sparkles className="w-3.5 h-3.5" />
                            Packages
                        </button>
                    </div>
                </div>
            )}

            <div className={cn("flex flex-col sm:flex-row items-stretch", (!hideAdvancedOptions || leading) && "sm:flex-wrap lg:flex-nowrap", isOta ? "gap-1.5" : "gap-3 sm:gap-4")}>
                {leading && <div className="min-w-0 sm:basis-full lg:basis-0 lg:flex-[1.2]">{leading}</div>}
                {/* Date Selector Popover (Check-In & Check-Out) */}
                <Popover open={isCalendarOpen} onOpenChange={setIsCalendarOpen}>
                    <PopoverAnchor asChild>
                        {/* BUG FIX (Split Trigger): 
                            Previously this was a single button, meaning we didn't know if the user clicked the Check-In side or Check-Out side.
                            We split the hit areas into two buttons inside the PopoverTrigger so we can set activeDateType on click, 
                            using e.stopPropagation() so Radix doesn't accidentally auto-close it when we manually open it.
                        */}
                        <div className={cn("sm:flex-[2] min-w-0 flex flex-row items-stretch", isOta ? "gap-1.5" : "gap-2 sm:gap-3")}>
                            <button 
                                className={isOta 
                                    ? "flex-1 min-w-0 flex items-center px-3 sm:px-4 h-[64px] bg-white rounded-lg text-left hover:bg-slate-50 transition-colors relative"
                                    : "flex-1 min-w-0 flex items-center gap-2 sm:gap-3 px-2.5 py-3 sm:p-4 rounded-[20px] border transition-all duration-300 text-left cursor-pointer hover:shadow-[0_8px_20px_rgba(0,0,0,0.06)] hover:-translate-y-0.5 h-[68px]"
                                }
                                style={isOta ? {} : { 
                                    borderColor: (isCalendarOpen && activeDateType === 'checkIn') ? themeColor : 'rgba(226, 232, 240, 0.6)', 
                                    backgroundColor: 'rgba(255, 255, 255, 0.95)',
                                    boxShadow: (isCalendarOpen && activeDateType === 'checkIn') ? `0 0 0 4px ${themeColor}15` : undefined
                                }}
                                onClick={(e) => { 
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setIsGuestOpen(false); 
                                    setActiveDateType('checkIn'); 
                                    setIsCalendarOpen(true); 
                                }}
                            >
                                {isOta ? (
                                    <div className="flex items-center gap-2 sm:gap-3 w-full min-w-0">
                                        <CalendarIcon className="w-5 h-5 text-slate-400 shrink-0" />
                                        <div className="min-w-0">
                                            <span className="block text-[11px] font-medium text-slate-500 leading-4">Check-in</span>
                                            <span className="block text-[15px] font-semibold text-slate-900 leading-5 truncate">
                                                {checkInDate ? format(checkInDate, otaDate) : 'Add date'}
                                            </span>
                                        </div>
                                    </div>
                                ) : (
                                    <>
                                        <div className="hidden sm:flex w-10 h-10 rounded-xl items-center justify-center shrink-0"
                                             style={{ backgroundColor: `${themeColor}15`, color: themeColor }}>
                                            <CalendarIcon className="w-5 h-5" />
                                        </div>
                                        <div className="min-w-0">
                                            <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider sm:tracking-widest block whitespace-nowrap">Check In</span>
                                            <span className="text-[13px] sm:text-sm font-extrabold text-slate-800 block whitespace-nowrap truncate">
                                                {checkInDate ? format(checkInDate, 'dd MMM yyyy') : 'Select Date'}
                                            </span>
                                            <span className="text-xs text-slate-500 block truncate">
                                                {checkInDate ? format(checkInDate, 'EEEE') : 'Add date'}
                                            </span>
                                        </div>
                                    </>
                                )}
                            </button>
                            
                            <button
                                className={isOta
                                    ? "flex-1 min-w-0 flex items-center px-3 sm:px-4 h-[64px] bg-white rounded-lg text-left hover:bg-slate-50 transition-colors relative"
                                    : "flex-1 min-w-0 flex items-center gap-2 sm:gap-3 px-2.5 py-3 sm:p-4 rounded-[20px] border transition-all duration-300 text-left cursor-pointer hover:shadow-[0_8px_20px_rgba(0,0,0,0.06)] hover:-translate-y-0.5 h-[68px]"
                                }
                                style={isOta ? {} : { 
                                    borderColor: (isCalendarOpen && activeDateType === 'checkOut') ? themeColor : 'rgba(226, 232, 240, 0.6)', 
                                    backgroundColor: 'rgba(255, 255, 255, 0.95)',
                                    boxShadow: (isCalendarOpen && activeDateType === 'checkOut') ? `0 0 0 4px ${themeColor}15` : undefined
                                }}
                                onClick={(e) => { 
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setIsGuestOpen(false); 
                                    setActiveDateType('checkOut'); 
                                    setIsCalendarOpen(true); 
                                    if (checkInDate) setDisplayMonth(startOfMonth(checkInDate));
                                }}
                            >
                                {isOta ? (
                                    <div className="flex items-center gap-2 sm:gap-3 w-full min-w-0">
                                        <CalendarIcon className="w-5 h-5 text-slate-400 shrink-0" />
                                        <div className="min-w-0">
                                            <span className="block text-[11px] font-medium text-slate-500 leading-4">Check-out</span>
                                            <span className="block text-[15px] font-semibold text-slate-900 leading-5 truncate">
                                                {checkOutDate ? format(checkOutDate, otaDate) : 'Add date'}
                                            </span>
                                        </div>
                                    </div>
                                ) : (
                                    <>
                                        <div className="hidden sm:flex w-10 h-10 rounded-xl items-center justify-center shrink-0"
                                             style={{ backgroundColor: `${themeColor}15`, color: themeColor }}>
                                            <CalendarIcon className="w-5 h-5" />
                                        </div>
                                        <div className="min-w-0">
                                            <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider sm:tracking-widest block whitespace-nowrap">Check Out</span>
                                            <span className="text-[13px] sm:text-sm font-extrabold text-slate-800 block whitespace-nowrap truncate">
                                                {checkOutDate ? format(checkOutDate, 'dd MMM yyyy') : 'Select Date'}
                                            </span>
                                            <span className="text-xs text-slate-500 block truncate">
                                                {checkOutDate ? format(checkOutDate, 'EEEE') : 'Add date'}
                                            </span>
                                        </div>
                                    </>
                                )}
                            </button>
                        </div>
                    </PopoverAnchor>

                    {/* Desktop: anchored popover. Mobile: full-screen bottom sheet (below). */}
                    {!isMobile && (
                    <PopoverContent
                        className="calendar-container p-0 bg-white rounded-2xl shadow-2xl border border-slate-100 flex flex-col"
                        style={{ width: 'auto', maxWidth: '720px', boxSizing: 'border-box' }}
                        align="center"
                        sideOffset={8}
                        avoidCollisions={avoidCollisions}
                        collisionPadding={24}
                    >
                        {calendarPanel}
                    </PopoverContent>
                    )}
                </Popover>

                {/* Mobile: full-screen bottom sheet so the calendar is never clipped
                    by the popover/iframe and gets a clear sticky confirm CTA. */}
                {isMobile && isCalendarOpen && createPortal(
                    <div
                        className="fixed inset-0 z-[2147483646] bg-black/40 flex flex-col justify-end"
                        role="dialog"
                        aria-modal="true"
                        onClick={() => setIsCalendarOpen(false)}
                    >
                        <div
                            ref={mobileSheetRef}
                            className="calendar-container bg-white rounded-t-3xl shadow-2xl flex flex-col w-full max-w-lg mx-auto h-[92dvh] animate-in slide-in-from-bottom duration-200"
                            onClick={(e) => e.stopPropagation()}
                        >
                            {calendarPanel}
                            <div className="border-t border-slate-100 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shrink-0">
                                <div className="flex items-center justify-between mb-2.5 px-1 text-sm">
                                    <span className="font-semibold text-slate-900 truncate">
                                        {checkInDate ? format(checkInDate, 'EEE, d MMM') : 'Check-in'}
                                        <span className="text-slate-400 mx-1.5">→</span>
                                        {checkOutDate ? format(checkOutDate, 'EEE, d MMM') : 'Check-out'}
                                        {checkInDate && checkOutDate && (
                                            <span className="font-normal text-slate-500"> · {differenceInCalendarDays(checkOutDate, checkInDate)} night{differenceInCalendarDays(checkOutDate, checkInDate) !== 1 ? 's' : ''}</span>
                                        )}
                                    </span>
                                    {(checkInDate || checkOutDate) && (
                                        <button
                                            onClick={() => { setCheckInDate(undefined); setCheckOutDate(undefined); setActiveDateType('checkIn'); }}
                                            className="ml-3 shrink-0 text-sm font-semibold underline underline-offset-2 text-slate-700"
                                        >
                                            Clear
                                        </button>
                                    )}
                                </div>
                                <button
                                    disabled={!checkInDate || !checkOutDate}
                                    onClick={() => setIsCalendarOpen(false)}
                                    className="w-full py-3 rounded-2xl text-white font-extrabold text-sm tracking-wide shadow-md active:scale-[0.99] transition-transform disabled:opacity-50"
                                    style={{ backgroundColor: themeColor }}
                                >
                                    {checkInDate && checkOutDate ? 'Done' : checkInDate ? 'Select check-out' : 'Select your dates'}
                                </button>
                            </div>
                        </div>
                    </div>,
                    document.body
                )}

                {/* Guests Configuration Popover */}
                <Popover open={isGuestOpen} onOpenChange={setIsGuestOpen}>
                    <PopoverTrigger asChild>
                        <button
                            className={isOta
                                ? "sm:flex-1 min-w-0 flex items-center px-3 sm:px-4 h-[64px] shrink-0 sm:shrink bg-white rounded-lg text-left hover:bg-slate-50 transition-colors relative"
                                : "sm:flex-1 min-w-0 shrink-0 sm:shrink flex items-center gap-3 px-4 rounded-[20px] border transition-all duration-300 text-left cursor-pointer hover:shadow-[0_8px_20px_rgba(0,0,0,0.06)] hover:-translate-y-0.5 h-[68px]"
                            }
                            style={isOta ? {} : { 
                                borderColor: isGuestOpen ? themeColor : 'rgba(226, 232, 240, 0.6)', 
                                backgroundColor: 'rgba(255, 255, 255, 0.95)',
                                boxShadow: isGuestOpen ? `0 0 0 4px ${themeColor}15` : undefined
                            }}
                            onClick={() => { setIsGuestOpen(!isGuestOpen); setIsCalendarOpen(false); }}
                        >
                            {isOta ? (
                                <div className="flex items-center gap-3 w-full min-w-0 pr-6">
                                    <User className="w-5 h-5 text-slate-400 shrink-0" />
                                    <div className="min-w-0">
                                        <span className="block text-[11px] font-medium text-slate-500 leading-4">Guests</span>
                                        <span className="block text-[15px] font-semibold text-slate-900 leading-5 truncate">
                                            {adults} adult{adults !== 1 ? 's' : ''}{children > 0 ? ` · ${children} child${children !== 1 ? 'ren' : ''}` : ''} · {roomsCount} room{roomsCount !== 1 ? 's' : ''}
                                        </span>
                                    </div>
                                    <ChevronDown className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2"
                                                 style={{ transform: isGuestOpen ? 'translateY(-50%) rotate(180deg)' : undefined, transition: 'transform 0.2s' }} />
                                </div>
                            ) : (
                                <>
                                    <div className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
                                         style={{ backgroundColor: `${themeColor}15`, color: themeColor }}>
                                        <User className="w-5 h-5" />
                                    </div>
                                    <div className="min-w-0">
                                        <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest block">{t('booking.search.guests')}</span>
                                        <span className="text-sm font-extrabold text-slate-800 block whitespace-nowrap truncate">
                                            {adults + children} {adults + children === 1 ? 'Guest' : 'Guests'}
                                        </span>
                                        <span className="text-xs text-slate-500 block truncate">
                                            {roomsCount} Room{roomsCount !== 1 ? 's' : ''}, {adults} Adult{adults !== 1 ? 's' : ''}
                                        </span>
                                    </div>
                                    <ChevronDown className="w-4 h-4 text-slate-400 ml-auto shrink-0"
                                                 style={{ transform: isGuestOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s' }} />
                                </>
                            )}
                        </button>
                    </PopoverTrigger>
                    {!isMobile && (
                    <PopoverContent className="w-80 p-6 bg-white border-slate-100 shadow-2xl rounded-3xl" align="center" avoidCollisions={avoidCollisions}>
                        {guestPanel}
                    </PopoverContent>
                    )}
                </Popover>

                {/* Mobile: guest picker as a bottom sheet with a clear Done button. */}
                {isMobile && isGuestOpen && createPortal(
                    <div
                        className="fixed inset-0 z-[2147483646] bg-black/40 flex flex-col justify-end"
                        role="dialog"
                        aria-modal="true"
                        onClick={() => setIsGuestOpen(false)}
                    >
                        <div
                            className="bg-white rounded-t-3xl shadow-2xl flex flex-col w-full max-w-lg mx-auto max-h-[92dvh] animate-in slide-in-from-bottom duration-200"
                            onClick={(e) => e.stopPropagation()}
                        >
                            <div className="px-4 pt-4 pb-3 border-b border-slate-100 flex items-center justify-between shrink-0">
                                <p className="text-sm font-semibold text-slate-900">Guests &amp; rooms</p>
                                <button onClick={() => setIsGuestOpen(false)} className="p-1.5 rounded-lg hover:bg-slate-100 transition-colors" aria-label="Close">
                                    <X className="w-4 h-4 text-slate-500" />
                                </button>
                            </div>
                            <div className="px-5 py-5 overflow-y-auto overscroll-contain">
                                {guestPanel}
                            </div>
                            <div className="border-t border-slate-100 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shrink-0">
                                <button
                                    onClick={() => setIsGuestOpen(false)}
                                    className="w-full py-3 rounded-2xl text-white font-extrabold text-sm tracking-wide shadow-md active:scale-[0.99] transition-transform"
                                    style={{ backgroundColor: themeColor }}
                                >
                                    Done
                                </button>
                            </div>
                        </div>
                    </div>,
                    document.body
                )}

                {/* Promo Input */}
                {!isOta && showPromoCode && (
                    <div className={cn(hideAdvancedOptions ? "hidden md:flex w-40" : "flex w-full sm:w-40", "flex-col justify-center px-4 rounded-[20px] border border-[rgba(226,232,240,0.6)] bg-[rgba(255,255,255,0.95)] transition-all duration-300 hover:shadow-[0_8px_20px_rgba(0,0,0,0.06)] hover:-translate-y-0.5 focus-within:border-slate-300 focus-within:shadow-[0_8px_20px_rgba(0,0,0,0.06)] focus-within:-translate-y-0.5 h-[68px]")}>
                        <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest block mb-1">Promo Code</span>
                        <input 
                            aria-label="Promo code"
                            value={promoCode}
                            onChange={(e) => setPromoCode(e.target.value.toUpperCase())}
                            onKeyDown={(e) => { if (e.key === 'Enter') handleSearch(); }}
                            placeholder="Optional"
                            className="bg-transparent border-0 font-extrabold text-sm p-0 focus:outline-none focus:ring-0 shadow-none placeholder:text-slate-300 text-slate-800 w-full"
                        />
                    </div>
                )}

                {/* Search Button */}
                <button
                    className={cn(!hideAdvancedOptions && "sm:flex-1 lg:flex-none", isOta
                        ? "h-[64px] px-8 rounded-lg text-white text-base font-semibold flex items-center justify-center gap-2 transition-[filter] hover:brightness-110 active:brightness-95 shrink-0"
                        : "h-[68px] px-10 rounded-[20px] text-white font-black text-[15px] flex items-center justify-center gap-2 shadow-[0_12px_30px_-5px_rgba(0,0,0,0.3)] hover:shadow-[0_18px_40px_-5px_rgba(0,0,0,0.4)] hover:-translate-y-1 active:translate-y-0 active:scale-[0.98] transition-all duration-300 shrink-0 border border-white/20 backdrop-blur-md"
                    )}
                    style={isOta
                        ? { backgroundColor: themeColor }
                        : { backgroundImage: `linear-gradient(135deg, ${themeColor}, ${themeColor}dd)` }
                    }
                    onClick={handleSearch}
                >
                    <Search className={isOta ? "w-5 h-5" : "w-5 h-5 stroke-[2.5] drop-shadow-sm"} />
                    Search
                </button>
            </div>

            {note && (
                <p role="status" className={cn("px-3 pt-2.5 pb-1 text-sm font-medium", isOta ? "text-white" : "text-red-700")}>{note}</p>
            )}

            {promoStatus && (showPromoCode || promoStatus.valid) && (
                <p role="status" className={cn("mt-3 text-center text-xs font-semibold", promoStatus.valid ? "text-emerald-700" : "text-red-600")}>
                    {promoStatus.valid
                        ? `Code ${promoStatus.code} works. The discount comes off at checkout.`
                        : `Code ${promoStatus.code}: ${promoStatus.message}`}
                </p>
            )}

            {!hideAdvancedOptions && showFlexibleDates && (
                <div className="mt-4 px-4 flex items-center justify-center gap-2.5">
                    <input 
                        type="checkbox" 
                        id="flex-dates" 
                        checked={flexibleDates}
                        onChange={(e) => setFlexibleDates(e.target.checked)}
                        className="rounded border-slate-300 w-4 h-4 cursor-pointer" 
                        style={{ accentColor: themeColor }}
                    />
                    <label htmlFor="flex-dates" className="text-xs text-slate-500 font-black tracking-wider uppercase cursor-pointer select-none hover:text-slate-700 transition-colors">
                        Flexible Dates
                    </label>
                </div>
            )}
        </div>
    );
}
