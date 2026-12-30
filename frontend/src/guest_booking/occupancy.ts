/** Guests staying in one of several rooms, spread evenly: 3 across 2 rooms is 2 then 1. */
export const guestsInRoom = (total: number, rooms: number, index: number) =>
    Math.ceil((total - index) / Math.max(1, rooms));
