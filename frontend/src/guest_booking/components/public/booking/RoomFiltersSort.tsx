import { SlidersHorizontal, Search, Hotel as HotelIcon, Sparkles } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';

interface RoomFiltersSortProps {
    priceRange: [number, number];
    setPriceRange: (range: [number, number]) => void;
    selectedMealPlans: string[];
    setSelectedMealPlans: (plans: string[]) => void;
    sortBy: 'price_asc' | 'price_desc' | 'recommended';
    setSortBy: (val: 'price_asc' | 'price_desc' | 'recommended') => void;
    searchType: 'room' | 'package';
    filteredRoomsCount: number;
    isFilterOpen: boolean;
    setIsFilterOpen: (val: boolean) => void;
    selectedAmenities: string[];
    setSelectedAmenities: (amenities: string[]) => void;
    selectedBedTypes: string[];
    setSelectedBedTypes: (bedTypes: string[]) => void;
    selectedPolicies: string[];
    setSelectedPolicies: (policies: string[]) => void;
    selectedViews: string[];
    setSelectedViews: (views: string[]) => void;
    selectedCancellation: string[];
    setSelectedCancellation: (cancels: string[]) => void;
    availableAmenities: string[];
    availableBedTypes: string[];
    availablePolicies: string[];
    availableViews: string[];
    availableCancellationTypes: string[];
    themeColor: string;
    /** Highest room price for this search — slider max (derived, never hardcoded). */
    priceCeiling: number;
    formatCurrency: (amount: number) => string;
}

