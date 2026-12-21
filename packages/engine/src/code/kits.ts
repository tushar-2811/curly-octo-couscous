/**
 * Role kits: what differs between engineering roles in ticket work. The ticket flow, the
 * sandbox, the checks and the guardrails are shared; a kit adds the role's own prompt rules
 * and says what its dev evidence on the ticket is: screenshots for a frontend, a report of
 * checks, tests, migrations and API changes for a backend.
 */
import { findRoleTemplate } from '@aiw/workforce';
import { FIGMA_TOOL } from '../design/mcp-server';

export type EvidenceKind = 'screenshots' | 'report' | 'e2e';

export interface RoleKit {
  /** The dev evidence it posts on the ticket. */
  evidence: EvidenceKind;
  /**
   * What ticket work means for the role: 'change' writes the code and opens a pull request;
   * 'qa' tests the ticket's pull request end to end and posts a QA report (code/qa.ts).
   */
  work: 'change' | 'qa';
  /** Its own rules in the coding agent's prompt. */
  rules(input: { figma: boolean }): string[];
}

/**
 * Designs: with Figma it reads them itself, deciding whether the work needs one; without a
 * design it can use (or a wrong one) it asks, and the question reaches the people who asked.
 */
function designRules(figma: boolean): string[] {
  return [
    figma
      ? `- Designs: you can read Figma with the ${FIGMA_TOOL} tool (give it a Figma link from the ticket or the request). Decide yourself whether this work needs a design. If it does, read it and build the UI to match it (layout, spacing, colors, typography and text), using the project's existing components, styles and design tokens where they match; do not copy absolute positions or pixel sizes where the project uses flexible layout.`
      : '- Designs: you have no Figma access. If a Figma link is given and you need it, set done to false and ask for Figma to be connected for you, or for the design in another form.',
    '- If the work needs a design and none is given, or the design does not match what the ticket asks, or you cannot open it: change nothing, set done to false and ask for it (a link to the frame) or about the difference; the product manager will answer. A small change (a label, a color the ticket names, a fix to existing behaviour) needs no design.',
  ];
}

const PAGES_RULE =
  '- In pages, name up to 4 paths of the running app where a reviewer can see your change (with any query that shows it), or [] when no screen changes: they get screenshots for the ticket.';

const NO_PAGES_RULE = '- Leave pages as []: this work has no screens to show.';

const API_RULE =
  '- In api, list each HTTP endpoint or GraphQL operation your change adds or changes ("POST /orders", "query orders"), what changed in a few plain words, and an example request and response copied from a test that shows one (trimmed, no secrets). Never make up an example: leave both empty when no test shows one. [] when no endpoint changes.';

const TESTS_RULE =
  "- Tests are the proof for a backend change: add or update tests that show each new or changed behaviour working, in the project's existing test setup. The tests can use the databases in DATABASE_URL, REDIS_URL and the like when the project has them; they are throwaway. If the project has no tests yet, write them with Node's built-in runner (node:test and node:assert, files named *.test.js) and set the test script to `node --test`: no new packages.";

const NO_API_RULE = '- Leave api as []: this work does not report API changes.';

const FRONTEND_RULES: RoleKit['rules'] = ({ figma }) => [
  ...designRules(figma),
  PAGES_RULE,
  NO_API_RULE,
];
const BACKEND_RULES: RoleKit['rules'] = () => [TESTS_RULE, API_RULE, NO_PAGES_RULE];

const RULES: Record<string, RoleKit['rules']> = {
  frontend_engineer: FRONTEND_RULES,
  backend_engineer: BACKEND_RULES,
  fullstack_engineer: ({ figma }) => [...designRules(figma), PAGES_RULE, TESTS_RULE, API_RULE],
  // QA writes no app code: its own prompt is in code/qa.ts.
  qa_engineer: () => [NO_API_RULE, NO_PAGES_RULE],
};

/** The kit for a role; an unknown role works like a frontend engineer, as before kits. */
export function roleKit(roleKey: string | null | undefined): RoleKit {
  const template = roleKey ? findRoleTemplate(roleKey) : undefined;
  const rules = (roleKey && RULES[roleKey]) || FRONTEND_RULES;
  // The role template says what its dev evidence is (the dashboard reads the same).
  const evidence = template?.evidence ?? 'screenshots';
  return { evidence, work: evidence === 'e2e' ? 'qa' : 'change', rules };
}
