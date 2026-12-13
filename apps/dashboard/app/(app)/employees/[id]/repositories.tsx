'use client';

import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Info,
  KeyRound,
  Loader2,
  RotateCw,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { FormAlert } from '@/components/form-alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { SelectField } from '@/components/ui/select-field';
import { Skeleton } from '@/components/ui/skeleton';
import { TextareaField } from '@/components/ui/textarea-field';
import { clientFetch, ClientApiError } from '@/lib/client-api';
import type { AvailableRepos, RepoSetup, ServiceKind } from '@/lib/types';
import { useFormErrors } from '@/lib/use-form-errors';
import { formatDateTime } from '@/lib/utils';

const SERVICE_OPTIONS: { kind: ServiceKind; label: string }[] = [
  { kind: 'postgres', label: 'Postgres' },
  { kind: 'mysql', label: 'MySQL' },
  { kind: 'redis', label: 'Redis' },
  { kind: 'mongo', label: 'MongoDB' },
];

const STATUS: Record<
  RepoSetup['status'],
  { label: string; variant: 'outline' | 'solid' | 'muted' | 'danger' }
> = {
  queued: { label: 'Waiting to check', variant: 'muted' },
  checking: { label: 'Checking', variant: 'outline' },
  ready: { label: 'Ready for ticket work', variant: 'solid' },
  needs_setup: { label: 'Needs setup', variant: 'danger' },
  unsupported: { label: 'Outside its specialty', variant: 'danger' },
  failed: { label: 'Check failed', variant: 'danger' },
};

