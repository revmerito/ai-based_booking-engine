import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { filterOptions, filterRooms, mealPlanCode, priceCeilingFor, type RoomFilters } from '@/guest_booking/roomFilters';
import { guestsInRoom } from '@/guest_booking/occupancy';
import { RoomFiltersSort } from '@/guest_booking/components/public/booking/RoomFiltersSort';

const rate = (id: string, meal: string, price: number, extra = {}) =>
  ({ id, name: id, meal_plan_code: meal, total_price: price, is_refundable: true, free_cancellation: true, ...extra });
const rooms = [
  { id: 'exec', bed_type: 'King', view: '', extra_bed_allowed: true, amenities: [{ name: 'AC' }],
    rate_options: [rate('e-cp', 'CP', 10500, { is_refundable: false, free_cancellation: false }), rate('e-ep', 'Room Only', 10000)] },
  { id: 'deluxe', bed_type: 'Double', view: 'City View', is_pet_friendly: true, smoking_allowed: true, amenities: [{ name: 'WiFi' }],
    rate_options: [rate('d-cp', 'CP', 8500, { free_cancellation: false }), rate('d-ep', 'EP', 8000), rate('d-pkg', 'MAP', 20000, { is_package: true })] },
] as any[];
const none: RoomFilters = { searchType: 'room', maxPrice: Infinity, mealPlans: [], cancellation: [], amenities: [], bedTypes: [], views: [], policies: [] };
const ids = (f: Partial<RoomFilters>, sort: any = 'price_desc') =>
  filterRooms(rooms, { ...none, ...f }, sort).map(r => `${r.room.id}:${r.rates.map(x => x.id).join(',')}`);

describe('room filters', () => {
  it('finds room-only rates however the hotel saved them', () => {
    expect(ids({ mealPlans: ['EP'] })).toEqual(['exec:e-ep', 'deluxe:d-ep']);
    expect(mealPlanCode(' half-board ')).toBe('MAP');
    expect(mealPlanCode('Brunch')).toBe('Brunch');
  });
  it('shows only the rates with the chosen cancellation terms', () => {
    expect(ids({ cancellation: ['Non-Refundable'] })).toEqual(['exec:e-cp']);
    expect(ids({ cancellation: ['Free Cancellation'] })).toEqual(['exec:e-ep', 'deluxe:d-ep']);
    expect(ids({ cancellation: ['Free Cancellation'], mealPlans: ['CP'] })).toEqual([]);
  });
  it('needs one rate to match price and meal plan together', () => {
    expect(ids({ maxPrice: 8250 })).toEqual(['deluxe:d-ep']);
    expect(ids({ maxPrice: 8250, mealPlans: ['CP'] })).toEqual([]);
  });
  it('filters by room attributes', () => {
    expect(ids({ bedTypes: ['King'] })).toHaveLength(1);
    expect(ids({ bedTypes: ['King', 'Double'] })).toHaveLength(2);
    expect(ids({ views: ['City View'], policies: ['Pet Friendly', 'Smoking Allowed'], amenities: ['WiFi'] })).toEqual(['deluxe:d-cp,d-ep']);
    expect(ids({ policies: ['Extra Bed Allowed'] })).toEqual(['exec:e-cp,e-ep']);
    expect(ids({ amenities: ['AC', 'WiFi'] })).toEqual([]);
  });
  it('keeps packages apart and recommends the best price first', () => {
    expect(ids({ searchType: 'package' })).toEqual(['deluxe:d-pkg']);
    expect(ids({}, 'recommended')[0]).toMatch(/^deluxe/);
    expect(ids({}, 'price_desc')[0]).toMatch(/^exec/);
    expect(priceCeilingFor(rooms, 'room')).toBe(11000);
  });
  it('offers only what is on sale, plus anything still ticked', () => {
    expect(filterOptions(rooms, none).mealPlans).toEqual(['EP', 'CP']);
    expect(filterOptions(rooms, { ...none, mealPlans: ['AP'] }).mealPlans).toEqual(['EP', 'CP', 'AP']);
    const pkg = filterOptions(rooms, { ...none, searchType: 'package' });
    expect([pkg.bedTypes, pkg.amenities, pkg.policies]).toEqual([['Double'], ['WiFi'], ['Smoking Allowed', 'Pet Friendly']]);
    expect(filterOptions([], { ...none, bedTypes: ['King'] }).bedTypes).toEqual(['King']);
  });
});

it('spreads the party across the rooms', () => {
  const split = (n: number, rooms: number) => Array.from({ length: rooms }, (_, i) => guestsInRoom(n, rooms, i));
  expect(split(3, 2)).toEqual([2, 1]);
  expect(split(4, 2)).toEqual([2, 2]);
  expect(split(5, 3)).toEqual([2, 2, 1]);
  expect(split(4, 1)).toEqual([4]);
});

it('the slider can always return to any price', () => {
  const setPriceRange = vi.fn(), onReset = vi.fn();
  const noop = vi.fn();
  render(<RoomFiltersSort priceRange={[0, 300]} setPriceRange={setPriceRange} priceCeiling={590} formatCurrency={n => `INR ${n}`}
    selectedMealPlans={[]} setSelectedMealPlans={noop} selectedAmenities={[]} setSelectedAmenities={noop} selectedBedTypes={[]} setSelectedBedTypes={noop}
    selectedPolicies={[]} setSelectedPolicies={noop} selectedViews={[]} setSelectedViews={noop} selectedCancellation={[]} setSelectedCancellation={noop}
    availableMealPlans={['EP']} availableAmenities={[]} availableBedTypes={[]} availablePolicies={[]} availableViews={[]} availableCancellationTypes={[]}
    sortBy="recommended" setSortBy={noop} searchType="room" filteredRoomsCount={1} isFilterOpen setIsFilterOpen={noop} onReset={onReset} themeColor="#111" />);
  fireEvent.change(screen.getByRole('slider'), { target: { value: '590' } });
  expect(setPriceRange).toHaveBeenCalledWith([0, Infinity]);
  expect(screen.queryByText('Full Board (AP)')).toBeNull();
  fireEvent.click(screen.getByText('Reset All Filters'));
  expect(onReset).toHaveBeenCalled();
});
