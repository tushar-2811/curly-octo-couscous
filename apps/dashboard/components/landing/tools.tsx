import { Cpu, GitPullRequest } from 'lucide-react';
import type { ComponentType } from 'react';
import {
  BitbucketIcon,
  FigmaIcon,
  GitHubIcon,
  GmailIcon,
  GoogleChatIcon,
  JiraIcon,
  WORKS_WITH,
} from './icons';
import { Reveal } from './reveal';

type Node = { title: string; sub: string; Icon: ComponentType<{ className?: string }> };

const ASKS: Node[] = [
  { title: 'Jira', sub: 'Tickets assigned or mentioned', Icon: JiraIcon },
  { title: 'Google Chat', sub: 'Direct messages and spaces', Icon: GoogleChatIcon },
  { title: 'Gmail', sub: 'Its own inbox and threads', Icon: GmailIcon },
];

const WORKS: Node[] = [
  { title: 'GitHub', sub: 'Branches and pull requests', Icon: GitHubIcon },
  { title: 'Bitbucket', sub: 'Branches and pull requests', Icon: BitbucketIcon },
  { title: 'Figma', sub: 'Reads the linked designs', Icon: FigmaIcon },
];

/** Left curves end at the core's left edge (x=60), right ones start at its right edge (x=200). */
const LEFT = [
  'M 0 34 C 32 34, 28 112, 60 112',
  'M 0 120 L 60 120',
  'M 0 206 C 32 206, 28 128, 60 128',
];
const RIGHT = [
  'M 200 112 C 232 112, 228 34, 260 34',
  'M 200 120 L 260 120',
  'M 200 128 C 232 128, 228 206, 260 206',
];

export function Tools() {
  return (
    <section
      id="tools"
      data-track-view="tools"
      className="scroll-mt-16 border-b border-gray-300 bg-[#fafafa] py-24"
    >
      <div className="mx-auto max-w-5xl px-4 sm:px-6">
        <Reveal className="mx-auto mb-14 max-w-2xl text-center">
          <span className="font-mono text-xs font-semibold tracking-widest text-gray-600 uppercase">
            No new tools
          </span>
          <h2 className="mt-3 text-3xl font-bold tracking-tight text-balance sm:text-4xl">
            Works in the tools your team already uses.
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-gray-600 sm:text-base">
            Your AI employees get their own accounts. Ask them in Jira, Google Chat or email. They
            reply where you asked and do the work in your repositories.
          </p>
        </Reveal>

        <Reveal delay={80}>
          <div className="mb-12 rounded-2xl border border-gray-300 bg-white p-6 sm:p-10">
            <div className="mb-3 hidden items-center md:grid md:grid-cols-[1fr_260px_1fr]">
              <div className="font-mono text-[11px] tracking-wider text-gray-600 uppercase">
                Where you ask
              </div>
              <div />
              <div className="font-mono text-[11px] tracking-wider text-gray-600 uppercase">
                Where it works
              </div>
            </div>

            <div className="flex flex-col items-center md:grid md:grid-cols-[1fr_260px_1fr]">
              <Column nodes={ASKS} port="right" heading="Where you ask" />

              <div className="relative flex w-full flex-col items-center justify-center py-4 md:h-[240px] md:w-[260px] md:py-0">
                <div className="h-5 w-px bg-gray-300 md:hidden" />
                <svg
                  className="pointer-events-none absolute inset-0 hidden size-full md:block"
                  viewBox="0 0 260 240"
                  fill="none"
                  aria-hidden
                >
                  {[...LEFT, ...RIGHT].map((d) => (
                    <path key={`base-${d}`} d={d} stroke="#E4E4E7" strokeWidth="1.5" />
                  ))}
                  {LEFT.map((d, i) => (
                    <path
                      key={`in-${d}`}
                      d={d}
                      stroke="#000000"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                      className={i % 2 ? 'animate-beam-late' : 'animate-beam'}
                    />
                  ))}
                  {RIGHT.map((d, i) => (
                    <path
                      key={`out-${d}`}
                      d={d}
                      stroke="#000000"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                      className={i % 2 ? 'animate-beam' : 'animate-beam-late'}
                    />
                  ))}
                </svg>

                <div className="relative z-10 w-[140px] rounded-xl border border-black bg-black px-3.5 py-3 text-white shadow-sm">
                  <div className="mb-1.5 flex items-center gap-2">
                    <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-white/10 bg-white/10">
                      <Cpu className="size-3.5" aria-hidden />
                    </span>
                    <span className="text-xs font-bold tracking-tight">Nova</span>
                  </div>
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="text-[10px] leading-tight text-white/60">
                      Understands, then acts
                    </span>
                    <span className="flex shrink-0 items-center gap-1" aria-hidden>
                      <span className="size-1 animate-pulse rounded-full bg-white" />
                      <span className="size-1 animate-pulse rounded-full bg-white/70 [animation-delay:200ms]" />
                      <span className="size-1 animate-pulse rounded-full bg-white/40 [animation-delay:400ms]" />
                    </span>
                  </div>
                </div>
                <div className="h-5 w-px bg-gray-300 md:hidden" />
              </div>

              <Column nodes={WORKS} port="left" heading="Where it works" badge />
            </div>
          </div>
        </Reveal>

        <div className="edge-fade overflow-hidden">
          <div className="animate-marquee gap-3">
            {[...WORKS_WITH, ...WORKS_WITH].map((item, i) => (
              <span
                key={`${item.name}-${i}`}
                aria-hidden={i >= WORKS_WITH.length}
                className="inline-flex shrink-0 items-center gap-2 rounded-full border border-gray-300 bg-white px-4 py-2 text-xs font-medium"
              >
                <item.Icon className="size-4 shrink-0" />
                {item.name}
              </span>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

function Column({
  nodes,
  port,
  heading,
  badge = false,
}: {
  nodes: Node[];
  port: 'left' | 'right';
  heading: string;
  badge?: boolean;
}) {
  return (
    <div className="w-full space-y-[18px]">
      <div className="text-center font-mono text-[11px] tracking-wider text-gray-600 uppercase md:hidden">
        {heading}
      </div>
      {nodes.map((node) => (
        <div
          key={node.title}
          className="group relative flex h-[68px] items-center gap-3.5 rounded-xl border border-gray-300 bg-white px-4 transition-all hover:-translate-y-0.5 hover:border-gray-600 hover:shadow-sm"
        >
          <span className="relative flex size-9 shrink-0 items-center justify-center rounded-lg border border-gray-300 bg-[#fafafa]">
            <node.Icon className="size-5" />
            {badge && node.title !== 'Figma' && (
              <span className="absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full border border-white bg-black">
                <GitPullRequest className="size-2.5 text-white" aria-hidden />
              </span>
            )}
          </span>
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold">{node.title}</span>
            <span className="block truncate text-xs text-gray-600">{node.sub}</span>
          </span>
          <span
            className={`absolute top-1/2 z-10 hidden size-[7px] -translate-y-1/2 rounded-full border-[1.5px] border-gray-600 bg-white md:block ${port === 'right' ? '-right-[4px]' : '-left-[4px]'}`}
            aria-hidden
          />
        </div>
      ))}
    </div>
  );
}
