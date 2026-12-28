import { describe, expect, it } from 'vitest';
import { newDraft, ruleLabels, toChange } from './rateCalendar';

const base = { roomId: 'r', from: '2027-11-01', to: '2027-11-10' };

describe('toChange', () => {
  it('sends only what was filled in', () => {
    expect(toChange(newDraft({ ...base, planId: 'bar', price: '456.23', arrival: 'closed', sales: 'open' }))).toEqual({
      room_type_id: 'r', rate_plan_id: 'bar', date_from: base.from, date_to: base.to,
      price: 456.23, closed_to_arrival: true, stop_sell: false,
    });
  });

  it('sends rooms to sell for the whole room only', () => {
    expect(toChange(newDraft({ ...base, roomsToSell: '0' }))).toMatchObject({ rate_plan_id: null, rooms_to_sell: 0 });
    expect(toChange(newDraft({ ...base, planId: 'bar', roomsToSell: '3' }))).toBe('Enter at least one thing to change.');
  });

  it('clears earlier values with nulls, ignoring typed ones', () => {
    expect(toChange(newDraft({ ...base, reset: true, price: '5' }))).toMatchObject({ price: null, stop_sell: null });
  });

  it.each([
    [{ ...base, roomId: '' , price: '5' }, 'Choose a room.'],
    [{ ...base, to: '', price: '5' }, 'Choose the dates.'],
    [{ ...base, to: '2027-10-01', price: '5' }, 'The end date is before the start date.'],
    [{ ...base, minStay: '5', maxStay: '2' }, 'Maximum stay is shorter than minimum stay.'],
  ])('explains a bad card', (values, message) => {
    expect(toChange(newDraft(values))).toBe(message);
  });
});

it('labels only the rules in force', () => {
  const day = { date: '', price: 1, has_own_price: false, min_stay: 1, max_stay: null, closed_to_arrival: false, closed_to_departure: false, stop_sell: false };
  expect(ruleLabels(day)).toEqual([]);
  expect(ruleLabels({ ...day, min_stay: 3, stop_sell: true })).toEqual(['Stop sell', 'Min 3']);
});
