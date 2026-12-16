import { describe, expect, it } from 'vitest';
import { loadWorkerConfig } from './config';

const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/db' };

describe('worker config: Google Analytics', () => {
  it('treats empty GA settings as not set', () => {
    const c = loadWorkerConfig({ ...base, GA_MEASUREMENT_ID: '', GA_API_SECRET: '  ' });
    expect(c.GA_MEASUREMENT_ID).toBeUndefined();
    expect(c.GA_API_SECRET).toBeUndefined();
  });

  it('accepts a measurement id and secret, and refuses a wrong id', () => {
    const c = loadWorkerConfig({
      ...base,
      GA_MEASUREMENT_ID: ' G-PSKDHSZ3TM ',
      GA_API_SECRET: 'abcdefghijklmnop',
    });
    expect(c.GA_MEASUREMENT_ID).toBe('G-PSKDHSZ3TM');
    expect(() => loadWorkerConfig({ ...base, GA_MEASUREMENT_ID: 'UA-123' })).toThrow(
      /GA_MEASUREMENT_ID/,
    );
  });
});
