export interface PlanDay {
  date: string;
  price: number;
  has_own_price: boolean;
  min_stay: number;
  max_stay: number | null;
  closed_to_arrival: boolean;
  closed_to_departure: boolean;
  stop_sell: boolean;
}

export interface PlanCalendar {
  id: string | null; // null: the hotel has no rate plans, only the standard rate
  name: string;
  days: PlanDay[];
}

export interface RoomRateCalendar {
  id: string;
  rate_plans: PlanCalendar[];
}

export const ALL_PLANS = 'all';
export type Toggle = 'keep' | 'open' | 'closed';

/** One card of the editor. Empty text and 'keep' leave a value as it is. */
export interface ChangeDraft {
  key: number;
  roomId: string;
  planId: string;
  from: string;
  to: string;
  weekdays: number[]; // 0 = Monday; empty = every day
  reset: boolean;
  price: string;
  roomsToSell: string;
  minStay: string;
  maxStay: string;
  arrival: Toggle;
  departure: Toggle;
  sales: Toggle;
}

let nextKey = 0;

export const newDraft = (values: Partial<ChangeDraft> = {}): ChangeDraft => ({
  roomId: '', planId: ALL_PLANS, from: '', to: '', weekdays: [], reset: false, price: '', roomsToSell: '',
  minStay: '', maxStay: '', arrival: 'keep', departure: 'keep', sales: 'keep', ...values, key: nextKey++,
});

/** The request body for one card, or a message saying what is missing. */
export function toChange(draft: ChangeDraft): Record<string, unknown> | string {
  if (!draft.roomId) return 'Choose a room.';
  if (!draft.from || !draft.to) return 'Choose the dates.';
  if (draft.to < draft.from) return 'The end date is before the start date.';

  const change: Record<string, unknown> = {
    room_type_id: draft.roomId,
    rate_plan_id: draft.planId === ALL_PLANS ? null : draft.planId,
    date_from: draft.from,
    date_to: draft.to,
  };
  if (draft.weekdays.length) change.weekdays = draft.weekdays;
  if (draft.reset) {
    return {
      ...change, price: null, min_stay: null, max_stay: null,
      closed_to_arrival: null, closed_to_departure: null, stop_sell: null,
    };
  }

  const values: Record<string, unknown> = {};
  if (draft.price) values.price = Number(draft.price);
  if (draft.roomsToSell && draft.planId === ALL_PLANS) values.rooms_to_sell = Number(draft.roomsToSell);
  if (draft.minStay) values.min_stay = Number(draft.minStay);
  if (draft.maxStay) values.max_stay = Number(draft.maxStay);
  if (draft.arrival !== 'keep') values.closed_to_arrival = draft.arrival === 'closed';
  if (draft.departure !== 'keep') values.closed_to_departure = draft.departure === 'closed';
  if (draft.sales !== 'keep') values.stop_sell = draft.sales === 'closed';
  if (!Object.keys(values).length) return 'Enter at least one thing to change.';
  if (draft.minStay && draft.maxStay && Number(draft.maxStay) < Number(draft.minStay)) {
    return 'Maximum stay is shorter than minimum stay.';
  }
  return { ...change, ...values };
}

/** Short labels for the rules in force on a day, for the calendar cell. */
export function ruleLabels(day: PlanDay): string[] {
  return [
    day.stop_sell && 'Stop sell',
    day.closed_to_arrival && 'No arrival',
    day.closed_to_departure && 'No departure',
    day.min_stay > 1 && `Min ${day.min_stay}`,
    day.max_stay && `Max ${day.max_stay}`,
  ].filter((label): label is string => !!label);
}
