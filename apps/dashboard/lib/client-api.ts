'use client';

import { trackApiCall, type EventParams } from './analytics';
import { reportClientEvent } from './client-log';

/** A failed browser-side API call, with per-field messages for forms. */
export class ClientApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly title: string,
    public readonly detail: string | undefined,
    public readonly requestId: string,
    public readonly fieldErrors: Record<string, string>,
  ) {
    super(detail ?? title);
    this.name = 'ClientApiError';
  }
}

/**
 * Browser fetch to the API through the dashboard's /api/v1 proxy (same origin, so the
 * session cookie is sent). Sends X-Request-Id, turns problem responses into
 * ClientApiError with field errors, and reports unexpected failures to the server logs.
 * Calls that change something are also product analytics events (lib/analytics.ts);
 * `analytics` adds parameters to that event.
 */
export async function clientFetch<T>(
  path: string,
  init: { method?: string; body?: unknown; analytics?: EventParams } = {},
): Promise<T> {
  const requestId = crypto.randomUUID();
  const method = init.method ?? 'GET';
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: {
        accept: 'application/json',
        'x-request-id': requestId,
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      credentials: 'same-origin',
    });
  } catch {
    reportClientEvent({
      level: 'warn',
      message: 'API request failed before a response',
      request_id: requestId,
      context: { path },
    });
    trackApiCall(method, path, { ok: false, status: 0, code: 'network_error' });
    throw new ClientApiError(
      0,
      'network_error',
      "Can't reach the server",
      'Check your connection and try again.',
      requestId,
      {},
    );
  }

  if (response.ok) trackApiCall(method, path, { ok: true }, init.analytics);
  if (response.status === 204) return undefined as T;
  const body = (await response.json().catch(() => undefined)) as
    Record<string, unknown> | undefined;
  if (response.ok) return body as T;

  const fieldErrors: Record<string, string> = {};
  if (Array.isArray(body?.errors)) {
    for (const e of body.errors as { path?: string; message?: string }[]) {
      // A list item's error ("tags.2") belongs to the list's field ("tags").
      const path = e.path?.replace(/\.\d+(\..*)?$/, '');
      if (path && e.message && !fieldErrors[path]) fieldErrors[path] = e.message;
    }
  }
  const error = new ClientApiError(
    response.status,
    typeof body?.code === 'string' ? body.code : `http_${response.status}`,
    typeof body?.title === 'string' ? body.title : 'Request failed',
    typeof body?.detail === 'string' ? body.detail : undefined,
    typeof body?.request_id === 'string' ? body.request_id : requestId,
    fieldErrors,
  );
  trackApiCall(method, path, { ok: false, status: error.status, code: error.code });
  if (response.status >= 500) {
    reportClientEvent({
      level: 'error',
      message: `API ${response.status} on ${path}`,
      request_id: error.requestId,
      context: { code: error.code },
    });
  }
  if (response.status === 401 && typeof window !== 'undefined') {
    window.location.assign(`/sign-in?next=${encodeURIComponent(window.location.pathname)}`);
  }
  return Promise.reject(error);
}