export function RoomFiltersSort({
    priceRange,
    setPriceRange,
    selectedMealPlans,
    setSelectedMealPlans,
    sortBy,
    setSortBy,
    searchType,
    filteredRoomsCount,
    isFilterOpen,
    setIsFilterOpen,
    selectedAmenities,
    setSelectedAmenities,
    selectedBedTypes,
    setSelectedBedTypes,
    selectedPolicies,
    setSelectedPolicies,
    selectedViews,
    setSelectedViews,
    selectedCancellation,
    setSelectedCancellation,
    availableAmenities,
    availableBedTypes,
    availablePolicies,
    availableViews,
    availableCancellationTypes,
    themeColor,
    priceCeiling,
    formatCurrency,
}: RoomFiltersSortProps) {
    return (
        <>
            {/* Mobile Filter Toggle */}
            <div className="flex items-center justify-between mb-4 lg:hidden">
                <h2 className="text-sm font-black text-slate-400 uppercase tracking-[0.15em]">Available Rooms</h2>
                <button
                    onClick={() => setIsFilterOpen(!isFilterOpen)}
                    className="flex items-center gap-2 px-4 py-2 bg-white border border-slate-200 rounded-xl text-sm font-bold text-slate-700 shadow-sm hover:border-current transition-colors"
                >
                    <SlidersHorizontal className="w-4 h-4" />
                    Filters
                    {(selectedMealPlans.length > 0 || priceRange[1] !== Infinity || selectedAmenities.length > 0 || selectedBedTypes.length > 0 || selectedPolicies.length > 0 || selectedViews.length > 0 || selectedCancellation.length > 0) && (
                        <span className="w-5 h-5 rounded-full text-white text-[10px] font-black flex items-center justify-center" style={{ backgroundColor: themeColor }}>
                            {selectedMealPlans.length + (priceRange[1] !== Infinity ? 1 : 0) + selectedAmenities.length + selectedBedTypes.length + selectedPolicies.length + selectedViews.length + selectedCancellation.length}
                        </span>
                    )}
                </button>
            </div>

            {/* Filters Card (rendered on left sidebar on desktop, toggled on mobile) */}
            <div className={`lg:col-span-3 space-y-4 ${isFilterOpen ? 'block' : 'hidden'} lg:block`}>
                <Card className="p-5 border-slate-200 shadow-sm rounded-xl bg-white sticky top-24">
                    <h3 className="font-bold text-slate-900 mb-4 flex items-center gap-2">
                        <Search className="w-4 h-4" style={{ color: themeColor }} /> Filter Rooms
                    </h3>
                    
                    <div className="space-y-6">
                        {/* Price Filter */}
                        <div>
                            <label className="text-xs font-bold text-slate-500 uppercase mb-3 block">Price Range</label>
                            <div className="px-2">
                                <input 
                                    type="range" 
                                    min="0" 
                                    max={priceCeiling}
                                    step={Math.max(1, Math.round(priceCeiling / 40))}
                                    value={Math.min(priceRange[1], priceCeiling)}
                                    onChange={(e) => {
                                        const v = parseInt(e.target.value);
                                        setPriceRange([0, v >= priceCeiling ? Infinity : v]);
                                    }}
                                    className="w-full h-1.5 bg-slate-200 rounded-lg appearance-none cursor-pointer"
                                    style={{ accentColor: themeColor }}
                                />
                                <div className="flex justify-between mt-2 text-xs font-bold text-slate-600">
                                    <span>{formatCurrency(0)}</span>
                                    <span>{priceRange[1] === Infinity ? 'Any price' : `Up to ${formatCurrency(priceRange[1])}`}</span>
                                </div>
                            </div>
                        </div>

                        {/* Meal Plan Filter */}
                        <div>
                            <label className="text-xs font-bold text-slate-500 uppercase mb-3 block">Meal Plan</label>
                            <div className="space-y-2">
                                {['EP', 'CP', 'MAP', 'AP'].map(plan => (
                                    <label key={plan} className="flex items-center gap-3 cursor-pointer group">
                                        <input 
                                            type="checkbox" 
                                            checked={selectedMealPlans.includes(plan)}
                                            onChange={(e) => {
                                                if (e.target.checked) setSelectedMealPlans([...selectedMealPlans, plan]);
                                                else setSelectedMealPlans(selectedMealPlans.filter(p => p !== plan));
                                            }}
                                            className="w-4 h-4 rounded border-slate-300 focus:ring-0"
                                            style={{ accentColor: themeColor }}
                                        />
                                        <span className="text-sm font-medium text-slate-600 group-hover:text-slate-800 transition-colors">
                                            {plan === 'EP' ? 'Room Only (EP)' : 
                                             plan === 'CP' ? 'With Breakfast (CP)' :
                                             plan === 'MAP' ? 'Half Board (MAP)' : 'Full Board (AP)'}
                                        </span>
                                    </label>
                                ))}
                            </div>
                        </div>

                        {/* Dynamic Cancellation Policy Filter */}
                        {availableCancellationTypes.length > 0 && (
                            <div className="pt-4 border-t border-slate-100">
                                <label className="text-xs font-bold text-slate-500 uppercase mb-3 block">Cancellation Policy</label>
                                <div className="space-y-2">
                                    {availableCancellationTypes.map(cType => (
                                        <label key={cType} className="flex items-center gap-3 cursor-pointer group">
                                            <input 
                                                type="checkbox" 
                                                checked={selectedCancellation.includes(cType)}
                                                onChange={(e) => {
                                                    if (e.target.checked) setSelectedCancellation([...selectedCancellation, cType]);
                                                    else setSelectedCancellation(selectedCancellation.filter(p => p !== cType));
                                                }}
                                                className="w-4 h-4 rounded border-slate-300 focus:ring-0"
                                                style={{ accentColor: themeColor }}
                                            />
                                            <span className="text-sm font-medium text-slate-600 group-hover:text-slate-800 transition-colors">
                                                {cType}
                                            </span>
                                        </label>
                                    ))}
                                </div>
                            </div>
                        )}

                        {/* Dynamic Room Views Filter */}
                        {availableViews.length > 0 && (
                            <div className="pt-4 border-t border-slate-100">
                                <label className="text-xs font-bold text-slate-500 uppercase mb-3 block">Room View</label>
                                <div className="space-y-2 max-h-48 overflow-y-auto pr-2 custom-scrollbar">
                                    {availableViews.map(view => (
                                        <label key={view} className="flex items-center gap-3 cursor-pointer group">
                                            <input 
                                                type="checkbox" 
                                                checked={selectedViews.includes(view)}
                                                onChange={(e) => {
                                                    if (e.target.checked) setSelectedViews([...selectedViews, view]);
                                                    else setSelectedViews(selectedViews.filter(p => p !== view));
                                                }}
                                                className="w-4 h-4 rounded border-slate-300 focus:ring-0"
                                                style={{ accentColor: themeColor }}
                                            />
                                            <span className="text-sm font-medium text-slate-600 group-hover:text-slate-800 transition-colors">
                                                {view}
                                            </span>
                                        </label>
                                    ))}
                                </div>
                            </div>
                        )}

                        {/* Dynamic Bed Types Filter */}
                        {availableBedTypes.length > 0 && (
                            <div className="pt-4 border-t border-slate-100">
                                <label className="text-xs font-bold text-slate-500 uppercase mb-3 block">Bed Type</label>
                                <div className="space-y-2 max-h-48 overflow-y-auto pr-2 custom-scrollbar">
                                    {availableBedTypes.map(bedType => (
                                        <label key={bedType} className="flex items-center gap-3 cursor-pointer group">
                                            <input 
                                                type="checkbox" 
                                                checked={selectedBedTypes.includes(bedType)}
                                                onChange={(e) => {
                                                    if (e.target.checked) setSelectedBedTypes([...selectedBedTypes, bedType]);
                                                    else setSelectedBedTypes(selectedBedTypes.filter(p => p !== bedType));
                                                }}
                                                className="w-4 h-4 rounded border-slate-300 focus:ring-0"
                                                style={{ accentColor: themeColor }}
                                            />
                                            <span className="text-sm font-medium text-slate-600 group-hover:text-slate-800 transition-colors">
                                                {bedType}
                                            </span>
                                        </label>
                                    ))}
                                </div>
                            </div>
                        )}

                        {/* Dynamic Room Policies Filter */}
                        {availablePolicies.length > 0 && (
                            <div className="pt-4 border-t border-slate-100">
                                <label className="text-xs font-bold text-slate-500 uppercase mb-3 block">Room Policies</label>
                                <div className="space-y-2">
                                    {availablePolicies.map(policy => (
                                        <label key={policy} className="flex items-center gap-3 cursor-pointer group">
                                            <input 
                                                type="checkbox" 
                                                checked={selectedPolicies.includes(policy)}
                                                onChange={(e) => {
                                                    if (e.target.checked) setSelectedPolicies([...selectedPolicies, policy]);
                                                    else setSelectedPolicies(selectedPolicies.filter(p => p !== policy));
                                                }}
                                                className="w-4 h-4 rounded border-slate-300 focus:ring-0"
                                                style={{ accentColor: themeColor }}
                                            />
                                            <span className="text-sm font-medium text-slate-600 group-hover:text-slate-800 transition-colors">
                                                {policy}
                                            </span>
                                        </label>
                                    ))}
                                </div>
                            </div>
                        )}

                        {/* Dynamic Amenities Filter */}
                        {availableAmenities.length > 0 && (
                            <div className="pt-4 border-t border-slate-100">
                                <label className="text-xs font-bold text-slate-500 uppercase mb-3 block">Room Amenities</label>
                                <div className="space-y-2 max-h-48 overflow-y-auto pr-2 custom-scrollbar">
                                    {availableAmenities.map(amenity => (
                                        <label key={amenity} className="flex items-center gap-3 cursor-pointer group">
                                            <input 
                                                type="checkbox" 
                                                checked={selectedAmenities.includes(amenity)}
                                                onChange={(e) => {
                                                    if (e.target.checked) setSelectedAmenities([...selectedAmenities, amenity]);
                                                    else setSelectedAmenities(selectedAmenities.filter(p => p !== amenity));
                                                }}
                                                className="w-4 h-4 rounded border-slate-300 focus:ring-0"
                                                style={{ accentColor: themeColor }}
                                            />
                                            <span className="text-sm font-medium text-slate-600 group-hover:text-slate-800 transition-colors">
                                                {amenity}
                                            </span>
                                        </label>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                    
                    <Button 
                        variant="ghost" 
                        className="w-full mt-6 text-xs font-bold text-slate-400 hover:text-red-500"
                        onClick={() => {
                            setPriceRange([0, Infinity]);
                            setSelectedMealPlans([]);
                            setSelectedAmenities([]);
                            setSelectedBedTypes([]);
                            setSelectedPolicies([]);
                            setSelectedViews([]);
                            setSelectedCancellation([]);
                        }}
                    >
                        Reset All Filters
                    </Button>
                </Card>
            </div>

        </>
    );
}
