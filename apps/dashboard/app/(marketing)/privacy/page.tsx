import type { Metadata } from 'next';
import Link from 'next/link';
import { cookies } from 'next/headers';
import { LegalPage, type LegalSection } from '@/components/legal/legal-page';
import { LEGAL, SUBPROCESSORS } from '@/lib/legal';

export const metadata: Metadata = {
  title: 'Privacy Policy',
  description: `What personal data ${LEGAL.company} collects, why, and the choices you have.`,
};

const { company, privacyEmail } = LEGAL;

const SECTIONS: LegalSection[] = [
  {
    id: 'roles',
    title: 'Who is responsible',
    body: (
      <>
        <p>
          For the website, the waitlist and your {company} account, {company} decides how personal
          data is used (we are the &ldquo;controller&rdquo;).
        </p>
        <p>
          For the content your organization&apos;s AI employees work with (messages, tickets,
          emails, code and designs), your organization decides, and we process it on its behalf (we
          are a &ldquo;processor&rdquo;). Questions about that content are best sent to your
          organization first.
        </p>
      </>
    ),
  },
  {
    id: 'collect',
    title: 'What we collect',
    body: (
      <ul>
        <li>
          <strong>Waitlist requests:</strong> your work email, name, company, and optionally your
          role, team size, what you would like AI employees to do, and the link that brought you.
        </li>
        <li>
          <strong>Account data:</strong> from Google sign-in, your name, work email and a Google
          account id; then your organization, role and the people and teams admins add.
        </li>
        <li>
          <strong>Work content:</strong> what AI employees receive and produce in the tools you
          connect: messages, tickets and comments, emails, repository code, pull requests, designs,
          screenshots taken as evidence, and the facts they remember about your work.
        </li>
        <li>
          <strong>Connection details:</strong> access tokens and keys for connected tools, stored
          encrypted.
        </li>
        <li>
          <strong>Records of activity:</strong> an audit log of changes (who did what, when), usage
          of AI models, and product events such as &ldquo;AI employee hired&rdquo; or &ldquo;pull
          request opened&rdquo;. Product events carry internal ids and simple facts, never names,
          emails or work content.
        </li>
        <li>
          <strong>Technical data:</strong> IP address, browser and device type, pages visited and
          errors, in our server logs and, if you allow it, in Google Analytics.
        </li>
      </ul>
    ),
  },
  {
    id: 'use',
    title: 'How we use it',
    body: (
      <ul>
        <li>
          To run the service: sign you in, let AI employees do their work and remember it, and show
          you what they did.
        </li>
        <li>To keep it safe: detect misuse, enforce limits and investigate problems.</li>
        <li>
          To run the beta: review waitlist requests and email you about access and important
          changes.
        </li>
        <li>
          To improve it: understand which features are used and where people get stuck, mostly from
          product events and analytics.
        </li>
      </ul>
    ),
  },
  {
    id: 'ai',
    title: 'AI models and your content',
    body: (
      <>
        <p>
          AI employees send the content they need for a task to our AI model providers (see below).
          Under their API terms, those providers do not use it to train their models. We do not use
          your content to train models either.
        </p>
        <p>
          Code work runs in an isolated container per task, which is removed when the task ends.
        </p>
      </>
    ),
  },
  {
    id: 'cookies',
    title: 'Cookies and analytics',
    body: (
      <>
        <p>We use a small number of cookies and browser storage:</p>
        <ul>
          <li>
            <strong>Needed to work:</strong> <code>aiw_session</code> keeps you signed in;{' '}
            <code>aiw_sign_in</code> protects Google sign-in for 10 minutes; your cookie choice is
            remembered in your browser.
          </li>
          <li>
            <strong>Analytics, only if you allow it:</strong> Google Analytics sets <code>_ga</code>{' '}
            cookies to count visits and see how pages and features are used. Your IP address is not
            stored by Google Analytics. We send it internal ids, never your name or email.
          </li>
        </ul>
        <p>
          You can change your choice at any time with &ldquo;Cookie settings&rdquo; at the bottom of
          every page, or by clearing this site&apos;s data in your browser.
        </p>
      </>
    ),
  },
  {
    id: 'share',
    title: 'Who we share it with',
    body: (
      <>
        <p>
          We do not sell personal data. We share it only with the service providers below, to run
          {` ${company}`}; with others when the law requires it; or with a buyer if {company} is
          sold, under these same commitments.
        </p>
        <div className="overflow-x-auto rounded-xl border border-gray-300">
          <table className="w-full text-left text-sm">
            <thead className="bg-[#fafafa] text-xs text-gray-600 uppercase">
              <tr>
                <th className="px-4 py-2 font-semibold">Provider</th>
                <th className="px-4 py-2 font-semibold">Used for</th>
                <th className="px-4 py-2 font-semibold">When</th>
              </tr>
            </thead>
            <tbody>
              {SUBPROCESSORS.map((p) => (
                <tr key={p.name} className="border-t border-gray-300">
                  <td className="px-4 py-2 font-medium">{p.name}</td>
                  <td className="px-4 py-2">{p.purpose}</td>
                  <td className="px-4 py-2 text-gray-600">
                    {p.when === 'always' ? 'Always' : 'If you connect it'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          Some of these providers process data outside your country, including in the United States.
          Where the law requires it, we rely on their standard contractual safeguards.
        </p>
      </>
    ),
  },
  {
    id: 'retention',
    title: 'How long we keep it',
    body: (
      <ul>
        <li>
          Waitlist requests: until you are in the beta or ask us to delete them, and at most 12
          months.
        </li>
        <li>
          Account data and work content: while your organization uses {company}; deleted within 30
          days after it leaves or asks us to.
        </li>
        <li>Encrypted backups: up to 30 days.</li>
        <li>
          Server logs: a limited time for troubleshooting; they are rotated automatically. Audit
          logs: as long as the organization exists, so admins can see what happened.
        </li>
        <li>Google Analytics data: 14 months.</li>
      </ul>
    ),
  },
  {
    id: 'security',
    title: 'Security',
    body: (
      <p>
        Data is encrypted in transit. Tokens for connected tools are encrypted at rest. Each
        organization&apos;s data is kept apart by database row-level security, every change is
        recorded in an audit log, and AI employees only get the access their admin gives them. No
        system is perfectly secure; if a breach affects your data we will tell you without undue
        delay.
      </p>
    ),
  },
  {
    id: 'rights',
    title: 'Your choices and rights',
    body: (
      <>
        <p>
          Depending on where you live, you may have the right to access, correct, delete or get a
          copy of your personal data, to object to or restrict how we use it, and to withdraw
          consent (such as for analytics). Write to{' '}
          <a href={`mailto:${privacyEmail}`}>{privacyEmail}</a> and we will answer within 30 days.
          You can also complain to your local data protection authority.
        </p>
        <p>For work content, we will help your organization&apos;s admins answer such requests.</p>
      </>
    ),
  },
  {
    id: 'children',
    title: 'Children',
    body: <p>{company} is a business service and is not meant for anyone under 18.</p>,
  },
  {
    id: 'changes',
    title: 'Changes to this policy',
    body: (
      <p>
        We will post changes here and update the date at the top. For important changes we will also
        tell admins by email or in the dashboard. The <Link href="/terms">Terms of Service</Link>{' '}
        explain how changes to the terms work.
      </p>
    ),
  },
];

/** Privacy Policy for the website, the waitlist and the product. */
export default async function PrivacyPage() {
  const signedIn = (await cookies()).has('aiw_session');
  return (
    <LegalPage
      title="Privacy Policy"
      signedIn={signedIn}
      other={{ href: '/terms', label: 'Terms of Service' }}
      intro={
        <p>
          This policy explains what personal data {company} collects when you visit our website,
          join the waitlist or use the service, why, and the choices you have. Contact us at{' '}
          <a href={`mailto:${privacyEmail}`} className="underline underline-offset-2">
            {privacyEmail}
          </a>
          .
        </p>
      }
      sections={SECTIONS}
    />
  );
}
