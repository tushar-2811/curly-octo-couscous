import { GoogleApiError } from '@aiw/engine';
import { describe, expect, it } from 'vitest';
import { permanent } from './google-runner';

describe('google events that fail', () => {
  it('drops the ones Google refuses for good, and retries the rest', () => {
    expect(permanent(new GoogleApiError('forbidden', 'no access', 403))).toBe(true);
    expect(permanent(new GoogleApiError('not_found', 'gone', 404))).toBe(true);
    expect(permanent(new GoogleApiError('bad_request', 'bad', 400))).toBe(true);
    // Linking the account again fixes a rejected token: keep the event until then.
    expect(permanent(new GoogleApiError('reauth_required', 'relink', 401))).toBe(false);
    expect(permanent(new GoogleApiError('unavailable', 'later', 503))).toBe(false);
    expect(permanent(new Error('database down'))).toBe(false);
  });
});
