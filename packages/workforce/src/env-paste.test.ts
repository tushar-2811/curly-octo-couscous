import { describe, expect, it } from 'vitest';
import { parseEnvText } from './repos';

describe('settings pasted as a .env file', () => {
  it('reads names and values, with export, quotes and comments', () => {
    const r = parseEnvText(
      [
        '# API',
        'NEXT_PUBLIC_API_URL=https://api.staging.example.com',
        'export SENTRY_DSN="https://abc@sentry.example/1"',
        "SITE_NAME='Mint Money'",
        'FEATURE_X=on   # turned on for tests',
        'QUOTED="has # hash and \\"quotes\\""',
        '',
        'SPACED = value with spaces',
        'NEXT_PUBLIC_API_URL=https://api.later.example.com',
      ].join('\r\n'),
    );
    expect(r.entries).toEqual([
      { name: 'SENTRY_DSN', value: 'https://abc@sentry.example/1' },
      { name: 'SITE_NAME', value: 'Mint Money' },
      { name: 'FEATURE_X', value: 'on' },
      { name: 'QUOTED', value: 'has # hash and "quotes"' },
      { name: 'SPACED', value: 'value with spaces' },
      // Given twice: the last one wins, as with dotenv.
      { name: 'NEXT_PUBLIC_API_URL', value: 'https://api.later.example.com' },
    ]);
    expect(r.skipped).toEqual([]);
  });

  it('says which lines were skipped and why, never their values', () => {
    const r = parseEnvText(
      ['just text', 'PATH=/evil', 'EMPTY=', 'BAD-NAME=x', 'MULTI="first line', 'OK=1'].join('\n'),
    );
    expect(r.entries).toEqual([{ name: 'OK', value: '1' }]);
    expect(r.skipped).toEqual([
      { line: 1, name: null, reason: 'not NAME=value' },
      { line: 2, name: 'PATH', reason: 'this name cannot be used' },
      { line: 3, name: 'EMPTY', reason: 'no value' },
      { line: 4, name: 'BAD-NAME', reason: 'this name cannot be used' },
      {
        line: 5,
        name: 'MULTI',
        reason: 'its quote is not closed (values over several lines are not supported)',
      },
    ]);
    expect(JSON.stringify(r.skipped)).not.toContain('/evil');
  });
});
