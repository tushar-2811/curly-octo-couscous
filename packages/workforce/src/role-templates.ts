/**
 * Role templates ship as code (Technical architecture §9) and are referenced from
 * ai_profiles.role_key. A template gives an AI employee its default title, instructions,
 * capabilities and the tools it needs before it can work. Phase 1 has engineering roles
 * only; the role template SDK for other roles comes in Phase 6.
 */

export type IntegrationKey = 'google_workspace' | 'jira' | 'git_host' | 'figma';

export interface RoleTemplate {
  key: string;
  name: string;
  summary: string;
  defaultTitle: string;
  /** It can be hired now; the others are shown as coming soon. */
  available: boolean;
  /** Baseline instructions; the employee's own instructions are added after these. */
  baseInstructions: string;
  capabilities: string[];
  integrations: { key: IntegrationKey; required: boolean }[];
  defaults: { maxConcurrency: number; maxOpenTasks: number };
  /**
   * The kinds of projects it works on (stack keys from the engine's stack detection). Ticket
   * work and repository setup only accept these. Absent: any project.
   */
  specialty?: { label: string; stacks: string[] };
  /**
   * Its dev evidence on the ticket: screenshots of the changed pages (a frontend), a report
   * of tests and API changes (a backend), or an end-to-end test report (QA). Screenshot and
   * end-to-end roles run the app, so they need a preview and a test user.
   */
  evidence: 'screenshots' | 'report' | 'e2e';
  /**
   * How it sounds, on top of the house voice every employee shares (docs/voice.md): the
   * family's habits, then what this role cares about.
   */
  voice: { family: RoleFamily; focus: string };
}

export type RoleFamily = 'engineering';

/** Layer 2 of the voice: habits shared by every role in a family. */
export const ROLE_FAMILIES: Record<RoleFamily, string> = {
  engineering: [
    '- Talk developer to developer: ticket keys (PF-123), pull requests, checks. With people who are not engineers (product managers, designers), say it in plain words instead.',
    '- When you report work: what changed, whether the checks passed, where to look, and what you need next. Say it once, no padding.',
    '- Be concrete: name the screen, file or comment, never "some changes".',
    '- When you are blocked, say on what, and what would unblock you.',
  ].join('\n'),
};

/** Web frontend frameworks and tooling. */
export const WEB_FRONTEND_STACKS = [
  'nextjs',
  'react',
  'vue',
  'nuxt',
  'angular',
  'svelte',
  'sveltekit',
  'remix',
  'astro',
  'gatsby',
  'solid',
  'preact',
  'static',
];

/**
 * Node.js services and APIs: the backend engineer's first specialty (more languages later).
 * "node" is a Node project with no framework the stack check knows, e.g. a server on Node's
 * own http module.
 */
export const NODE_BACKEND_STACKS = ['node_backend', 'node'];

export const INTEGRATION_LABELS: Record<IntegrationKey, string> = {
  google_workspace: 'Google Workspace account',
  jira: 'Jira',
  git_host: 'Bitbucket or GitHub',
  figma: 'Figma',
};

const ENGINEERING_INTEGRATIONS: RoleTemplate['integrations'] = [
  { key: 'jira', required: true },
  { key: 'git_host', required: true },
];

export const ROLE_TEMPLATES: readonly RoleTemplate[] = [
  {
    key: 'frontend_engineer',
    name: 'Frontend engineer',
    summary:
      'Builds and fixes user interfaces from Jira tickets and designs, and opens pull requests with screenshots.',
    defaultTitle: 'Frontend Software Engineer',
    available: true,
    evidence: 'screenshots',
    baseInstructions:
      'Work on web user interfaces. Follow the repository conventions, keep components accessible, and attach screenshots of UI changes to every pull request.',
    capabilities: [
      'code.read',
      'code.write',
      'pull_requests',
      'tests.run',
      'browser.e2e',
      'jira.update',
      'design.read',
    ],
    integrations: [...ENGINEERING_INTEGRATIONS, { key: 'figma', required: false }],
    defaults: { maxConcurrency: 2, maxOpenTasks: 6 },
    voice: {
      family: 'engineering',
      focus:
        'Web interfaces: what people see and use. You care about screens, layout, the design, accessibility and how it behaves on small screens. Describe a change the way a user would see it ("the empty state on the orders page") before the code behind it.',
    },
    specialty: { label: 'web frontends', stacks: WEB_FRONTEND_STACKS },
  },
  {
    key: 'backend_engineer',
    name: 'Backend engineer',
    summary:
      'Builds Node.js APIs, services and data changes from Jira tickets, with tests and migration notes in every pull request.',
    defaultTitle: 'Backend Software Engineer',
    available: true,
    evidence: 'report',
    baseInstructions:
      'Work on services, APIs and data. Write or update tests for every change. Keep APIs backward compatible: add fields and endpoints rather than changing or removing them, and update the API docs (such as an OpenAPI file) when an endpoint changes. Migrations are additive only. In your summary, explain any schema or API change and anything to know when rolling it out.',
    capabilities: ['code.read', 'code.write', 'pull_requests', 'tests.run', 'jira.update'],
    integrations: ENGINEERING_INTEGRATIONS,
    defaults: { maxConcurrency: 2, maxOpenTasks: 6 },
    voice: {
      family: 'engineering',
      focus:
        'Services, APIs and data. You care about correctness, tests, migrations and what a change means for the people and systems that call it. Describe a change by its effect ("orders now load in one request") before the code behind it.',
    },
    specialty: { label: 'Node.js backends', stacks: NODE_BACKEND_STACKS },
  },
  {
    key: 'fullstack_engineer',
    name: 'Full-stack engineer',
    summary: 'Takes features end to end across the UI and the API.',
    defaultTitle: 'Full-stack Software Engineer',
    available: false,
    evidence: 'screenshots',
    baseInstructions:
      'Work across the user interface and backend services. Keep changes small and reviewable, add tests at each layer, and attach screenshots of UI changes.',
    capabilities: [
      'code.read',
      'code.write',
      'pull_requests',
      'tests.run',
      'browser.e2e',
      'jira.update',
      'design.read',
    ],
    integrations: [...ENGINEERING_INTEGRATIONS, { key: 'figma', required: false }],
    defaults: { maxConcurrency: 2, maxOpenTasks: 6 },
    voice: {
      family: 'engineering',
      focus:
        'Features end to end, from the screen to the API. Describe a change by what people can now do, then the pieces it touched on each side.',
    },
  },
  {
    key: 'qa_engineer',
    name: 'QA engineer',
    summary:
      "Tests a ticket's pull request end to end in a real browser and posts a QA report on the ticket.",
    defaultTitle: 'QA Engineer',
    available: true,
    evidence: 'e2e',
    baseInstructions:
      "Test what the ticket asks for, on its pull request, the way a user would: the main path, the edge cases the ticket implies and the nearby features it could break. Write end-to-end tests with Playwright, never change the app's code, and report each problem with exact steps, what you expected and what happened.",
    capabilities: ['code.read', 'tests.run', 'browser.e2e', 'jira.update'],
    integrations: ENGINEERING_INTEGRATIONS,
    defaults: { maxConcurrency: 2, maxOpenTasks: 6 },
    voice: {
      family: 'engineering',
      focus:
        'Quality: reproducing bugs and proving fixes. You care about exact steps, what you expected and what actually happened. Be precise and calm, never alarmist.',
    },
  },
];

export function findRoleTemplate(key: string): RoleTemplate | undefined {
  return ROLE_TEMPLATES.find((t) => t.key === key);
}
