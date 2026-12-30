import { describe, expect, it } from 'vitest';
import { getAdvice, type AdviceInput } from '@/analytics/advice';

const week = (rooms: number) => Array.from({ length: 7 }, (_, i) => ({ date: `d${i}`, rooms }));
const funnel = (v: number, r: number, c: number, b: number) => [
  { stage: 'Visitors', count: v }, { stage: 'Room Views', count: r }, { stage: 'Checkout', count: c }, { stage: 'Booked', count: b },
];
const healthy: AdviceInput = {
  total_visitors: 100, total_bookings: 10, funnel_data: funnel(100, 70, 15, 10),
  cancellations_count: 1, cancellation_rate: 9, total_rooms: 10, occupancy_forecast: week(6),
};
const ids = (change: Partial<AdviceInput>) => getAdvice({ ...healthy, ...change }, 30).map(a => a.id);

describe('getAdvice', () => {
  it('says nothing when all is well', () => expect(ids({})).toEqual([]));

  it('spots each problem', () => {
    expect(ids({ funnel_data: funnel(100, 70, 15, 4) })).toEqual(['checkout']);
    expect(ids({ occupancy_forecast: week(1) })).toEqual(['empty-week']);
    expect(ids({ cancellations_count: 5, cancellation_rate: 33 })).toEqual(['cancellations']);
    expect(ids({ funnel_data: funnel(100, 20, 15, 10) })).toEqual(['room-views']);
    expect(ids({ total_visitors: 12, funnel_data: funnel(12, 9, 3, 2) })).toEqual(['few-visitors']);
  });

  it('stays quiet on too little data', () => {
    expect(ids({ funnel_data: funnel(100, 70, 4, 0) })).toEqual([]);
    expect(ids({ total_bookings: 2, cancellations_count: 1, cancellation_rate: 33.3 })).toEqual([]);
    expect(ids({ total_rooms: 0, occupancy_forecast: week(0) })).toEqual([]);
  });

  it('never counts more rooms than the hotel has', () => {
    expect(getAdvice({ ...healthy, occupancy_forecast: [{ date: 'd', rooms: 99 }, ...week(0).slice(1)] }, 30)[0].title)
      .toBe('60 of 70 room nights are empty in the next 7 days');
  });

  it('keeps to three steps', () => {
    expect(ids({ total_visitors: 25, funnel_data: funnel(25, 9, 8, 1), occupancy_forecast: week(0), cancellations_count: 5, cancellation_rate: 40 }))
      .toEqual(['checkout', 'empty-week', 'cancellations']);
  });
});
