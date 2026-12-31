/**
 * "What to do now": turns the numbers into at most three plain next steps.
 * Each rule needs enough data behind it, so one cancelled booking or one quiet
 * day never raises an alarm.
 */
export interface AdviceInput {
  total_visitors: number;
  total_bookings: number;
  funnel_data: { stage: string; count: number }[];
  cancellations_count?: number;
  cancellation_rate?: number;
  total_rooms?: number;
  occupancy_forecast?: { date: string; rooms?: number }[];
}

export interface Advice { id: string; title: string; why: string; action: string; to: string }

/** "1 booking", "2 bookings" */
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

/** "2026-12-26" as "26 Dec" */
export const shortDay = (iso: string, opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' }) =>
  new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', opts);

export function getAdvice(d: AdviceInput, days: number): Advice[] {
  const reached = (stage: string) => d.funnel_data.find(s => s.stage === stage)?.count ?? 0;
  const advice: Advice[] = [];

  const checkout = reached('Checkout');
  const left = checkout - reached('Booked');
  if (checkout >= 5 && left > checkout / 2) advice.push({
    id: 'checkout',
    title: `${left} of ${checkout} guests left at checkout`,
    why: 'They had chosen a room and dates. Check that the final price with tax is no surprise.',
    action: 'Check taxes', to: '/taxes',
  });

  const week = d.occupancy_forecast ?? [];
  const nights = (d.total_rooms ?? 0) * week.length;
  const empty = nights - week.reduce((sum, day) => sum + Math.min(day.rooms ?? 0, d.total_rooms ?? 0), 0);
  if (nights > 0 && empty >= nights * 0.7) advice.push({
    id: 'empty-week',
    title: `${empty} of ${nights} room nights are empty in the next 7 days`,
    why: 'An empty night can never be sold again. A lower price or an offer for these dates can fill some.',
    action: 'Change prices', to: '/availability',
  });

  const cancelled = d.cancellations_count ?? 0;
  if (cancelled >= 3 && (d.cancellation_rate ?? 0) > 15) advice.push({
    id: 'cancellations',
    title: `${cancelled} of ${cancelled + d.total_bookings} bookings were cancelled`,
    why: 'Offer a slightly cheaper rate that cannot be refunded, next to your flexible one.',
    action: 'Open rate plans', to: '/rates',
  });

  const viewed = reached('Room Views');
  if (d.total_visitors >= 20 && viewed < d.total_visitors * 0.4) advice.push({
    id: 'room-views',
    title: `Only ${viewed} of ${d.total_visitors} visitors opened a room`,
    why: 'Bright photos and a clear first line help guests look further.',
    action: 'Improve rooms', to: '/rooms',
  });

  if (d.total_visitors < days) advice.push({
    id: 'few-visitors',
    title: 'Fewer than one visitor a day',
    why: 'Add the booking box to your own website, so people already looking at your hotel can book.',
    action: 'Add to website', to: '/integration/search-widget',
  });

  return advice.slice(0, 3);
}