const seconds = (ms: number | null) =>
  ms === null ? '' : ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)} min`;

/**
 * The repositories the employee works in: picked from the ones its code host account can
 * open, each with a setup check (kind of project, install and checks in a container) and the
 * keys it asks for. Shown once its code host account is connected.
 */
export function Repositories({
  employeeId,
  name,
  canEdit,
  screenshots,
}: {
  employeeId: string;
  name: string;
  canEdit: boolean;
  /** Its dev evidence is screenshots: show the preview and test user settings. */
  screenshots: boolean;
}) {
  const [setups, setSetups] = useState<RepoSetup[] | null>(null);
  const [checksConfigured, setChecksConfigured] = useState(true);
  const [loadError, setLoadError] = useState<ClientApiError | null>(null);
  const [picking, setPicking] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await clientFetch<{ setups: RepoSetup[]; checks_configured: boolean }>(
        `/v1/repo-setups?employee_id=${employeeId}`,
      );
      // Right after its account is connected: show what it can open.
      setSetups((before) => {
        if (before === null && r.setups.length === 0 && canEdit) setPicking(true);
        return r.setups;
      });
      setChecksConfigured(r.checks_configured);
      setLoadError(null);
    } catch (err) {
      if (!(err instanceof ClientApiError)) throw err;
      setLoadError(err);
    }
  }, [canEdit]);

  useEffect(() => {
    void load();
  }, [load]);

  // While a check runs, look again every few seconds.
  const running = setups?.some((s) => s.status === 'queued' || s.status === 'checking');
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [running, load]);

  const replace = (s: RepoSetup) =>
    setSetups((all) => (all ?? []).map((x) => (x.id === s.id ? s : x)));

  return (
    <div className="space-y-3 border-t border-gray-300 pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-medium">Repositories</p>
        {canEdit && setups && !picking && (
          <Button
            size="sm"
            variant="secondary"
            className="ml-auto"
            onClick={() => setPicking(true)}
          >
            {setups.length === 0 ? 'Choose repositories' : 'Change repositories'}
          </Button>
        )}
      </div>
      {loadError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-red-600">
          <AlertTriangle className="size-4" aria-hidden />
          <span className="font-semibold">Error: couldn’t load the repositories.</span>
          <span className="text-gray-600">{loadError.detail ?? loadError.title}</span>
          <Button size="sm" variant="ghost" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      ) : setups === null ? (
        <div className="space-y-2" aria-busy="true" aria-label="Loading repositories">
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : (
        <>
          {!checksConfigured && (
            <p role="alert" className="font-semibold text-red-600">
              Error: repository checks can’t start (the worker connection is not configured).
            </p>
          )}
          {picking && (
            <Picker
              employeeId={employeeId}
              name={name}
              onDone={(next) => {
                if (next) setSetups(next);
                setPicking(false);
              }}
            />
          )}
          {setups.length === 0 && !picking && (
            <p className="text-gray-600">
              {canEdit
                ? `Choose the repositories ${name} may work in. Each one is checked first: the kind of project, how it installs and checks, and the keys it still needs.`
                : 'No repositories chosen yet. An admin chooses them.'}
            </p>
          )}
          <ul className="space-y-3">
            {setups.map((s) => (
              <SetupCard
                key={s.id}
                setup={s}
                canEdit={canEdit}
                screenshots={screenshots}
                onChange={replace}
              />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** Choose repositories from the ones the employee's account can open. */
function Picker({
  employeeId,
  name,
  onDone,
}: {
  employeeId: string;
  name: string;
  onDone: (setups: RepoSetup[] | null) => void;
}) {
  const [data, setData] = useState<AvailableRepos | null>(null);
  const [error, setError] = useState<ClientApiError | null>(null);
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState('');
  const [showAll, setShowAll] = useState(false);
  const form = useFormErrors();
  const [pending, setPending] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    setData(null);
    try {
      const r = await clientFetch<AvailableRepos>(`/v1/employees/${employeeId}/repos/available`);
      setData(r);
      setChosen(
        Object.fromEntries(r.repos.filter((x) => x.selected).map((x) => [x.name, x.branch ?? ''])),
      );
    } catch (err) {
      if (!(err instanceof ClientApiError)) throw err;
      setError(err);
    }
  }, [employeeId]);
  useEffect(() => {
    void load();
  }, [load]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    form.clear();
    try {
      const r = await clientFetch<{ setups: RepoSetup[] }>(`/v1/employees/${employeeId}/repos`, {
        method: 'PUT',
        body: {
          repos: Object.entries(chosen).map(([repo, branch]) => ({
            name: repo,
            branch: branch.trim() || null,
          })),
        },
      });
      onDone(r.setups);
    } catch (err) {
      form.fail(err);
    } finally {
      setPending(false);
    }
  }

  if (error) {
    return (
      <div className="space-y-2 rounded-md border border-gray-300 p-4">
        <FormAlert title={error.title} detail={error.detail} requestId={error.requestId} />
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" onClick={() => void load()}>
            <RotateCw className="size-4" aria-hidden /> Try again
          </Button>
          <Button size="sm" variant="ghost" onClick={() => onDone(null)}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }
  if (!data) {
    return (
      <div
        className="flex items-center gap-2 rounded-md border border-gray-300 p-4 text-gray-600"
        aria-busy="true"
      >
        <Loader2 className="size-4 animate-spin" aria-hidden />
        Listing the repositories {name}’s account can open, and working out what each one is…
      </div>
    );
  }
  const needle = filter.trim().toLowerCase();
  const fits = (r: AvailableRepos['repos'][number]) => !r.outside_specialty;
  const visible = data.repos
    .filter((r) => !needle || r.name.toLowerCase().includes(needle))
    .filter((r) => showAll || fits(r) || r.name in chosen);
  const hidden = data.repos.filter((r) => !fits(r)).length;
  return (
    <form
      onSubmit={onSubmit}
      noValidate
      className="space-y-3 rounded-md border border-gray-300 p-4"
      aria-label="Choose repositories"
    >
      {form.alert && (
        <FormAlert
          title={form.alert.title}
          detail={form.alert.detail}
          requestId={form.alert.requestId}
        />
      )}
      {form.fieldErrors.repos && (
        <p role="alert" className="font-semibold text-red-600">
          Error: {form.fieldErrors.repos}
        </p>
      )}
      <p className="text-gray-600">
        Repositories in {data.owner} that {name}’s account can open.
        {data.specialty && ` ${name} works on ${data.specialty.label}; other kinds are hidden.`}
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <Field
          id="repo-filter"
          label="Find a repository"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="web"
          autoComplete="off"
          className="min-w-48 flex-1"
        />
        {hidden > 0 && (
          <label className="flex h-9 items-center gap-2">
            <input
              type="checkbox"
              checked={showAll}
              onChange={(e) => setShowAll(e.target.checked)}
            />
            Show the {hidden} other repositories
          </label>
        )}
      </div>
      {visible.length === 0 ? (
        <p className="text-gray-600">
          {data.repos.length === 0
            ? 'Its account cannot open any repository in this workspace. Give it access in the code host, then try again.'
            : 'No repository matches.'}
        </p>
      ) : (
        <ul className="max-h-96 divide-y divide-gray-300 overflow-y-auto rounded-md border border-gray-300">
          {visible.map((r) => {
            const on = r.name in chosen;
            const outside = Boolean(r.outside_specialty);
            return (
              <li key={r.name} className="space-y-2 px-3 py-2">
                <label className="flex items-start gap-3">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={on}
                    disabled={pending || (outside && !on)}
                    onChange={(e) =>
                      setChosen((c) => {
                        const next = { ...c };
                        if (e.target.checked) next[r.name] = '';
                        else delete next[r.name];
                        return next;
                      })
                    }
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-medium [overflow-wrap:anywhere]">{r.name}</span>
                      {r.stack ? (
                        <Badge variant={outside ? 'danger' : 'outline'}>{r.stack.label}</Badge>
                      ) : (
                        <Badge variant="muted">Not looked at yet</Badge>
                      )}
                      {r.updated_at && (
                        <span className="text-xs text-gray-600">
                          changed {formatDateTime(r.updated_at)}
                        </span>
                      )}
                    </span>
                    {outside && <span className="block text-red-600">{r.outside_specialty}.</span>}
                    {r.description && (
                      <span className="block text-gray-600 [overflow-wrap:anywhere]">
                        {r.description}
                      </span>
                    )}
                  </span>
                </label>
                {on && (
                  <Field
                    id={`repo-branch-${r.name}`}
                    label="Branch to work from"
                    value={chosen[r.name] ?? ''}
                    onChange={(e) => {
                      const v = e.target.value;
                      setChosen((c) => ({ ...c, [r.name]: v }));
                    }}
                    placeholder={r.main_branch ?? 'main'}
                    hint={`Leave empty for ${r.main_branch ?? 'its main branch'}. Pull requests go back into this branch.`}
                    disabled={pending}
                    autoComplete="off"
                    className="ml-7"
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {data.truncated && (
        <p className="text-gray-600">Only the 200 most recently changed repositories are listed.</p>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" loading={pending}>
          {pending
            ? 'Saving'
            : `Save ${Object.keys(chosen).length} repositor${Object.keys(chosen).length === 1 ? 'y' : 'ies'}`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() => onDone(null)}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

function SetupCard({
  setup,
  canEdit,
  screenshots,
  onChange,
}: {
  setup: RepoSetup;
  canEdit: boolean;
  screenshots: boolean;
  onChange: (s: RepoSetup) => void;
}) {
  const s = STATUS[setup.status];
  const [open, setOpen] = useState(setup.status !== 'ready');
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<ClientApiError | null>(null);
  const [pending, setPending] = useState(false);
  const running = setup.status === 'queued' || setup.status === 'checking';
  const suggested = setup.findings.flatMap((f) => f.keys ?? []);

  async function recheck() {
    setPending(true);
    setError(null);
    try {
      const r = await clientFetch<{ setup: RepoSetup }>(`/v1/repo-setups/${setup.id}/check`, {
        method: 'POST',
      });
      onChange(r.setup);
    } catch (err) {
      if (!(err instanceof ClientApiError)) throw err;
      setError(err);
    } finally {
      setPending(false);
    }
  }

  return (
    <li className="rounded-md border border-gray-300">
      <button
        type="button"
        className="flex w-full flex-wrap items-center gap-2 px-4 py-3 text-left"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? (
          <ChevronDown className="size-4" aria-hidden />
        ) : (
          <ChevronRight className="size-4" aria-hidden />
        )}
        <span className="font-medium">{setup.repo}</span>
        <span className="text-gray-600">
          {setup.branch ? `from ${setup.branch}` : 'main branch'}
        </span>
        {setup.stack && <Badge variant="outline">{setup.stack.label}</Badge>}
        <Badge variant={s.variant}>
          {running && <Loader2 className="mr-1 size-3 animate-spin" aria-hidden />}
          {s.label}
        </Badge>
        {setup.checked_at && !running && (
          <span className="ml-auto text-xs text-gray-600">
            checked {formatDateTime(setup.checked_at)}
            {setup.duration_ms !== null && ` in ${seconds(setup.duration_ms)}`}
          </span>
        )}
      </button>
      {open && (
        <div className="space-y-4 border-t border-gray-300 px-4 py-3">
          {error && (
            <FormAlert title={error.title} detail={error.detail} requestId={error.requestId} />
          )}
          {running && (
            <p className="flex items-center gap-2 text-gray-600">
              <Loader2 className="size-4 animate-spin" aria-hidden />
              {setup.status === 'queued'
                ? 'Waiting for the worker to start the check…'
                : 'Cloning, installing the dependencies and running the checks in a container. This can take several minutes.'}
            </p>
          )}
          {setup.error && (
            <p role="alert" className="font-semibold text-red-600">
              Error: {setup.error}
            </p>
          )}
          {setup.findings.length > 0 && (
            <ul className="space-y-2">
              {setup.findings.map((f, i) => (
                <li key={`${f.code}-${i}`} className="flex gap-2">
                  {f.level === 'error' ? (
                    <AlertTriangle className="mt-0.5 size-4 shrink-0 text-red-600" aria-hidden />
                  ) : f.level === 'warning' ? (
                    <AlertTriangle className="mt-0.5 size-4 shrink-0 text-red-600" aria-hidden />
                  ) : (
                    <Info className="mt-0.5 size-4 shrink-0 text-gray-600" aria-hidden />
                  )}
                  <div className={f.level === 'info' ? 'text-gray-600' : 'text-red-600'}>
                    <p>
                      {f.level === 'error' ? 'Error: ' : f.level === 'warning' ? 'Warning: ' : ''}
                      {f.message}
                    </p>
                    {f.keys && f.keys.length > 0 && (
                      <p className="mt-1 font-mono text-xs text-gray-600 [overflow-wrap:anywhere]">
                        {f.keys.join(', ')}
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {setup.results.length > 0 && (
            <div className="space-y-1">
              <p className="font-medium">Last check</p>
              <ul className="space-y-1">
                {setup.results.map((r) => (
                  <li key={r.name}>
                    <p className="flex flex-wrap items-center gap-2">
                      {r.ok ? (
                        <Check className="size-4" aria-hidden />
                      ) : (
                        <AlertTriangle className="size-4 text-red-600" aria-hidden />
                      )}
                      <code className="font-mono text-xs">{r.command}</code>
                      <span className={r.ok ? 'text-gray-600' : 'text-red-600'}>
                        {r.ok ? 'passed' : 'failed'} · {seconds(r.duration_ms)}
                      </span>
                    </p>
                    {r.output && (
                      <details className="ml-6">
                        <summary className="cursor-pointer text-gray-600">Output</summary>
                        <pre className="mt-1 max-h-64 overflow-auto rounded bg-gray-100 p-2 font-mono text-xs whitespace-pre-wrap">
                          {r.output}
                        </pre>
                      </details>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {setup.status !== 'unsupported' && (
            <>
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <p className="font-medium">Commands</p>
                  {canEdit && !editing && (
                    <button
                      type="button"
                      className="text-gray-600 underline underline-offset-2 hover:text-black"
                      onClick={() => setEditing(true)}
                    >
                      Change
                    </button>
                  )}
                </div>
                {editing ? (
                  <CommandsForm
                    setup={setup}
                    screenshots={screenshots}
                    onDone={(next) => {
                      if (next) onChange(next);
                      setEditing(false);
                    }}
                  />
                ) : setup.build ? (
                  <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                    <dt className="text-gray-600">Image</dt>
                    <dd className="font-mono text-xs">{setup.build.image}</dd>
                    <dt className="text-gray-600">Install</dt>
                    <dd className="font-mono text-xs">{setup.build.install ?? 'none'}</dd>
                    <dt className="text-gray-600">Checks</dt>
                    <dd className="font-mono text-xs">
                      {setup.build.checks.map((c) => c.command).join(' · ') || 'none'}
                    </dd>
                    <dt className="text-gray-600">Test services</dt>
                    <dd className="text-xs">
                      {setup.build.services && setup.build.services.length > 0
                        ? setup.build.services.map((x) => x.label).join(', ')
                        : 'none'}
                      <span className="text-gray-600">
                        {setup.overrides.services ? ' (chosen)' : ' (worked out)'}
                      </span>
                    </dd>
                    {screenshots && (
                      <>
                        <dt className="text-gray-600">Preview</dt>
                        <dd className="font-mono text-xs">
                          {setup.overrides.preview ?? 'the dev script, else the start script'}
                        </dd>
                        <dt className="text-gray-600">Sign-in</dt>
                        <dd className="font-mono text-xs">
                          {setup.overrides.previewLogin
                            ? `${setup.overrides.previewLogin}, ${
                                setup.keys.some((k) => k.use === 'preview')
                                  ? 'with the test user'
                                  : 'no test user yet'
                              }`
                            : 'none'}
                        </dd>
                      </>
                    )}
                  </dl>
                ) : (
                  <p className="text-gray-600">Worked out by the first check.</p>
                )}
              </div>
              <Keys
                setup={setup}
                canEdit={canEdit}
                screenshots={screenshots}
                suggested={suggested}
                onChange={onChange}
              />
            </>
          )}
          {canEdit && !running && (
            <Button size="sm" variant="secondary" loading={pending} onClick={() => void recheck()}>
              <RotateCw className="size-4" aria-hidden /> {pending ? 'Starting' : 'Check again'}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

function CommandsForm({
  setup,
  screenshots,
  onDone,
}: {
  setup: RepoSetup;
  screenshots: boolean;
  onDone: (s: RepoSetup | null) => void;
}) {
  const form = useFormErrors();
  const [branch, setBranch] = useState(setup.branch ?? '');
  const [image, setImage] = useState(setup.overrides.image ?? '');
  const [install, setInstall] = useState(setup.overrides.install ?? '');
  const [checks, setChecks] = useState((setup.overrides.checks ?? []).join('\n'));
  const [preview, setPreview] = useState(setup.overrides.preview ?? '');
  const [previewLogin, setPreviewLogin] = useState(setup.overrides.previewLogin ?? '');
  const [chooseServices, setChooseServices] = useState(Boolean(setup.overrides.services));
  const [services, setServices] = useState<ServiceKind[]>(
    setup.overrides.services ?? setup.build?.services?.map((x) => x.kind) ?? [],
  );
  const [pending, setPending] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    form.clear();
    try {
      const r = await clientFetch<{ setup: RepoSetup }>(`/v1/repo-setups/${setup.id}`, {
        method: 'PATCH',
        body: {
          branch: branch.trim() || null,
          image,
          install,
          checks: checks
            .split('\n')
            .map((c) => c.trim())
            .filter(Boolean),
          preview,
          previewLogin,
          services: chooseServices ? services : null,
        },
      });
      onDone(r.setup);
    } catch (err) {
      form.fail(err);
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-3" aria-label="Commands">
      {form.alert && (
        <FormAlert
          title={form.alert.title}
          detail={form.alert.detail}
          requestId={form.alert.requestId}
        />
      )}
      <p className="text-gray-600">Leave a field empty to use what the check works out.</p>
      <Field
        id={`setup-branch-${setup.id}`}
        label="Branch to work from"
        value={branch}
        onChange={(e) => {
          setBranch(e.target.value);
          form.touch('branch');
        }}
        error={form.fieldErrors.branch}
        placeholder="main branch"
        disabled={pending}
        autoComplete="off"
      />
      <Field
        id={`setup-image-${setup.id}`}
        label="Container image"
        value={image}
        onChange={(e) => {
          setImage(e.target.value);
          form.touch('image');
        }}
        error={form.fieldErrors.image}
        placeholder={setup.build?.image ?? 'node:20-bookworm-slim'}
        disabled={pending}
        autoComplete="off"
      />
      <Field
        id={`setup-install-${setup.id}`}
        label="Install command"
        value={install}
        onChange={(e) => {
          setInstall(e.target.value);
          form.touch('install');
        }}
        error={form.fieldErrors.install}
        placeholder={setup.build?.install ?? 'npm ci'}
        disabled={pending}
        autoComplete="off"
      />
      <TextareaField
        id={`setup-checks-${setup.id}`}
        label="Checks, one per line"
        value={checks}
        onChange={(e) => {
          setChecks(e.target.value);
          form.touch('checks');
        }}
        error={form.fieldErrors.checks}
        placeholder={setup.build?.checks.map((c) => c.command).join('\n') || 'npm run lint'}
        rows={3}
        disabled={pending}
      />
      {screenshots && (
        <>
          <Field
            id={`setup-preview-${setup.id}`}
            label="Preview command (serves the app for screenshots)"
            value={preview}
            onChange={(e) => {
              setPreview(e.target.value);
              form.touch('preview');
            }}
            error={form.fieldErrors.preview}
            placeholder="the dev script, else the start script"
            disabled={pending}
            autoComplete="off"
          />
          <Field
            id={`setup-preview-login-${setup.id}`}
            label="Sign-in page for screenshots (with a test user under Keys)"
            value={previewLogin}
            onChange={(e) => {
              setPreviewLogin(e.target.value);
              form.touch('previewLogin');
            }}
            error={form.fieldErrors.previewLogin}
            placeholder="/login"
            disabled={pending}
            autoComplete="off"
          />
        </>
      )}
      <fieldset className="space-y-2" disabled={pending}>
        <legend className="mb-1 text-sm font-medium">
          Test services (throwaway databases next to the checks)
        </legend>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name={`setup-services-${setup.id}`}
            className="accent-black"
            checked={!chooseServices}
            onChange={() => {
              setChooseServices(false);
              form.touch('services');
            }}
          />
          Work them out from the repository
          {setup.build?.services && setup.build.services.length > 0 && (
            <span className="text-gray-600">
              (now: {setup.build.services.map((x) => x.label).join(', ')})
            </span>
          )}
        </label>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name={`setup-services-${setup.id}`}
            className="accent-black"
            checked={chooseServices}
            onChange={() => {
              setChooseServices(true);
              form.touch('services');
            }}
          />
          Choose them
        </label>
        {chooseServices && (
          <div className="flex flex-wrap gap-x-4 gap-y-2 pl-6">
            {SERVICE_OPTIONS.map((o) => (
              <label key={o.kind} className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  className="accent-black"
                  checked={services.includes(o.kind)}
                  onChange={(e) => {
                    setServices((now) =>
                      e.target.checked ? [...now, o.kind] : now.filter((k) => k !== o.kind),
                    );
                    form.touch('services');
                  }}
                />
                {o.label}
              </label>
            ))}
            {services.length === 0 && (
              <span className="text-gray-600">None: tests get no database.</span>
            )}
          </div>
        )}
        {form.fieldErrors.services && (
          <p className="text-sm text-red-600">{form.fieldErrors.services}</p>
        )}
      </fieldset>
      <div className="flex gap-2">
        <Button type="submit" size="sm" loading={pending}>
          {pending ? 'Saving' : 'Save and check again'}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() => onDone(null)}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** The keys the project needs: names only; values are write-only. */
function Keys({
  setup,
  canEdit,
  screenshots,
  suggested,
  onChange,
}: {
  setup: RepoSetup;
  canEdit: boolean;
  screenshots: boolean;
  suggested: string[];
  onChange: (s: RepoSetup) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [testUser, setTestUser] = useState(false);
  const [error, setError] = useState<ClientApiError | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [pasted, setPasted] = useState<PasteResult | null>(null);

  async function remove(name: string) {
    setRemoving(name);
    setError(null);
    try {
      const r = await clientFetch<{ setup: RepoSetup }>(
        `/v1/repo-setups/${setup.id}/keys/${encodeURIComponent(name)}`,
        { method: 'DELETE' },
      );
      onChange(r.setup);
    } catch (err) {
      if (!(err instanceof ClientApiError)) throw err;
      setError(err);
    } finally {
      setRemoving(null);
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <p className="font-medium">Keys</p>
        {canEdit && !adding && (
          <button
            type="button"
            className="text-gray-600 underline underline-offset-2 hover:text-black"
            onClick={() => {
              setPasted(null);
              setAdding(true);
            }}
          >
            Add keys
          </button>
        )}
        {canEdit && screenshots && !testUser && (
          <button
            type="button"
            className="text-gray-600 underline underline-offset-2 hover:text-black"
            onClick={() => setTestUser(true)}
          >
            {setup.keys.some((k) => k.use === 'preview')
              ? 'Change the test user'
              : 'Set a test user for screenshots'}
          </button>
        )}
      </div>
      {testUser && (
        <TestUserForm
          setup={setup}
          onDone={(next) => {
            if (next) onChange(next);
            setTestUser(false);
          }}
        />
      )}
      <p className="text-gray-600">
        Settings and files the project needs to install or check (a registry token, an .env file).
        Stored encrypted and never shown again; never given to the coding agent or committed. Use
        test or read-only values only.
      </p>
      {error && <FormAlert title={error.title} detail={error.detail} requestId={error.requestId} />}
      {setup.keys.length === 0 ? (
        <p className="text-gray-600">No keys.</p>
      ) : (
        <ul className="divide-y divide-gray-300 rounded-md border border-gray-300">
          {setup.keys.map((k) => (
            <li key={k.name} className="flex flex-wrap items-center gap-2 px-3 py-2">
              <KeyRound className="size-4 text-gray-600" aria-hidden />
              <code className="font-mono text-xs [overflow-wrap:anywhere]">{k.name}</code>
              <Badge variant="muted">{k.kind === 'env' ? 'setting' : 'file'}</Badge>
              <span className="text-gray-600">
                {k.use === 'install'
                  ? 'install only'
                  : k.use === 'preview'
                    ? 'screenshot sign-in only'
                    : 'install and checks'}{' '}
                · saved {formatDateTime(k.updated_at)}
              </span>
              {canEdit && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="ml-auto"
                  loading={removing === k.name}
                  disabled={removing !== null}
                  onClick={() => void remove(k.name)}
                  aria-label={`Remove ${k.name}`}
                >
                  <Trash2 className="size-4" aria-hidden />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {adding && (
        <KeyForm
          setup={setup}
          suggested={suggested.filter((n) => !setup.keys.some((k) => k.name === n))}
          onDone={(next, result) => {
            if (next) onChange(next);
            setPasted(result ?? null);
            setAdding(false);
          }}
        />
      )}
      {pasted && (
        <div className="space-y-1" role="status">
          <p>
            Saved {pasted.saved.length} setting{pasted.saved.length === 1 ? '' : 's'}
            {pasted.replaced.length > 0 && ` (${pasted.replaced.length} replaced)`}.
          </p>
          {pasted.skipped.length > 0 && (
            <div role="alert" className="text-red-600">
              <p className="font-semibold">
                Warning: {pasted.skipped.length} line
                {pasted.skipped.length === 1 ? ' was' : 's were'} not saved:
              </p>
              <ul className="list-disc pl-5">
                {pasted.skipped.slice(0, 20).map((k) => (
                  <li key={k.line}>
                    line {k.line}
                    {k.name ? ` (${k.name})` : ''}: {k.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** What a paste saved, shown after the form closes. Names only, never values. */
interface PasteResult {
  saved: string[];
  replaced: string[];
  skipped: { line: number; name: string | null; reason: string }[];
}

/** Lines that look like NAME=value, for a count while typing (the server parses for real). */
const countSettings = (text: string) =>
  text.split(/\r?\n/).filter((l) => /^\s*(export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/.test(l)).length;

function KeyForm({
  setup,
  suggested,
  onDone,
}: {
  setup: RepoSetup;
  suggested: string[];
  onDone: (s: RepoSetup | null, pasted?: PasteResult) => void;
}) {
  const form = useFormErrors();
  const first = suggested[0] ?? '';
  // Several settings asked for: pasting them all is the quickest.
  const [kind, setKind] = useState<'paste' | 'env' | 'file'>(
    first.includes('.') ? 'file' : suggested.length === 1 ? 'env' : 'paste',
  );
  const [name, setName] = useState(first.includes('.') || suggested.length === 1 ? first : '');
  const [value, setValue] = useState('');
  const [use, setUse] = useState<'install' | 'all'>(first === '.npmrc' ? 'install' : 'all');
  const [pending, setPending] = useState(false);
  const found = kind === 'paste' ? countSettings(value) : 0;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    form.clear();
    try {
      if (kind === 'paste') {
        const r = await clientFetch<{ setup: RepoSetup } & PasteResult>(
          `/v1/repo-setups/${setup.id}/keys/env`,
          { method: 'PUT', body: { text: value, use } },
        );
        setValue('');
        onDone(r.setup, { saved: r.saved, replaced: r.replaced, skipped: r.skipped });
        return;
      }
      const r = await clientFetch<{ setup: RepoSetup }>(`/v1/repo-setups/${setup.id}/keys`, {
        method: 'PUT',
        body: { kind, name, value, use },
      });
      setValue('');
      onDone(r.setup);
    } catch (err) {
      form.fail(err);
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      className="space-y-3 rounded-md border border-gray-300 p-3"
      aria-label="Add keys"
    >
      {form.alert && (
        <FormAlert
          title={form.alert.title}
          detail={form.alert.detail}
          requestId={form.alert.requestId}
        />
      )}
      {suggested.length > 0 && (
        <p className="text-gray-600">
          Asked for by the check:{' '}
          {suggested.slice(0, 12).map((n, i) => (
            <span key={n}>
              {i > 0 && ', '}
              <button
                type="button"
                className="font-mono text-xs underline underline-offset-2 hover:text-black"
                onClick={() => {
                  setName(n);
                  setKind(n.includes('.') ? 'file' : 'env');
                  if (n === '.npmrc') setUse('install');
                }}
              >
                {n}
              </button>
            </span>
          ))}
          {suggested.length > 12 && ` and ${suggested.length - 12} more`}
        </p>
      )}
      <SelectField
        id={`key-kind-${setup.id}`}
        label="What to add"
        value={kind}
        onChange={(e) => {
          setKind(e.target.value as 'paste' | 'env' | 'file');
          setValue('');
        }}
        options={[
          { value: 'paste', label: 'Several settings: paste a .env file' },
          { value: 'env', label: 'One setting (environment variable)' },
          { value: 'file', label: 'A file in the repository (.npmrc, google-services.json…)' },
        ]}
        disabled={pending}
      />
      {kind !== 'paste' && (
        <Field
          id={`key-name-${setup.id}`}
          label={kind === 'env' ? 'Name' : 'File path'}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            form.touch('name');
          }}
          error={form.fieldErrors.name}
          placeholder={kind === 'env' ? 'NEXT_PUBLIC_API_URL' : '.npmrc'}
          disabled={pending}
          autoComplete="off"
          spellCheck={false}
        />
      )}
      {kind === 'env' ? (
        <Field
          id={`key-value-${setup.id}`}
          label="Value"
          type="password"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            form.touch('value');
          }}
          error={form.fieldErrors.value}
          disabled={pending}
          autoComplete="off"
        />
      ) : (
        <TextareaField
          id={`key-value-${setup.id}`}
          label={kind === 'paste' ? 'Settings, one NAME=value per line' : 'Contents'}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            form.touch('value');
          }}
          error={form.fieldErrors.value}
          rows={kind === 'paste' ? 10 : 4}
          placeholder={
            kind === 'paste'
              ? 'NEXT_PUBLIC_API_URL=https://api.staging.example.com\nNEXT_PUBLIC_SITE_ID=42\n# comments and blank lines are fine'
              : undefined
          }
          hint={
            kind === 'paste'
              ? `${found > 0 ? `${found} setting${found === 1 ? '' : 's'} found. ` : ''}Each one is stored encrypted as its own key; a name that is already saved is replaced. Quotes, "export" and comments are understood.`
              : undefined
          }
          disabled={pending}
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
        />
      )}
      <SelectField
        id={`key-use-${setup.id}`}
        label="Used for"
        value={use}
        onChange={(e) => setUse(e.target.value as 'install' | 'all')}
        options={[
          { value: 'install', label: 'Installing dependencies only' },
          { value: 'all', label: 'Installing and the checks' },
        ]}
        disabled={pending}
      />
      <div className="flex gap-2">
        <Button type="submit" size="sm" loading={pending}>
          {pending
            ? 'Saving'
            : kind === 'paste' && found > 0
              ? `Save ${found} setting${found === 1 ? '' : 's'} and check again`
              : 'Save and check again'}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() => onDone(null)}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

/**
 * The test user screenshots sign in as: stored as PREVIEW_USERNAME and PREVIEW_PASSWORD, used
 * only by the screenshot browser (never by the app, the checks or the coding agent).
 */
function TestUserForm({
  setup,
  onDone,
}: {
  setup: RepoSetup;
  onDone: (s: RepoSetup | null) => void;
}) {
  const form = useFormErrors();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!username.trim() || !password) return;
    setPending(true);
    form.clear();
    try {
      await clientFetch<{ setup: RepoSetup }>(`/v1/repo-setups/${setup.id}/keys`, {
        method: 'PUT',
        body: { kind: 'env', name: 'PREVIEW_USERNAME', value: username.trim(), use: 'preview' },
      });
      const r = await clientFetch<{ setup: RepoSetup }>(`/v1/repo-setups/${setup.id}/keys`, {
        method: 'PUT',
        body: { kind: 'env', name: 'PREVIEW_PASSWORD', value: password, use: 'preview' },
      });
      setPassword('');
      onDone(r.setup);
    } catch (err) {
      form.fail(err);
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      className="space-y-3 rounded-md border border-gray-300 p-3"
      aria-label="Test user for screenshots"
    >
      {form.alert && (
        <FormAlert
          title={form.alert.title}
          detail={form.alert.detail}
          requestId={form.alert.requestId}
        />
      )}
      <p className="text-gray-600">
        Screenshots sign in as this user at the sign-in page set under Commands. Use a test account
        with test data only: it is stored encrypted, given only to the screenshot browser, and never
        shown again.
      </p>
      <Field
        id={`test-user-${setup.id}`}
        label="User name or email"
        value={username}
        onChange={(e) => {
          setUsername(e.target.value);
          form.touch('value');
        }}
        disabled={pending}
        autoComplete="off"
      />
      <Field
        id={`test-password-${setup.id}`}
        label="Password"
        type="password"
        value={password}
        onChange={(e) => {
          setPassword(e.target.value);
          form.touch('value');
        }}
        error={form.fieldErrors.value}
        disabled={pending}
        autoComplete="new-password"
      />
      <div className="flex gap-2">
        <Button type="submit" size="sm" loading={pending} disabled={!username.trim() || !password}>
          {pending ? 'Saving' : 'Save and check again'}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() => onDone(null)}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
