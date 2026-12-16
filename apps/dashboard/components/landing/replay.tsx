'use client';

import {
  Check,
  CircleDot,
  Eye,
  GitPullRequest,
  MessageSquare,
  Pause,
  Play,
  RotateCcw,
  Terminal,
  Ticket,
  WifiOff,
} from 'lucide-react';
import { type ComponentType, type ReactNode, useEffect, useRef, useState } from 'react';
import { FigmaIcon, JiraIcon } from './icons';
import { Reveal, useReducedMotion, useTicker } from './reveal';

type Step = {
  time: string;
  title: string;
  detail: string;
  Icon: ComponentType<{ className?: string }>;
  View: ComponentType;
};

const STEP_MS = 4200;

/** An example ticket, played back step by step: what Nova actually does and leaves behind. */
const STEPS: Step[] = [
  {
    time: '09:02',
    title: 'Picks up the ticket',
    detail: 'Assigned in Jira. It moves the ticket to In Progress and says it started.',
    Icon: Ticket,
    View: TicketView,
  },
  {
    time: '09:03',
    title: 'Reads the Figma design',
    detail: 'Opens the frame linked on the ticket: layout, spacing, colors and text.',
    Icon: ({ className }) => <FigmaIcon className={className} />,
    View: FigmaView,
  },
  {
    time: '09:04',
    title: 'Writes the code in a sandbox',
    detail: 'A fresh copy of your repository, no internet, no access to your keys.',
    Icon: Terminal,
    View: SandboxView,
  },
  {
    time: '09:19',
    title: 'Opens the pull request',
    detail: 'Only after your lint, type checks, tests and build pass.',
    Icon: GitPullRequest,
    View: PullRequestView,
  },
  {
    time: '09:21',
    title: 'Posts screenshots on the ticket',
    detail: 'Starts the app, signs in as your test user and captures the changed pages.',
    Icon: Eye,
    View: EvidenceView,
  },
  {
    time: '10:47',
    title: 'Answers the review',
    detail: 'Fixes what reviewers ask for, pushes, and replies on each comment.',
    Icon: MessageSquare,
    View: ReviewView,
  },
];

