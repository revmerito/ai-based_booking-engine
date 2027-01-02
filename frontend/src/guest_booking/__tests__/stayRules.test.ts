import { addDays, format } from 'date-fns';
import { describe, expect, it } from 'vitest';
import { allowedStay, stayProblem } from '@/guest_booking/dates';

const day = (n: number) => addDays(new Date(), n);
const text = (s: { from: Date; to: Date }) => [s.from, s.to].map((d) => format(d, 'yyyy-MM-dd'));

describe('allowedStay', () => {
  it.each([
    ['one night, two needed', 0, 1, { min_nights: 2 }, 0, 2],
    ['too soon', 0, 1, { advance_purchase_days: 3 }, 3, 4],
    ['both rules', 0, 1, { min_nights: 2, advance_purchase_days: 3 }, 3, 5],
    ['an old link', -5, -3, {}, 0, 1],
    ['already fine', 4, 9, { min_nights: 2, advance_purchase_days: 3 }, 4, 9],
  ])('%s', (_, from, to, rules, wantFrom, wantTo) => {
    const stay = allowedStay(day(from), day(to), rules);
    expect(text(stay)).toEqual(text({ from: day(wantFrom), to: day(wantTo) }));
    expect(stayProblem(stay.from, stay.to, rules)).toBeNull();
  });
});
