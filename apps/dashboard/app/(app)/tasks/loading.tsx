import { Skeleton } from '@/components/ui/skeleton';

/** Loading state: the filters, the scorecard and the ticket list. */
export default function Loading() {
  return (
    <div aria-busy="true" aria-label="Loading tasks">
      <Skeleton className="h-8 w-32" />
      <Skeleton className="mt-2 h-4 w-96" />
      <Skeleton className="mt-8 h-6 w-80" />
      <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-24 w-full" />
        ))}
      </div>
      <Skeleton className="mt-6 h-64 w-full" />
    </div>
  );
}
