import { describe, expect, it } from 'vitest';
import { defaultCurrency, formatPrice, PRICE_PER_EMPLOYEE } from './pricing';

describe('formatPrice', () => {
  it('writes dollars without cents', () => {
    expect(formatPrice(PRICE_PER_EMPLOYEE.USD, 'USD')).toBe('$299');
  });

  it('writes rupees with Indian grouping', () => {
    expect(formatPrice(PRICE_PER_EMPLOYEE.INR, 'INR')).toBe('₹24,999');
    expect(formatPrice(124_999, 'INR')).toBe('₹1,24,999');
  });
});

describe('defaultCurrency', () => {
  it('picks rupees for India, under either name of its time zone', () => {
    expect(defaultCurrency('Asia/Kolkata')).toBe('INR');
    expect(defaultCurrency('Asia/Calcutta')).toBe('INR');
  });

  it('picks dollars everywhere else, and when the time zone is unknown', () => {
    expect(defaultCurrency('America/New_York')).toBe('USD');
    expect(defaultCurrency(undefined)).toBe('USD');
  });
});
