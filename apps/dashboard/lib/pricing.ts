/**
 * The prices on the pricing page, in one place. Change them here; the page and its FAQ
 * read from this file. Everyone pays nothing during the private beta; the Terms promise
 * at least 30 days' notice before anything is charged.
 */

export type Currency = 'USD' | 'INR';

export const CURRENCIES: readonly Currency[] = ['USD', 'INR'];

/** Monthly price of one AI employee, in whole units of each currency (before tax). */
export const PRICE_PER_EMPLOYEE: Record<Currency, number> = {
  USD: 299,
  INR: 24_999,
};

/** "$299" or "₹24,999": whole units, grouped the way each currency is usually written. */
export function formatPrice(amount: number, currency: Currency): string {
  return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
    style: 'currency',
    currency,
    maximumFractionDigits: 0,
  }).format(amount);
}

/** INR for visitors whose browser is set to India's time zone, USD for everyone else. */
export function defaultCurrency(timeZone: string | undefined): Currency {
  return timeZone === 'Asia/Kolkata' || timeZone === 'Asia/Calcutta' ? 'INR' : 'USD';
}