export function Replay() {
  const reduced = useReducedMotion();
  const [current, setCurrent] = useState(0);
  const [playing, setPlaying] = useState(false);
  const section = useRef<HTMLElement>(null);

  // Start playing the first time the section is on screen, not while it is still below.
  useEffect(() => {
    const el = section.current;
    if (!el || typeof IntersectionObserver === 'undefined') return setPlaying(true);
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setPlaying(true);
          observer.disconnect();
        }
      },
      { threshold: 0.35 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const running = playing && !reduced;
  const finished = current === STEPS.length - 1;

  useTicker(running, STEP_MS, () => {
    if (current >= STEPS.length - 1) setPlaying(false);
    else setCurrent(current + 1);
  });

  const toggle = () => {
    if (running) return setPlaying(false);
    if (finished) setCurrent(0);
    setPlaying(true);
  };

  const step = STEPS[current] ?? STEPS[0]!;

  return (
    <section
      ref={section}
      id="how-it-works"
      data-track-view="how_it_works"
      className="scroll-mt-16 border-b border-gray-300 bg-white py-24"
    >
      <div className="mx-auto max-w-5xl px-4 sm:px-6">
        <Reveal className="mx-auto mb-12 max-w-2xl text-center">
          <span className="font-mono text-xs font-semibold tracking-widest text-gray-600 uppercase">
            How it works
          </span>
          <h2 className="mt-3 text-3xl font-bold tracking-tight text-balance sm:text-4xl">
            Watch Nova take a ticket.
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-gray-600 sm:text-base">
            Everything it does leaves a trace where your team already looks: the ticket, the pull
            request and the review.
          </p>
        </Reveal>

        <Reveal delay={80}>
          <div className="grid overflow-hidden rounded-2xl border border-gray-300 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
            <ol className="divide-y divide-gray-300 border-b border-gray-300 lg:border-r lg:border-b-0">
              {STEPS.map((s, i) => {
                const on = i === current;
                const done = i < current;
                return (
                  <li key={s.title}>
                    <button
                      type="button"
                      onClick={() => {
                        setCurrent(i);
                        setPlaying(false);
                      }}
                      aria-current={on ? 'step' : undefined}
                      className={`relative flex w-full items-start gap-3 px-5 py-4 text-left transition-colors ${on ? 'bg-[#fafafa]' : 'hover:bg-[#fafafa]'}`}
                    >
                      <span
                        className={`mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg transition-colors ${on ? 'bg-black text-white' : done ? 'bg-gray-100 text-black' : 'border border-gray-300 text-gray-600'}`}
                      >
                        {done ? <Check className="size-3.5" /> : <s.Icon className="size-3.5" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-baseline justify-between gap-2">
                          <span
                            className={`text-sm font-semibold ${on || done ? 'text-black' : 'text-gray-600'}`}
                          >
                            {s.title}
                          </span>
                          <span className="font-mono text-[11px] text-gray-600">{s.time}</span>
                        </span>
                        {on && (
                          <span className="animate-rise mt-1 block text-xs leading-relaxed text-gray-600">
                            {s.detail}
                          </span>
                        )}
                      </span>
                      {on && (
                        <span className="absolute inset-y-0 left-0 w-0.5 bg-gray-100" aria-hidden>
                          <span
                            key={`${current}-${running}`}
                            className={`block h-full w-full bg-black ${running ? 'animate-progress-y' : ''}`}
                            style={{ animationDuration: `${STEP_MS}ms` }}
                          />
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ol>

            <div className="flex min-h-[380px] flex-col bg-[#fafafa]">
              <div className="flex items-center justify-between border-b border-gray-300 bg-white px-4 py-2.5">
                <span className="flex items-center gap-2 font-mono text-[11px] text-gray-600">
                  <span className="flex gap-1" aria-hidden>
                    <span className="size-2 rounded-full bg-gray-300" />
                    <span className="size-2 rounded-full bg-gray-300" />
                    <span className="size-2 rounded-full bg-gray-300" />
                  </span>
                  example ticket · PF-128
                </span>
                <button
                  type="button"
                  onClick={toggle}
                  className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-2 py-1 font-mono text-[11px] text-gray-600 hover:border-gray-600 hover:text-black"
                  aria-label={running ? 'Pause' : finished ? 'Replay' : 'Play'}
                >
                  {running ? (
                    <Pause className="size-3" />
                  ) : finished ? (
                    <RotateCcw className="size-3" />
                  ) : (
                    <Play className="size-3" />
                  )}
                  {running ? 'pause' : finished ? 'replay' : 'play'}
                </button>
              </div>
              <div
                key={current}
                className="animate-rise flex flex-1 items-center justify-center p-5 sm:p-8"
              >
                <step.View />
              </div>
            </div>
          </div>
        </Reveal>
      </div>
    </section>
  );
}

/* ── The six views: small, honest pictures of what each step leaves behind ───────────── */

function Panel({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={`w-full max-w-md rounded-xl border border-gray-300 bg-white shadow-sm ${className}`}
    >
      {children}
    </div>
  );
}

function Avatar({ label, dark = false }: { label: string; dark?: boolean }) {
  return (
    <span
      className={`flex size-6 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${dark ? 'bg-black text-white' : 'bg-gray-100 text-black'}`}
      aria-hidden
    >
      {label}
    </span>
  );
}

function TicketView() {
  return (
    <Panel>
      <div className="flex items-center gap-2 border-b border-gray-300 px-4 py-3">
        <JiraIcon className="size-4" />
        <span className="font-mono text-xs text-gray-600">PF-128</span>
        <span className="ml-auto rounded-md bg-black px-2 py-0.5 text-[10px] font-semibold text-white">
          IN PROGRESS
        </span>
      </div>
      <div className="space-y-3 px-4 py-4">
        <p className="text-sm font-semibold">Add an empty state to the Projects page</p>
        <p className="text-xs leading-relaxed text-gray-600">
          When a team has no projects, show the illustration and a “Create project” button. Design:
          figma.com/design/…/Projects?node-id=42-7
        </p>
        <div className="flex items-center gap-2 text-xs">
          <span className="text-gray-600">Assignee</span>
          <Avatar label="N" dark />
          <span className="font-medium">Nova</span>
        </div>
        <div className="flex gap-2 rounded-lg bg-[#fafafa] p-3">
          <Avatar label="N" dark />
          <p className="text-xs leading-relaxed">
            Started on this. I’ll open a pull request when the checks pass.
          </p>
        </div>
      </div>
    </Panel>
  );
}

function FigmaView() {
  const facts = [
    ['Frame', 'Projects / Empty'],
    ['Heading', 'Inter 20 / 600'],
    ['Gap', '16 px · padding 48 px'],
    ['Button', 'Create project · primary'],
  ];
  return (
    <Panel>
      <div className="flex items-center gap-2 border-b border-gray-300 px-4 py-3">
        <FigmaIcon className="size-4" />
        <span className="text-xs font-medium">Projects — Empty state</span>
      </div>
      <div className="grid grid-cols-2 gap-4 p-4">
        <div className="flex aspect-[4/3] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-gray-300 bg-[#fafafa]">
          <span className="size-8 rounded-full bg-gray-100" />
          <span className="h-1.5 w-16 rounded bg-gray-300" />
          <span className="h-1 w-20 rounded bg-gray-100" />
          <span className="mt-1 h-3 w-14 rounded bg-black" />
        </div>
        <dl className="space-y-2 self-center">
          {facts.map(([k, v]) => (
            <div key={k}>
              <dt className="font-mono text-[10px] text-gray-600 uppercase">{k}</dt>
              <dd className="text-xs font-medium">{v}</dd>
            </div>
          ))}
        </dl>
      </div>
    </Panel>
  );
}

function SandboxView() {
  const lines: [string, boolean][] = [
    ['git checkout -b nova/pf-128-empty-state', false],
    ['edit src/pages/projects.tsx', false],
    ['edit src/components/empty-state.tsx', false],
    ['pnpm lint', true],
    ['pnpm typecheck', true],
    ['pnpm test', true],
    ['pnpm build', true],
  ];
  return (
    <div className="w-full max-w-md overflow-hidden rounded-xl border border-black bg-black font-mono text-xs text-white shadow-sm">
      <div className="flex items-center justify-between border-b border-white/10 px-4 py-2.5 text-[11px] text-white/60">
        <span>sandbox · your-app</span>
        <span className="inline-flex items-center gap-1.5">
          <WifiOff className="size-3" aria-hidden /> network off
        </span>
      </div>
      <div className="space-y-1.5 p-4">
        {lines.map(([line, check], i) => (
          <div
            key={line}
            className="animate-rise flex items-center justify-between gap-3"
            style={{ animationDelay: `${i * 260}ms` }}
          >
            <span className="truncate">
              <span className="text-white/40">$ </span>
              {line}
            </span>
            {check && <Check className="size-3.5 shrink-0" aria-label="passed" />}
          </div>
        ))}
      </div>
    </div>
  );
}

function PullRequestView() {
  return (
    <Panel>
      <div className="space-y-3 px-4 py-4">
        <div className="flex items-start gap-2">
          <GitPullRequest className="mt-0.5 size-4 shrink-0" aria-hidden />
          <div>
            <p className="text-sm font-semibold">
              PF-128: Add an empty state to the Projects page{' '}
              <span className="font-normal text-gray-600">#74</span>
            </p>
            <p className="mt-0.5 text-xs text-gray-600">
              nova wants to merge 3 commits into <span className="font-mono">main</span>
            </p>
          </div>
        </div>
        <div className="flex gap-3 font-mono text-[11px]">
          <span>+128</span>
          <span className="text-gray-600">−12</span>
          <span className="text-gray-600">· 3 files</span>
        </div>
        <ul className="divide-y divide-gray-300 rounded-lg border border-gray-300 text-xs">
          {['lint', 'typecheck', 'test', 'build'].map((c) => (
            <li key={c} className="flex items-center justify-between px-3 py-2">
              <span className="font-mono">{c}</span>
              <span className="inline-flex items-center gap-1 text-gray-600">
                <Check className="size-3.5 text-black" aria-hidden /> passed
              </span>
            </li>
          ))}
        </ul>
      </div>
    </Panel>
  );
}

function EvidenceView() {
  return (
    <Panel>
      <div className="flex items-center gap-2 border-b border-gray-300 px-4 py-3">
        <JiraIcon className="size-4" />
        <span className="text-xs font-semibold">dev evidence</span>
        <span className="ml-auto font-mono text-[10px] text-gray-600">PF-128</span>
      </div>
      <div className="space-y-3 p-4">
        <p className="text-xs leading-relaxed text-gray-600">
          Screenshots of <span className="font-mono text-black">/projects</span> from pull request
          #74. Signed in as the test user first.
        </p>
        <div className="overflow-hidden rounded-lg border border-gray-300">
          <div className="flex items-center gap-1 border-b border-gray-300 bg-[#fafafa] px-2 py-1.5">
            <span className="size-1.5 rounded-full bg-gray-300" />
            <span className="size-1.5 rounded-full bg-gray-300" />
            <span className="size-1.5 rounded-full bg-gray-300" />
            <span className="ml-2 h-2 w-24 rounded bg-white" />
          </div>
          <div className="flex">
            <div className="w-12 space-y-1.5 border-r border-gray-300 p-2">
              <span className="block h-1.5 rounded bg-gray-300" />
              <span className="block h-1.5 rounded bg-black" />
              <span className="block h-1.5 rounded bg-gray-100" />
            </div>
            <div className="flex flex-1 flex-col items-center justify-center gap-1.5 py-6">
              <span className="size-7 rounded-full bg-gray-100" />
              <span className="h-1.5 w-20 rounded bg-gray-300" />
              <span className="h-1 w-24 rounded bg-gray-100" />
              <span className="mt-1 h-3 w-16 rounded bg-black" />
            </div>
          </div>
        </div>
        <p className="font-mono text-[10px] text-gray-600">projects-1440.png · projects-390.png</p>
      </div>
    </Panel>
  );
}

function ReviewView() {
  return (
    <Panel>
      <div className="flex items-center gap-2 border-b border-gray-300 px-4 py-3">
        <CircleDot className="size-4" aria-hidden />
        <span className="font-mono text-xs">src/pages/projects.tsx</span>
      </div>
      <div className="space-y-3 p-4">
        <div className="flex gap-2">
          <Avatar label="AK" />
          <div className="rounded-lg border border-gray-300 px-3 py-2 text-xs leading-relaxed">
            <span className="font-semibold">Asha</span>
            <span className="text-gray-600"> · reviewer</span>
            <p className="mt-1">Can we reuse the shared EmptyState component here?</p>
          </div>
        </div>
        <div className="flex gap-2 pl-8">
          <Avatar label="N" dark />
          <div className="rounded-lg bg-[#fafafa] px-3 py-2 text-xs leading-relaxed">
            <span className="font-semibold">Nova</span>
            <p className="mt-1">
              Done in <span className="font-mono">3f2a1c9</span>: the page now uses EmptyState, and
              the checks pass again.
            </p>
          </div>
        </div>
      </div>
    </Panel>
  );
}
