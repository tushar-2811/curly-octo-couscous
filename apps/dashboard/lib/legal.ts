/**
 * The facts the Terms of Service and Privacy Policy depend on, in one place. Change them
 * here (and the "last updated" date) when the company details or the service change.
 */
export const LEGAL = {
  /** The company that provides the service. */
  company: 'Ontenure',
  /** Where people write about these terms, their data or a deletion request. */
  contactEmail: 'legal@ontenure.tech',
  privacyEmail: 'privacy@ontenure.tech',
  /** The date both documents last changed, shown at the top of each. */
  lastUpdated: '21 December 2026',
  /** Whose laws govern the terms, and whose courts hear disputes. */
  governingLaw: 'India',
  courts: 'the courts of New Delhi, India',
} as const;

/**
 * The services we send data to, so the Privacy Policy and the actual setup stay in step.
 * "Connected" services only receive data when a customer connects them to an AI employee.
 */
export const SUBPROCESSORS: { name: string; purpose: string; when: 'always' | 'connected' }[] = [
  { name: 'OpenAI', purpose: 'Language models and the coding agent', when: 'always' },
  { name: 'Voyage AI', purpose: 'Text embeddings for AI employee memory', when: 'always' },
  {
    name: 'Hostinger',
    purpose: 'Servers that run the service and store its database',
    when: 'always',
  },
  { name: 'Cloudflare', purpose: 'Network, TLS and encrypted database backups', when: 'always' },
  { name: 'Google', purpose: 'Sign-in, and Google Analytics if you allow it', when: 'always' },
  {
    name: 'Google Workspace',
    purpose: 'Google Chat and Gmail for AI employees',
    when: 'connected',
  },
  { name: 'Atlassian', purpose: 'Jira tickets and comments', when: 'connected' },
  {
    name: 'GitHub or Bitbucket',
    purpose: 'Repositories, branches and pull requests',
    when: 'connected',
  },
  { name: 'Figma', purpose: 'Reading the designs linked from tickets', when: 'connected' },
];
