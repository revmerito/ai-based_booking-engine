/** What a guest still has to pay. */
export const balanceDue = (b: { total_amount: number; paid_amount?: number }): number =>
  Math.max(0, Math.round((b.total_amount - (b.paid_amount ?? 0)) * 100) / 100);
