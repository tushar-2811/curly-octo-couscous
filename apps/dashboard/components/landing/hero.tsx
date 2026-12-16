'use client';

import { ArrowRight, Code2, Eye, GitPullRequest, Ticket } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { LiveDot } from './header';
import { FigmaIcon } from './icons';
import { useReducedMotion, useTicker } from './reveal';

const STEPS = [
  {
    step: '01',
    label: 'Gets the ticket',
    text: 'Assigned or mentioned in Jira',
    sub: 'Asks for the ticket if you only chat',
    Icon: Ticket,
  },
  {
    step: '02',
    label: 'Reads the design',
    text: 'Opens the Figma frame on the ticket',
    sub: 'Spacing, colors and text, as drawn',
    Icon: ({ className }: { className?: string }) => <FigmaIcon className={className} />,
  },
  {
    step: '03',
    label: 'Opens the pull request',
    text: 'Writes the code, runs your checks',
    sub: 'Lint, types, tests and build pass first',
    Icon: GitPullRequest,
  },
  {
    step: '04',
    label: 'Shows its work',
    text: 'Posts screenshots on the ticket',
    sub: 'Then answers every review comment',
    Icon: Eye,
  },
];

const STEP_MS = 3200;

export function Hero({ signedIn }: { signedIn: boolean }) {
  const reduced = useReducedMotion();
  const [current, setCurrent] = useState(0);
  const [paused, setPaused] = useState(false);
  useTicker(!paused && !reduced, STEP_MS, () => setCurrent((c) => (c + 1) % STEPS.length));

  return (
    <section
      data-track-view="hero"
      className="bg-hairline-grid relative border-b border-gray-300 pt-28 pb-20 sm:pt-36"
    >
      <div className="mx-auto max-w-5xl px-4 text-center sm:px-6">
        <div className="animate-rise mb-8 inline-flex flex-wrap items-center justify-center gap-2 rounded-full border border-gray-300 bg-[#fafafa] px-3.5 py-1.5">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
            <LiveDot size="size-2" />
            <Code2 className="size-3.5" aria-hidden />
            Nova, frontend engineer · live
          </span>
          <span className="hidden text-gray-300 sm:inline" aria-hidden>
            |
          </span>
          <span className="hidden text-xs font-medium text-gray-600 sm:inline">
            New: Vinay, backend engineer
          </span>
        </div>

        <h1
          className="animate-rise mx-auto max-w-4xl text-4xl text-balance leading-[1.06] font-extrabold tracking-[-0.035em] sm:text-6xl lg:text-[64px]"
          style={{ animationDelay: '60ms' }}
        >
          Hire AI employees that work inside your existing team.
        </h1>

        <p
          className="animate-rise mx-auto mt-6 max-w-2xl text-base leading-relaxed text-gray-600 sm:text-lg"
          style={{ animationDelay: '120ms' }}
        >
          Start with Nova, an AI frontend engineer. Give it a Jira ticket: it reads the Figma,
          writes the code, opens the pull request and fixes what your reviewers ask for.
        </p>

        <div
          className="animate-rise mt-8 flex flex-wrap items-center justify-center gap-3"
          style={{ animationDelay: '180ms' }}
        >
          <Link
            href={signedIn ? '/employees' : '#waitlist'}
            data-track="cta_click"
            data-track-location="hero"
            data-track-label={signedIn ? 'open_employees' : 'request_access'}
            className="group inline-flex items-center gap-2 rounded-full bg-black px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-gray-600"
          >
            {signedIn ? 'Go to your AI employees' : 'Request beta access'}
            <ArrowRight
              className="size-4 transition-transform group-hover:translate-x-0.5"
              aria-hidden
            />
          </Link>
          <a
            href="#how-it-works"
            data-track="cta_click"
            data-track-location="hero"
            data-track-label="watch_nova"
            className="inline-flex items-center gap-2 rounded-full border border-gray-300 bg-white px-6 py-3 text-sm font-semibold transition-colors hover:border-gray-600 hover:bg-[#fafafa]"
          >
            Watch Nova work
          </a>
        </div>

        <p className="mt-5 font-mono text-xs text-gray-600">
          No new tools to learn · Works in Jira, GitHub, Bitbucket, Gmail and Google Chat
        </p>

        <div
          className="mt-14 overflow-hidden rounded-2xl border border-gray-300 bg-white text-left"
          onMouseEnter={() => setPaused(true)}
          onMouseLeave={() => setPaused(false)}
        >
          <div className="flex items-center justify-between border-b border-gray-300 bg-[#fafafa] px-4 py-2.5">
            <span className="font-mono text-[11px] tracking-wider text-gray-600 uppercase">
              One ticket, start to finish
            </span>
            <span className="font-mono text-[11px] text-gray-600">
              {paused ? 'paused' : `step ${current + 1} of ${STEPS.length}`}
            </span>
          </div>
          <div className="grid grid-cols-1 divide-y divide-gray-300 sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
            {STEPS.map((item, i) => {
              const on = i === current;
              return (
                <button
                  type="button"
                  key={item.step}
                  onClick={() => setCurrent(i)}
                  aria-pressed={on}
                  className={`relative flex flex-col justify-between p-5 text-left transition-colors ${on ? 'bg-white' : 'bg-white hover:bg-[#fafafa]'}`}
                >
                  <div className="mb-3.5 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span
                        className={`flex size-7 items-center justify-center rounded-lg transition-colors ${on ? 'bg-black text-white' : 'bg-gray-100 text-black'}`}
                      >
                        <item.Icon className="size-4" />
                      </span>
                      <span className="font-mono text-xs font-semibold text-gray-600">
                        {item.step}
                      </span>
                    </div>
                    <ArrowRight
                      className={`size-3.5 transition-all ${on ? 'translate-x-0.5 text-black' : 'text-gray-300'}`}
                      aria-hidden
                    />
                  </div>
                  <div>
                    <div className="mb-1 font-mono text-[10px] tracking-wider text-gray-600 uppercase">
                      {item.label}
                    </div>
                    <div className="text-sm leading-snug font-semibold">{item.text}</div>
                    <div className="mt-1 text-xs text-gray-600">{item.sub}</div>
                  </div>
                  <span className="absolute inset-x-0 bottom-0 h-0.5 bg-gray-100" aria-hidden>
                    {on && (
                      <span
                        key={`${current}-${paused}`}
                        className={`block h-full w-full bg-black ${paused || reduced ? '' : 'animate-progress'}`}
                        style={{ animationDuration: `${STEP_MS}ms` }}
                      />
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}
