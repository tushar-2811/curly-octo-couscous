import { AlertTriangle } from 'lucide-react';
import Link from 'next/link';
import type { Employee } from '@/lib/types';

/** Suspended because Google stopped accepting its account: only linking it again helps. */
export const needsRelink = (e: Employee) =>
  e.status === 'suspended' &&
  (e.suspension_reason === 'token_invalid' || e.suspension_reason === 'identity_revoked');

/**
 * Employees whose Google account stopped working, with where to fix it. Nothing when none.
 * Shown on the overview and the employees list, so an admin sees it without looking for it.
 */
export function AccountAlerts({ employees, isAdmin }: { employees: Employee[]; isAdmin: boolean }) {
  const stopped = employees.filter(needsRelink);
  if (stopped.length === 0) return null;
  return (
    <div role="alert" className="flex gap-3 rounded-md border border-red-600 bg-red-50 px-4 py-3">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-red-600" aria-hidden />
      <div className="text-sm">
        <p className="font-semibold text-red-600">
          {stopped.length === 1
            ? `${stopped[0]!.display_name} stopped working: its Google account needs linking again`
            : `${stopped.length} AI employees stopped working: their Google accounts need linking again`}
        </p>
        <p className="mt-0.5 text-gray-600">
          Google stopped accepting the account (its password changed, access was removed, or the
          account was suspended). Until it is linked again, messages are kept without a reply and no
          ticket work starts.{' '}
          {isAdmin
            ? 'Open the employee, disconnect the account, then link it again.'
            : 'Ask an admin to link it again.'}
        </p>
        <ul className="mt-1 flex flex-wrap gap-x-4">
          {stopped.map((e) => (
            <li key={e.id}>
              <Link href={`/employees/${e.id}`} className="font-medium underline">
                {e.display_name}
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
