import type { Metadata } from 'next';
import Link from 'next/link';
import { cookies } from 'next/headers';
import { LegalPage, type LegalSection } from '@/components/legal/legal-page';
import { LEGAL } from '@/lib/legal';

export const metadata: Metadata = {
  title: 'Terms of Service',
  description: `The terms for using ${LEGAL.company} during the private beta.`,
};

const { company } = LEGAL;

const SECTIONS: LegalSection[] = [
  {
    id: 'service',
    title: 'The service',
    body: (
      <>
        <p>
          {company} lets your organization hire AI employees, such as AI frontend and backend
          engineers. They get their own accounts in tools you connect (for example Jira, Google
          Chat, Gmail, GitHub, Bitbucket and Figma), take on work your team gives them, and reply
          where they were asked. Code changes are delivered as pull requests in your repositories.
        </p>
        <p>
          The service is in <strong>private beta</strong>. Features change often, some may be
          removed, and it may be unavailable at times. We may end the beta or move it to paid plans;
          we will tell you at least 30 days before you have to pay for anything.
        </p>
      </>
    ),
  },
  {
    id: 'accounts',
    title: 'Accounts and access',
    body: (
      <>
        <p>
          Access is by invitation during the beta. You sign in with your Google work account. The
          person who creates an organization becomes its admin and agrees to these terms for that
          organization, and confirms they are allowed to.
        </p>
        <ul>
          <li>
            Keep your sign-in secure. You are responsible for what happens under your account.
          </li>
          <li>
            Admins decide who in the organization can use the service and what each AI employee can
            reach.
          </li>
          <li>You must be at least 18 and use the service for your work, not as a consumer.</li>
        </ul>
      </>
    ),
  },
  {
    id: 'your-content',
    title: 'Your content and connected tools',
    body: (
      <>
        <p>
          &ldquo;Your content&rdquo; is everything your organization or its tools give the service:
          messages, tickets, emails, documents, designs, code and the memory AI employees keep about
          your work. It stays yours.
        </p>
        <p>
          You give us permission to process your content only to run the service for you: to let AI
          employees read, reason about and act on it, to keep it so they remember, and to keep the
          service secure and working. We do not sell your content and do not use it to train AI
          models.
        </p>
        <p>
          When you connect a tool, you confirm you are allowed to give an AI employee that access
          and that doing so does not break that tool&apos;s terms or your obligations to others. You
          can disconnect a tool or remove an AI employee at any time.
        </p>
      </>
    ),
  },
  {
    id: 'ai-work',
    title: 'Work done by AI employees',
    body: (
      <>
        <p>
          AI employees act on their own, within the guardrails the service applies and the access
          you give them. Their output, including code, replies and ticket updates, can be wrong,
          incomplete or unsuitable, like any colleague&apos;s.
        </p>
        <ul>
          <li>
            Your organization decides what to merge, deploy, send or rely on. Your normal reviews,
            branch protection and checks still apply to their pull requests.
          </li>
          <li>Do not give AI employees access they should not have, such as production secrets.</li>
          <li>
            Output created for you belongs to you, as far as the law allows. Similar output may be
            produced for others.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: 'acceptable-use',
    title: 'Acceptable use',
    body: (
      <>
        <p>You must not use the service to:</p>
        <ul>
          <li>
            break the law or anyone&apos;s rights, including privacy and intellectual property;
          </li>
          <li>build malware, attack systems, or reach systems you are not allowed to reach;</li>
          <li>send spam or deceive people into believing an AI employee is a human;</li>
          <li>
            process special categories of personal data (such as health data) without a written
            agreement with us;
          </li>
          <li>get around limits, guardrails or security in the service, or copy or resell it;</li>
          <li>break the usage policies of the AI model providers we use.</li>
        </ul>
        <p>
          We may pause an organization&apos;s AI employees, or suspend access, to stop misuse or
          protect the service, and we will tell the admin why.
        </p>
      </>
    ),
  },
  {
    id: 'limits',
    title: 'Fees and usage limits',
    body: (
      <p>
        The beta is free. Each organization has a monthly allowance of AI model usage; when it is
        reached, AI employees stop taking on new work until the next month or until we raise it.
        Your connected tools (for example GitHub or Google Workspace) may charge you separately.
      </p>
    ),
  },
  {
    id: 'feedback',
    title: 'Feedback',
    body: (
      <p>
        If you send us ideas or feedback, we may use them to improve {company} without owing you
        anything for them.
      </p>
    ),
  },
  {
    id: 'confidentiality',
    title: 'Confidentiality and security',
    body: (
      <p>
        We treat your content as confidential and protect it with reasonable technical and
        organizational measures, described in the <Link href="/privacy">Privacy Policy</Link>.
        Tokens for connected tools are stored encrypted. Each piece of code work runs in its own
        isolated container that is removed afterwards.
      </p>
    ),
  },
  {
    id: 'ending',
    title: 'Ending use',
    body: (
      <>
        <p>
          You can stop using the service at any time and ask us to delete your organization&apos;s
          data by writing to <a href={`mailto:${LEGAL.privacyEmail}`}>{LEGAL.privacyEmail}</a>. We
          may end your access with 30 days&apos; notice, or at once for a serious breach of these
          terms.
        </p>
        <p>
          When access ends we delete your organization&apos;s data within 30 days, apart from
          encrypted backups, which expire within a further 30 days, and records the law makes us
          keep.
        </p>
      </>
    ),
  },
  {
    id: 'warranty',
    title: 'No warranty',
    body: (
      <p>
        Because this is a free beta, the service is provided &ldquo;as is&rdquo; and &ldquo;as
        available&rdquo;, without warranties of any kind, including that it will be uninterrupted,
        error-free or fit for a particular purpose, as far as the law allows.
      </p>
    ),
  },
  {
    id: 'liability',
    title: 'Limitation of liability',
    body: (
      <p>
        As far as the law allows, neither side is liable for indirect, incidental or consequential
        losses, or for lost profits, revenue or data, and {company}&apos;s total liability under
        these terms is limited to the greater of the amount you paid us in the 12 months before the
        claim and USD 100. Nothing here limits liability that cannot be limited by law.
      </p>
    ),
  },
  {
    id: 'changes',
    title: 'Changes to these terms',
    body: (
      <p>
        We may update these terms. For material changes we will tell admins by email or in the
        dashboard at least 14 days before they take effect. Using the service after that means you
        accept the new terms.
      </p>
    ),
  },
  {
    id: 'law',
    title: 'Governing law',
    body: (
      <p>
        These terms are governed by the laws of {LEGAL.governingLaw}, and disputes go to{' '}
        {LEGAL.courts}.
      </p>
    ),
  },
];

/** Terms of Service for the private beta. */
export default async function TermsPage() {
  const signedIn = (await cookies()).has('aiw_session');
  return (
    <LegalPage
      title="Terms of Service"
      signedIn={signedIn}
      other={{ href: '/privacy', label: 'Privacy Policy' }}
      intro={
        <p>
          These terms are an agreement between {company} and the organization that uses it
          (&ldquo;you&rdquo;). By joining the beta or using the service you agree to them. How we
          handle personal data is in our <Link href="/privacy">Privacy Policy</Link>.
        </p>
      }
      sections={SECTIONS}
    />
  );
}
