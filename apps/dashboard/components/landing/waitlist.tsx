'use client';

import { CheckCircle2 } from 'lucide-react';
import Link from 'next/link';
import { useRef, useState, type FormEvent } from 'react';
import { FormAlert } from '@/components/form-alert';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { SelectField } from '@/components/ui/select-field';
import { TextareaField } from '@/components/ui/textarea-field';
import { track } from '@/lib/analytics';
import { clientFetch } from '@/lib/client-api';
import { LANDING_ONLY } from '@/lib/site';
import { useFormErrors } from '@/lib/use-form-errors';

const TEAM_SIZES = [
  { value: '', label: 'Choose one' },
  { value: '1-10', label: '1–10 people' },
  { value: '11-50', label: '11–50 people' },
  { value: '51-200', label: '51–200 people' },
  { value: '201-1000', label: '201–1,000 people' },
  { value: '1000+', label: 'More than 1,000' },
];

/** Where the visitor came from (?utm_source=twitter), kept with the request. */
function source(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const p = new URLSearchParams(window.location.search);
  return (p.get('utm_source') ?? p.get('ref') ?? undefined)?.slice(0, 100);
}

/** The private beta waitlist form. */
export function Waitlist() {
  const [sending, setSending] = useState(false);
  const started = useRef(false);
  const [done, setDone] = useState<string | null>(null);
  const errors = useFormErrors();

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const value = (k: string) => {
      const v = String(form.get(k) ?? '').trim();
      return v === '' ? undefined : v;
    };
    errors.clear();
    setSending(true);
    try {
      // The website-only deployment saves the request itself (app/api/waitlist).
      await clientFetch(LANDING_ONLY ? '/waitlist' : '/v1/beta/waitlist', {
        method: 'POST',
        body: {
          email: value('email') ?? '',
          name: value('name') ?? '',
          company: value('company') ?? '',
          role: value('role'),
          team_size: value('team_size'),
          use_case: value('use_case'),
          source: source(),
          website: value('website'),
        },
        analytics: { team_size: value('team_size'), source: source() ?? 'direct' },
      });
      setDone(value('email') ?? '');
    } catch (err) {
      errors.fail(err);
    } finally {
      setSending(false);
    }
  }

  return (
    <section
      id="waitlist"
      data-track-view="waitlist"
      className="scroll-mt-20 border-b border-gray-300 bg-[#fafafa] py-24"
    >
      <div className="mx-auto grid max-w-5xl gap-10 px-4 sm:px-6 lg:grid-cols-[1fr_1.2fr]">
        <div>
          <p className="text-xs font-semibold tracking-widest text-gray-600 uppercase">
            Private beta
          </p>
          <h2 className="mt-3 text-3xl font-bold tracking-tight text-balance sm:text-4xl">
            Get your first AI employees
          </h2>
          <p className="mt-4 text-sm leading-relaxed text-gray-600 sm:text-base">
            We&apos;re letting in a small number of startups and growing teams. Tell us about yours
            and we&apos;ll email you when your company is in.
          </p>
          <ul className="mt-6 space-y-2 text-sm">
            <li>AI frontend, backend and QA engineers that work your Jira tickets</li>
            <li>Pull requests with checks and evidence, in your own repositories</li>
            <li>They work in Google Chat with your team, and ask when they need to</li>
            <li>Coming next: an AI accounts executive for your finance team</li>
          </ul>
        </div>
        <div className="rounded-2xl border border-gray-300 bg-white p-6 sm:p-8">
          {done !== null ? (
            <div role="status" className="flex gap-3">
              <CheckCircle2 className="mt-0.5 size-5 shrink-0" aria-hidden />
              <div>
                <p className="font-semibold">You&apos;re on the list</p>
                <p className="mt-1 text-sm text-gray-600">
                  We&apos;ll email {done || 'you'} when your company is in the beta.
                </p>
              </div>
            </div>
          ) : (
            <form
              onSubmit={submit}
              onFocus={() => {
                if (!started.current) track('waitlist_start');
                started.current = true;
              }}
              noValidate
              className="grid gap-4 sm:grid-cols-2"
            >
              {errors.alert && (
                <div className="sm:col-span-2">
                  <FormAlert
                    title={errors.alert.title}
                    detail={errors.alert.detail}
                    requestId={errors.alert.requestId}
                  />
                </div>
              )}
              <Field
                id="email"
                label="Work email"
                type="email"
                autoComplete="email"
                required
                error={errors.fieldErrors.email}
                onChange={() => errors.touch('email')}
                className="sm:col-span-2"
              />
              <Field
                id="name"
                label="Your name"
                autoComplete="name"
                required
                error={errors.fieldErrors.name}
                onChange={() => errors.touch('name')}
              />
              <Field
                id="company"
                label="Company"
                autoComplete="organization"
                required
                error={errors.fieldErrors.company}
                onChange={() => errors.touch('company')}
              />
              <Field
                id="role"
                label="Your role (optional)"
                autoComplete="organization-title"
                error={errors.fieldErrors.role}
                onChange={() => errors.touch('role')}
              />
              <SelectField
                id="team_size"
                label="Team size (optional)"
                options={TEAM_SIZES}
                defaultValue=""
                error={errors.fieldErrors.team_size}
                onChange={() => errors.touch('team_size')}
              />
              <TextareaField
                id="use_case"
                label="What would you give them first? (optional)"
                rows={3}
                maxLength={1000}
                error={errors.fieldErrors.use_case}
                onChange={() => errors.touch('use_case')}
                className="sm:col-span-2"
              />
              {/* Hidden from people; bots fill it in. */}
              <div aria-hidden className="absolute -left-[9999px] h-0 w-0 overflow-hidden">
                <label htmlFor="website">Website</label>
                <input id="website" name="website" tabIndex={-1} autoComplete="off" />
              </div>
              <div className="sm:col-span-2">
                <Button type="submit" loading={sending} className="w-full sm:w-auto">
                  {sending ? 'Sending…' : 'Request beta access'}
                </Button>
                <p className="mt-3 text-xs text-gray-600">
                  By requesting access you agree to our{' '}
                  <Link href="/terms" className="underline underline-offset-2 hover:text-black">
                    Terms
                  </Link>{' '}
                  and{' '}
                  <Link href="/privacy" className="underline underline-offset-2 hover:text-black">
                    Privacy Policy
                  </Link>
                  .
                </p>
              </div>
            </form>
          )}
        </div>
      </div>
    </section>
  );
}
