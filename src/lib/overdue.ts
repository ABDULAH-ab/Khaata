import type { Customer } from "@/lib/types";

export const OVERDUE_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days since the oldest unpaid charge; 0 when nothing is owed. */
export function daysOwed(customer: Customer, now: number = Date.now()): number {
  if (!customer.owed_since) return 0;
  return Math.max(0, Math.floor((now - Date.parse(customer.owed_since)) / DAY_MS));
}

export function isOverdue(customer: Customer, now?: number): boolean {
  return daysOwed(customer, now) >= OVERDUE_DAYS;
}
