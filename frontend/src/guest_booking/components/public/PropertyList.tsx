import { useState } from 'react';
import { Building2, MapPin, Search, X } from 'lucide-react';
import { cn } from '@/core/lib/utils';
import { formatMoney } from '@/core/utils/money';
import type { ChainProperty, StayOffer } from '@/guest_booking/chain';

// Below this many hotels a search box is just noise in the list.
const SEARCHABLE_FROM = 6;

interface PropertyListProps {
    properties: ChainProperty[];
    selectedId?: string;
    onSelect: (property: ChainProperty) => void;
    primaryColor: string;
    /** Price, sold out or stay rule per hotel slug. */
    offers?: Record<string, StayOffer>;
    showPrice?: boolean;
    isMobile?: boolean;
    /** Tailwind classes that bound the scrolling list. */
    listClassName?: string;
}

function OfferLabel({ offer, currency, showPrice }: { offer?: StayOffer; currency?: string; showPrice: boolean }) {
    if (!offer) return null;
    if ('loading' in offer) return <span className="h-3 w-16 rounded-full bg-slate-200 animate-pulse shrink-0" aria-hidden="true" />;
    if ('rule' in offer) return <span className="text-xs text-slate-500 shrink-0">{offer.rule}</span>;
    if ('soldOut' in offer) return <span className="text-xs font-medium text-slate-500 shrink-0">Sold out</span>;
    if (!showPrice) return null;
    return (
        <span className="text-right shrink-0 leading-tight">
            <span className="block text-[11px] text-slate-500">from</span>
            <span className="block text-sm font-semibold text-slate-900">{formatMoney(offer.price, currency, 0)}</span>
        </span>
    );
}

/** The hotels of a brand, used by the chain booking bar and the chain chat. */
export function PropertyList({
    properties, selectedId, onSelect, primaryColor, offers = {}, showPrice = true, isMobile = false, listClassName = 'max-h-72',
}: PropertyListProps) {
    const [query, setQuery] = useState('');
    const wanted = query.trim().toLowerCase();
    const shown = properties.filter(p => `${p.name} ${p.city || ''}`.toLowerCase().includes(wanted));

    return (
        <>
            {properties.length >= SEARCHABLE_FROM && (
                <div className="p-3 border-b border-slate-100 shrink-0">
                    <div className="flex items-center gap-2 bg-slate-50 rounded-xl px-3 py-2 border border-slate-100">
                        <Search className="w-4 h-4 text-slate-400 shrink-0" />
                        <input
                            autoFocus={!isMobile}
                            aria-label="Search by hotel or city"
                            placeholder="Search by hotel or city"
                            value={query}
                            onChange={e => setQuery(e.target.value)}
                            className="flex-1 min-w-0 bg-transparent text-base sm:text-sm text-slate-900 placeholder:text-slate-500 focus:outline-none"
                        />
                        {query && (
                            <button type="button" aria-label="Clear search" onClick={() => setQuery('')}>
                                <X className="w-4 h-4 text-slate-500" />
                            </button>
                        )}
                    </div>
                </div>
            )}
            <div className={cn('overflow-y-auto overscroll-contain py-1', listClassName)}>
                {shown.length === 0 && <p className="p-6 text-center text-sm text-slate-500">No hotels found</p>}
                {shown.map(property => {
                    const selected = property.hotel_id === selectedId;
                    return (
                        <button
                            key={property.hotel_id}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => onSelect(property)}
                            className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-slate-50 transition-colors"
                            style={selected ? { backgroundColor: `${primaryColor}12` } : undefined}
                        >
                            <span
                                className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0 overflow-hidden"
                                style={{ backgroundColor: `${primaryColor}15` }}
                            >
                                {property.logo_url
                                    ? <img src={property.logo_url} alt="" className="w-full h-full object-contain" />
                                    : <Building2 className="w-4 h-4" style={{ color: primaryColor }} />}
                            </span>
                            <span className="min-w-0 flex-1">
                                <span className="block text-sm font-semibold text-slate-900 truncate">{property.name}</span>
                                {property.city && (
                                    <span className="text-xs text-slate-500 flex items-center gap-1">
                                        <MapPin className="w-3 h-3 shrink-0" />{property.city}
                                    </span>
                                )}
                            </span>
                            <OfferLabel offer={offers[property.slug]} currency={property.currency} showPrice={showPrice} />
                        </button>
                    );
                })}
            </div>
        </>
    );
}
