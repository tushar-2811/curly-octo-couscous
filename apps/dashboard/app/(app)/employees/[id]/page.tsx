import { Bot } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { LoadError } from '@/components/load-error';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { apiFetch, getMe } from '@/lib/api';
import { ApiError } from '@/lib/api-error';
import { listPeople, listUnits } from '@/lib/structure';
import type { EmployeeDetail, TicketIntakeStatus, MemberRow, OrgUnit } from '@/lib/types';
import { formatDateTime } from '@/lib/utils';
import { EmployeeState } from '../employee-state';
import { GoogleAccount, type LinkResult } from './google-account';
import { Lifecycle } from './lifecycle';
import { Onboarding } from './onboarding';
import { Profile } from './profile';

export const metadata: Metadata = { title: 'AI employee' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function EmployeePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ link?: string; link_error?: string; request_id?: string }>;
}) {
  const { id } = await params;
  const query = await searchParams;
  // Set by the API's Google callback redirect.
  const linkResult: LinkResult | null =
    query.link === 'connected'
      ? { status: 'connected' }
      : query.link_error
        ? {
            status: 'error',
            code: query.link_error.slice(0, 40),
            ...(query.request_id ? { requestId: query.request_id.slice(0, 80) } : {}),
          }
        : null;
  if (!UUID.test(id)) notFound();
  const me = await getMe();
  const isAdmin = me.member?.role === 'admin';
  const canAudit = isAdmin || me.member?.role === 'security_admin';

  let detail: EmployeeDetail;
  let units: OrgUnit[] = [];
  let people: MemberRow[] = [];
  try {
    // Editing needs the unit and manager choices; only admins can edit.
    [detail, units, people] = await Promise.all([
      apiFetch<EmployeeDetail>(`/v1/employees/${id}`),
      isAdmin ? listUnits() : Promise.resolve([]),
      isAdmin ? listPeople({ status: 'active' }) : Promise.resolve([]),
    ]);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound();
    return (
      <>
        <BackLink />
        <LoadError error={err} what="this AI employee" />
      </>
    );
  }

  const {
    employee,
    template,
    onboarding,
    identities,
    google_configured,
    chat,
    gmail,
    ticket_intake,
  } = detail;
  const terminated = employee.status === 'terminated';

  return (
    <>
      <BackLink />
      <div className="mb-8">
        <div className="flex flex-wrap items-center gap-3">
          <Bot className="size-6" aria-hidden />
          <h1 className="text-2xl font-semibold tracking-tight">{employee.display_name}</h1>
          <EmployeeState state={employee.status} />
          {canAudit && (
            <nav className="ml-auto flex gap-4 text-sm" aria-label="Employee records">
              <Link
                href={`/employees/${employee.id}/inbox`}
                className="text-gray-600 underline underline-offset-4 hover:text-black"
              >
                Inbox
              </Link>
              <Link
                href={`/employees/${employee.id}/memory`}
                className="text-gray-600 underline underline-offset-4 hover:text-black"
              >
                Memory
              </Link>
              <Link
                href={`/audit?resource=${employee.id}`}
                className="text-gray-600 underline underline-offset-4 hover:text-black"
              >
                History
              </Link>
            </nav>
          )}
        </div>
        <p className="mt-1 text-sm text-gray-600">
          {employee.title}
          {template ? ` · ${template.name}` : ''}
        </p>
      </div>

      <div className="grid gap-6">
        {terminated && (
          <p className="rounded-md border border-gray-300 bg-gray-100 px-4 py-3 text-sm">
            This employee was terminated. Its profile and history are kept for your records and can
            no longer be changed.
          </p>
        )}
        {onboarding.onboarding && (
          <Onboarding
            employee={employee}
            onboarding={onboarding}
            isAdmin={isAdmin}
            domain={me.organization?.domain ?? ''}
          />
        )}
        <GoogleAccount
          employee={employee}
          identities={identities}
          googleConfigured={google_configured}
          chat={chat ?? null}
          gmail={gmail ?? null}
          isAdmin={isAdmin}
          result={linkResult}
        />
        {ticket_intake && <TicketIntake name={employee.display_name} status={ticket_intake} />}
        <Profile
          employee={employee}
          template={template}
          units={units}
          people={people}
          canEdit={isAdmin && !terminated}
        />
        {isAdmin && !terminated && <Lifecycle employee={employee} />}
      </div>
    </>
  );
}

function BackLink() {
  return (
    <Link href="/employees" className="mb-4 inline-block text-sm text-gray-600 hover:text-black">
      ← AI employees
    </Link>
  );
}

/** Whether ticket comments that address the employee are being read, and any error. */
function TicketIntake({ name, status }: { name: string; status: TicketIntakeStatus }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{status.tracker}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-1 text-sm">
        <p>
          Comments that mention {name} on tickets{status.site ? ` at ${status.site}` : ''} are
          answered with a {status.tracker} comment.
        </p>
        {status.last_error ? (
          <p role="alert" className="font-semibold text-red-600 [overflow-wrap:anywhere]">
            Error: reading {status.tracker} comments failed: {status.last_error}
          </p>
        ) : (
          <p className="text-gray-600">
            {status.last_polled_at
              ? `Last checked ${formatDateTime(status.last_polled_at)}`
              : 'Starting… The worker checks within a minute.'}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
