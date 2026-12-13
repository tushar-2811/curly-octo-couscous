'use client';

import { AlertTriangle, Check, Circle, ExternalLink, RotateCw, Unlink } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { FormAlert } from '@/components/form-alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Field } from '@/components/ui/field';
import { SelectField } from '@/components/ui/select-field';
import { clientFetch, ClientApiError } from '@/lib/client-api';
import type {
  Employee,
  EmployeeDetail,
  EmployeeTool,
  Integration,
  RoleTemplate,
  TicketIntakeStatus,
} from '@/lib/types';
import { useFormErrors } from '@/lib/use-form-errors';
import { formatDateTime } from '@/lib/utils';
import { Repositories } from './repositories';

const LABELS: Record<string, string> = {
  jira: 'Jira',
  git_host: 'Bitbucket or GitHub',
  figma: 'Figma',
};

/**
 * The employee's tools (onboarding step 3). The organization sets a tool up once (where it
 * is, which projects may be used); each AI employee then connects its own account on it,
 * which is checked before it is saved. Tools that cannot be connected yet say so.
 */
export function Tools({
  employee,
  template,
  tools,
  intake,
  isAdmin,
}: {
  employee: Employee;
  template: RoleTemplate | null;
  tools: NonNullable<EmployeeDetail['tools']>;
  intake: TicketIntakeStatus | null;
  isAdmin: boolean;
}) {
  const wanted = template?.integrations ?? [{ key: 'jira', required: true }];
  const terminated = employee.status === 'terminated';
  return (
    <Card>
      <CardHeader>
        <CardTitle>Tools</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p className="text-gray-600">
          Like a new hire, {employee.display_name} uses its own account on each tool. Changes it
          makes show under that account.
        </p>
        {!tools.configured && (
          <p role="alert" className="font-semibold text-red-600">
            Error: tools can’t be connected until TOKEN_ENCRYPTION_KEY is set on the server.
          </p>
        )}
        <ul className="divide-y divide-gray-300 rounded-md border border-gray-300">
          {wanted.map((w) => (
            <li key={w.key} className="px-4 py-3">
              {w.key === 'git_host' ? (
                <GitTool
                  employee={employee}
                  atlassianEmail={
                    tools.connected.find((t) => t.kind === 'jira')?.account_email ?? null
                  }
                  integration={tools.integrations.find((i) => i.kind === 'git_host') ?? null}
                  tool={tools.connected.find((t) => t.kind === 'git_host') ?? null}
                  required={w.required}
                  canEdit={isAdmin && tools.configured && !terminated}
                  screenshots={template?.evidence !== 'report'}
                />
              ) : w.key === 'figma' ? (
                <FigmaTool
                  employee={employee}
                  integration={tools.integrations.find((i) => i.kind === 'figma') ?? null}
                  tool={tools.connected.find((t) => t.kind === 'figma') ?? null}
                  required={w.required}
                  canEdit={isAdmin && tools.configured && !terminated}
                />
              ) : w.key === 'jira' ? (
                <JiraTool
                  employee={employee}
                  integration={tools.integrations.find((i) => i.kind === 'jira') ?? null}
                  tool={tools.connected.find((t) => t.kind === 'jira') ?? null}
                  intake={intake}
                  required={w.required}
                  canEdit={isAdmin && tools.configured && !terminated}
                />
              ) : (
                <div className="flex items-start gap-3">
                  <Circle className="mt-0.5 size-4 shrink-0 text-gray-600" aria-hidden />
                  <div>
                    <p className="font-medium">{LABELS[w.key] ?? w.key}</p>
                    <p className="text-gray-600">Can be connected in a later update.</p>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

function JiraTool({
  employee,
  integration,
  tool,
  intake,
  required,
  canEdit,
}: {
  employee: Employee;
  integration: Integration | null;
  tool: EmployeeTool | null;
  intake: TicketIntakeStatus | null;
  required: boolean;
  canEdit: boolean;
}) {
  const [editingSite, setEditingSite] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const status = tool?.status ?? 'missing';

  return (
    <div className="space-y-3">
      <div className="flex items-start gap-3">
        {status === 'connected' ? (
          <Check className="mt-0.5 size-4 shrink-0" aria-hidden />
        ) : status === 'failed' ? (
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-red-600" aria-hidden />
        ) : (
          <Circle className="mt-0.5 size-4 shrink-0 text-gray-600" aria-hidden />
        )}
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            Jira{!required && <span className="font-normal text-gray-600"> · optional</span>}
          </p>
          {integration ? (
            <p className="text-gray-600">
              {integration.site} ·{' '}
              {integration.projects.length > 0
                ? `projects ${integration.projects.join(', ')}`
                : 'every project its account can see'}
              {canEdit && !editingSite && (
                <>
                  {' · '}
                  <button
                    type="button"
                    className="underline underline-offset-2 hover:text-black"
                    onClick={() => setEditingSite(true)}
                  >
                    Change for the organization
                  </button>
                </>
              )}
            </p>
          ) : (
            <p className="text-gray-600">
              {canEdit
                ? 'First, tell us where your company’s Jira is. This is set once for the organization.'
                : 'An admin needs to set up Jira for the organization first.'}
            </p>
          )}
        </div>
      </div>

      {canEdit && (!integration || editingSite) && (
        <SiteForm integration={integration} onDone={() => setEditingSite(false)} />
      )}

      {integration && !editingSite && (
        <>
          {tool && !replacing ? (
            <Connected
              employee={employee}
              tool={tool}
              intake={intake}
              canEdit={canEdit}
              onReplace={() => setReplacing(true)}
            />
          ) : canEdit ? (
            <ConnectForm
              employee={employee}
              integration={integration}
              replacing={Boolean(tool)}
              onDone={() => setReplacing(false)}
            />
          ) : (
            <p className="text-gray-600">Not connected yet. An admin connects it.</p>
          )}
        </>
      )}
    </div>
  );
}

/** Where the organization's Jira is, and which projects AI employees may use. */
function SiteForm({
  integration,
  onDone,
}: {
  integration: Integration | null;
  onDone: () => void;
}) {
  const router = useRouter();
  const form = useFormErrors();
  const [site, setSite] = useState(integration?.site ?? '');
  const [projects, setProjects] = useState(integration?.projects.join(', ') ?? '');
  const [pending, setPending] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    form.clear();
    try {
      await clientFetch('/v1/integrations/jira', {
        method: 'PUT',
        body: {
          base_url: site,
          projects: projects
            .split(/[,\s]+/)
            .map((p) => p.trim())
            .filter(Boolean),
        },
      });
      onDone();
      router.refresh();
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
      className="space-y-3 rounded-md border border-gray-300 p-4"
      aria-label="Jira for the organization"
    >
      {form.alert && (
        <FormAlert
          title={form.alert.title}
          detail={form.alert.detail}
          requestId={form.alert.requestId}
        />
      )}
      <Field
        id="jira-site"
        label="Jira site"
        value={site}
        onChange={(e) => {
          setSite(e.target.value);
          form.touch('base_url');
        }}
        error={form.fieldErrors.base_url}
        placeholder="yourcompany.atlassian.net"
        hint="The address you open Jira at."
        disabled={pending}
        autoComplete="off"
      />
      <Field
        id="jira-projects"
        label="Projects AI employees may use"
        value={projects}
        onChange={(e) => {
          setProjects(e.target.value);
          form.touch('projects');
        }}
        error={form.fieldErrors.projects}
        placeholder="PF, WEB"
        hint="Project keys, separated by commas. Leave empty to allow every project their accounts can see."
        disabled={pending}
        autoComplete="off"
      />
      <div className="flex gap-2">
        <Button type="submit" size="sm" loading={pending}>
          {pending ? 'Saving' : 'Save'}
        </Button>
        {integration && (
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onDone}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

/** Connect the employee's own Atlassian account: checked against Jira before it is saved. */
function ConnectForm({
  employee,
  integration,
  replacing,
  onDone,
}: {
  employee: Employee;
  integration: Integration;
  replacing: boolean;
  onDone: () => void;
}) {
  const router = useRouter();
  const form = useFormErrors();
  const [email, setEmail] = useState(employee.email ?? '');
  const [token, setToken] = useState('');
  const [canAct, setCanAct] = useState(true);
  const [answer, setAnswer] = useState(true);
  const [pending, setPending] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    form.clear();
    try {
      await clientFetch(`/v1/employees/${employee.id}/tools/jira`, {
        method: 'POST',
        body: {
          account_email: email.trim(),
          api_token: token,
          can_act: canAct,
          answer_comments: answer,
        },
      });
      setToken('');
      onDone();
      router.refresh();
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
      className="space-y-3 rounded-md border border-gray-300 p-4"
      aria-label={`${employee.display_name}'s Jira account`}
    >
      <p className="text-gray-600">
        Sign in to {integration.site} as {employee.display_name}’s own Atlassian account, create an
        API token, and paste it here. It is checked with Jira, then stored encrypted.{' '}
        <a
          href="https://id.atlassian.com/manage-profile/security/api-tokens"
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-gray-600"
        >
          Create an API token
          <ExternalLink className="size-3" aria-hidden />
          <span className="sr-only">(opens Atlassian)</span>
        </a>
      </p>
      {form.alert && (
        <FormAlert
          title={form.alert.title}
          detail={form.alert.detail}
          requestId={form.alert.requestId}
        />
      )}
      <Field
        id="jira-email"
        type="email"
        label="Its Atlassian account email"
        value={email}
        onChange={(e) => {
          setEmail(e.target.value);
          form.touch('account_email');
        }}
        error={form.fieldErrors.account_email}
        disabled={pending}
        autoComplete="off"
      />
      <Field
        id="jira-token"
        type="password"
        label="API token"
        value={token}
        onChange={(e) => {
          setToken(e.target.value);
          form.touch('api_token');
        }}
        error={form.fieldErrors.api_token}
        disabled={pending}
        autoComplete="new-password"
      />
      <fieldset className="space-y-2">
        <legend className="sr-only">What it may do</legend>
        <Toggle
          id="jira-can-act"
          checked={canAct}
          onChange={setCanAct}
          disabled={pending}
          label="Comment on, move and take tickets when someone asks"
        />
        <Toggle
          id="jira-answer"
          checked={answer}
          onChange={setAnswer}
          disabled={pending}
          label={`Read and answer ticket comments that mention ${employee.display_name}`}
        />
      </fieldset>
      <div className="flex gap-2">
        <Button type="submit" size="sm" loading={pending}>
          {pending ? 'Checking with Jira' : replacing ? 'Replace account' : 'Connect'}
        </Button>
        {replacing && (
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onDone}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

const HOSTS = {
  bitbucket: {
    name: 'Bitbucket',
    site: 'bitbucket.org',
    owner: 'Bitbucket workspace',
    ownerHint: 'As in bitbucket.org/yourcompany.',
  },
  github: {
    name: 'GitHub',
    site: 'github.com',
    owner: 'GitHub organization or user',
    ownerHint: 'Who owns the repositories, as in github.com/yourcompany.',
  },
} as const;
type Host = keyof typeof HOSTS;
const hostOf = (i: Integration | null): Host => (i?.host === 'github' ? 'github' : 'bitbucket');

/** The organization's code host (Bitbucket or GitHub), and the employee's own account on it. */
function GitTool({
  employee,
  atlassianEmail,
  integration,
  tool,
  required,
  canEdit,
  screenshots,
}: {
  employee: Employee;
  /** Its dev evidence is screenshots: repositories show the preview and test user settings. */
  screenshots: boolean;
  /** The email of its Atlassian account, from its Jira connection: Bitbucket uses the same. */
  atlassianEmail: string | null;
  integration: Integration | null;
  tool: EmployeeTool | null;
  required: boolean;
  canEdit: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const status = tool?.status ?? 'missing';
  const host = HOSTS[hostOf(integration)];
  return (
    <div className="space-y-3">
      <div className="flex items-start gap-3">
        {status === 'connected' ? (
          <Check className="mt-0.5 size-4 shrink-0" aria-hidden />
        ) : status === 'failed' ? (
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-red-600" aria-hidden />
        ) : (
          <Circle className="mt-0.5 size-4 shrink-0 text-gray-600" aria-hidden />
        )}
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            {integration ? host.name : 'Bitbucket or GitHub'}
            {!required && <span className="font-normal text-gray-600"> · optional</span>}
          </p>
          {integration ? (
            <p className="text-gray-600 [overflow-wrap:anywhere]">
              {host.site}/{integration.owner}
              {canEdit && !editing && (
                <>
                  {' · '}
                  <button
                    type="button"
                    className="underline underline-offset-2 hover:text-black"
                    onClick={() => setEditing(true)}
                  >
                    Change for the organization
                  </button>
                </>
              )}
            </p>
          ) : (
            <p className="text-gray-600">
              {canEdit
                ? 'First, choose where your code is and which repositories AI employees may use. This is set once for the organization.'
                : 'An admin needs to set up the code host for the organization first.'}
            </p>
          )}
        </div>
      </div>

      {canEdit && (!integration || editing) && (
        <ReposForm integration={integration} onDone={() => setEditing(false)} />
      )}

      {integration && !editing && (
        <>
          {tool && !replacing ? (
            <>
              <Connected
                employee={employee}
                tool={tool}
                intake={null}
                canEdit={canEdit}
                hostName={host.name}
                onReplace={() => setReplacing(true)}
              />
              {tool.status === 'connected' && (
                <Repositories
                  employeeId={employee.id}
                  name={employee.display_name}
                  canEdit={canEdit}
                  screenshots={screenshots}
                />
              )}
            </>
          ) : canEdit ? (
            <GitConnectForm
              employee={employee}
              atlassianEmail={atlassianEmail}
              integration={integration}
              replacing={Boolean(tool)}
              onDone={() => setReplacing(false)}
            />
          ) : (
            <p className="text-gray-600">Not connected yet. An admin connects it.</p>
          )}
        </>
      )}
    </div>
  );
}

/** Where the organization's code is: the host and the workspace or organization. */
function ReposForm({
  integration,
  onDone,
}: {
  integration: Integration | null;
  onDone: () => void;
}) {
  const router = useRouter();
  const form = useFormErrors();
  const [host, setHost] = useState<Host>(hostOf(integration));
  const [owner, setOwner] = useState(integration?.owner ?? '');
  const [pending, setPending] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    form.clear();
    try {
      await clientFetch('/v1/integrations/git_host', {
        method: 'PUT',
        body: { host, owner },
      });
      onDone();
      router.refresh();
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
      className="space-y-3 rounded-md border border-gray-300 p-4"
      aria-label="Code host for the organization"
    >
      {form.alert && (
        <FormAlert
          title={form.alert.title}
          detail={form.alert.detail}
          requestId={form.alert.requestId}
        />
      )}
      <SelectField
        id="code-host"
        label="Version control platform"
        value={host}
        onChange={(e) => setHost(e.target.value as Host)}
        options={[
          { value: 'bitbucket', label: 'Bitbucket' },
          { value: 'github', label: 'GitHub' },
        ]}
        disabled={pending}
      />
      <Field
        id="code-owner"
        label={HOSTS[host].owner}
        value={owner}
        onChange={(e) => {
          setOwner(e.target.value);
          form.touch('owner');
        }}
        error={form.fieldErrors.owner}
        placeholder="yourcompany"
        hint={`${HOSTS[host].ownerHint} Repositories are chosen from a list once the employee’s account is connected.`}
        disabled={pending}
        autoComplete="off"
      />
      {integration &&
        ((owner.trim() && owner.trim() !== integration.owner) || host !== hostOf(integration)) && (
          <p role="alert" className="font-semibold text-red-600">
            Warning: changing the platform or workspace disconnects the employees’ accounts on it
            and removes the chosen repositories and their keys.
          </p>
        )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" loading={pending}>
          {pending ? 'Saving' : 'Save'}
        </Button>
        {integration && (
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onDone}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

/** Connect the employee's own Bitbucket or GitHub account, checked before it is saved. */
function GitConnectForm({
  employee,
  atlassianEmail,
  integration,
  replacing,
  onDone,
}: {
  employee: Employee;
  atlassianEmail: string | null;
  integration: Integration;
  replacing: boolean;
  onDone: () => void;
}) {
  const router = useRouter();
  const form = useFormErrors();
  const bitbucket = hostOf(integration) === 'bitbucket';
  const host = HOSTS[hostOf(integration)];
  const [email, setEmail] = useState(atlassianEmail ?? '');
  const [token, setToken] = useState('');
  const [pending, setPending] = useState(false);
  const repos = integration.repos.length > 0 ? ` (${integration.repos.join(', ')})` : '';

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    form.clear();
    try {
      await clientFetch(`/v1/employees/${employee.id}/tools/git_host`, {
        method: 'POST',
        body: { api_token: token.trim(), ...(bitbucket ? { account_email: email.trim() } : {}) },
      });
      setToken('');
      onDone();
      router.refresh();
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
      className="space-y-3 rounded-md border border-gray-300 p-4"
      aria-label={`${employee.display_name}'s ${host.name} account`}
    >
      {bitbucket ? (
        <p className="text-gray-600">
          Sign in to Atlassian as {employee.display_name}’s own account, create an API token with
          scopes, choose Bitbucket and give it: read:user, read:repository, write:repository,
          read:pullrequest and write:pullrequest. It needs access to {integration.owner}
          {repos}. Paste it here; it is checked with Bitbucket, then stored encrypted.{' '}
          <a
            href="https://id.atlassian.com/manage-profile/security/api-tokens"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-gray-600"
          >
            Create an API token
            <ExternalLink className="size-3" aria-hidden />
            <span className="sr-only">(opens Atlassian)</span>
          </a>
        </p>
      ) : (
        <div className="space-y-2 text-gray-600">
          <p>
            Sign in to GitHub as {employee.display_name}’s own account and create a personal access
            token. It is checked with GitHub, then stored encrypted; its repositories in{' '}
            {integration.owner} are listed next.
          </p>
          <ul className="list-disc space-y-1 pl-5">
            <li>
              <span className="font-medium text-black">Fine-grained (recommended):</span> resource
              owner {integration.owner}; the repositories it may work in; permissions Contents and
              Pull requests: read and write (Metadata: read is added for you).{' '}
              <a
                href="https://github.com/settings/personal-access-tokens/new"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-black"
              >
                Create a fine-grained token
                <ExternalLink className="size-3" aria-hidden />
                <span className="sr-only">(opens GitHub)</span>
              </a>
            </li>
            <li>
              <span className="font-medium text-black">Classic:</span> the repo scope.{' '}
              <a
                href="https://github.com/settings/tokens/new?scopes=repo&description=AI%20employee"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-black"
              >
                Create a classic token
                <ExternalLink className="size-3" aria-hidden />
                <span className="sr-only">(opens GitHub)</span>
              </a>
            </li>
            <li>
              If {integration.owner} uses single sign-on, authorize the token for it (Configure SSO,
              next to the token).
            </li>
          </ul>
        </div>
      )}
      {form.alert && (
        <FormAlert
          title={form.alert.title}
          detail={form.alert.detail}
          requestId={form.alert.requestId}
        />
      )}
      {bitbucket && (
        <Field
          id="code-email"
          type="email"
          label="Its Atlassian account email"
          hint="The account that created the API token (the same one as for Jira)."
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            form.touch('account_email');
          }}
          error={form.fieldErrors.account_email}
          disabled={pending}
          autoComplete="off"
        />
      )}
      <Field
        id="code-token"
        type="password"
        label={bitbucket ? 'API token' : 'Personal access token'}
        placeholder={bitbucket ? 'ATATT…' : 'github_pat_… or ghp_…'}
        value={token}
        onChange={(e) => {
          setToken(e.target.value);
          form.touch('api_token');
        }}
        error={form.fieldErrors.api_token}
        disabled={pending}
        autoComplete="new-password"
      />
      <div className="flex gap-2">
        <Button type="submit" size="sm" loading={pending}>
          {pending ? `Checking with ${host.name}` : replacing ? 'Replace account' : 'Connect'}
        </Button>
        {replacing && (
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onDone}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

function Connected({
  employee,
  tool,
  intake,
  canEdit,
  hostName = 'its code host',
  onReplace,
}: {
  employee: Employee;
  tool: EmployeeTool;
  intake: TicketIntakeStatus | null;
  canEdit: boolean;
  /** For code hosts: "Bitbucket" or "GitHub". */
  hostName?: string;
  onReplace: () => void;
}) {
  const jira = tool.kind === 'jira';
  const router = useRouter();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<ClientApiError | null>(null);
  const [confirming, setConfirming] = useState(false);
  const base = `/v1/employees/${employee.id}/tools/${tool.kind}`;

  async function run(what: string, call: () => Promise<unknown>) {
    setPending(what);
    setError(null);
    try {
      await call();
      router.refresh();
    } catch (err) {
      if (!(err instanceof ClientApiError)) throw err;
      setError(err);
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="space-y-3">
      <p>
        Connected as <span className="font-medium">{tool.account_name ?? tool.account_email}</span>
        {tool.account_email ? ` (${tool.account_email})` : ''}
        {tool.last_verified_at ? (
          <span className="text-gray-600"> · checked {formatDateTime(tool.last_verified_at)}</span>
        ) : null}
      </p>
      {tool.status === 'failed' && (
        <p role="alert" className="font-semibold text-red-600 [overflow-wrap:anywhere]">
          Error: {tool.last_error ?? 'This account stopped working.'} Replace the account or check
          it again.
        </p>
      )}
      {error && <FormAlert title={error.title} detail={error.detail} requestId={error.requestId} />}
      {tool.kind === 'git_host' && (
        <p className="text-gray-600">
          {employee.display_name} uses it to read code when answering questions, and to open pull
          requests for its tickets.
        </p>
      )}
      {tool.kind === 'figma' && (
        <p className="text-gray-600">
          {employee.display_name} opens the Figma designs linked in its tickets (or sent to it in a
          conversation) and builds the UI from them. Share design files with this account.
        </p>
      )}
      <div className={jira ? 'space-y-2' : 'hidden'}>
        <Toggle
          id="tool-can-act"
          checked={tool.can_act}
          disabled={!canEdit || pending !== null}
          onChange={(v) =>
            void run('can_act', () => clientFetch(base, { method: 'PATCH', body: { can_act: v } }))
          }
          label="Comment on, move and take tickets when someone asks"
        />
        <Toggle
          id="tool-answer"
          checked={tool.answer_comments}
          disabled={!canEdit || pending !== null}
          onChange={(v) =>
            void run('answer', () =>
              clientFetch(base, { method: 'PATCH', body: { answer_comments: v } }),
            )
          }
          label={`Read and answer ticket comments that mention ${employee.display_name}`}
        />
      </div>
      {tool.answer_comments &&
        intake &&
        (intake.last_error ? (
          <p role="alert" className="font-semibold text-red-600 [overflow-wrap:anywhere]">
            Error: reading {intake.tracker} comments failed: {intake.last_error}
          </p>
        ) : (
          <p className="text-gray-600">
            {intake.last_polled_at
              ? `Comments last checked ${formatDateTime(intake.last_polled_at)}`
              : 'Starting to read comments… The worker checks within a minute.'}
          </p>
        ))}
      {canEdit && (
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            loading={pending === 'check'}
            disabled={pending !== null && pending !== 'check'}
            onClick={() =>
              void run('check', () => clientFetch(`${base}/check`, { method: 'POST' }))
            }
          >
            <RotateCw className="size-4" aria-hidden />
            {pending === 'check' ? 'Checking' : 'Check connection'}
          </Button>
          <Button size="sm" variant="ghost" disabled={pending !== null} onClick={onReplace}>
            Replace account
          </Button>
          {confirming ? (
            <>
              <Button
                size="sm"
                variant="secondary"
                loading={pending === 'disconnect'}
                onClick={() =>
                  void run('disconnect', () => clientFetch(base, { method: 'DELETE' })).then(() =>
                    setConfirming(false),
                  )
                }
              >
                {pending === 'disconnect' ? 'Disconnecting' : 'Yes, disconnect'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={pending !== null}
                onClick={() => setConfirming(false)}
              >
                Keep it
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              disabled={pending !== null}
              onClick={() => setConfirming(true)}
            >
              <Unlink className="size-4" aria-hidden />
              Disconnect
            </Button>
          )}
        </div>
      )}
      {confirming && (
        <p className="text-gray-600">
          {jira
            ? `${employee.display_name} will stop reading and changing Jira. Its API token is deleted here; revoke it in Atlassian too.`
            : `${employee.display_name} will stop using ${hostName}. Its token is deleted here; revoke it in ${hostName} too.`}
        </p>
      )}
    </div>
  );
}

/** Figma: switched on once for the organization, then the employee's own token. */
function FigmaTool({
  employee,
  integration,
  tool,
  required,
  canEdit,
}: {
  employee: Employee;
  integration: Integration | null;
  tool: EmployeeTool | null;
  required: boolean;
  canEdit: boolean;
}) {
  const router = useRouter();
  const [replacing, setReplacing] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [error, setError] = useState<ClientApiError | null>(null);
  const status = tool?.status ?? 'missing';

  async function enable() {
    setEnabling(true);
    setError(null);
    try {
      await clientFetch('/v1/integrations/figma', { method: 'PUT', body: {} });
      router.refresh();
    } catch (err) {
      if (!(err instanceof ClientApiError)) throw err;
      setError(err);
    } finally {
      setEnabling(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-start gap-3">
        {status === 'connected' ? (
          <Check className="mt-0.5 size-4 shrink-0" aria-hidden />
        ) : status === 'failed' ? (
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-red-600" aria-hidden />
        ) : (
          <Circle className="mt-0.5 size-4 shrink-0 text-gray-600" aria-hidden />
        )}
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            Figma{!required && <span className="font-normal text-gray-600"> · optional</span>}
          </p>
          <p className="text-gray-600">
            The designs {employee.display_name} builds from: Figma links in its tickets, or sent to
            it in a conversation.
          </p>
        </div>
      </div>
      {error && <FormAlert title={error.title} detail={error.detail} requestId={error.requestId} />}
      {!integration ? (
        canEdit ? (
          <Button size="sm" variant="secondary" loading={enabling} onClick={() => void enable()}>
            {enabling ? 'Turning on' : 'Turn on Figma for the organization'}
          </Button>
        ) : (
          <p className="text-gray-600">
            An admin needs to turn on Figma for the organization first.
          </p>
        )
      ) : tool && !replacing ? (
        <Connected
          employee={employee}
          tool={tool}
          intake={null}
          canEdit={canEdit}
          hostName="Figma"
          onReplace={() => setReplacing(true)}
        />
      ) : canEdit ? (
        <FigmaConnectForm
          employee={employee}
          replacing={Boolean(tool)}
          onDone={() => setReplacing(false)}
        />
      ) : (
        <p className="text-gray-600">Not connected yet. An admin connects it.</p>
      )}
    </div>
  );
}

function FigmaConnectForm({
  employee,
  replacing,
  onDone,
}: {
  employee: Employee;
  replacing: boolean;
  onDone: () => void;
}) {
  const router = useRouter();
  const form = useFormErrors();
  const [token, setToken] = useState('');
  const [pending, setPending] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    form.clear();
    try {
      await clientFetch(`/v1/employees/${employee.id}/tools/figma`, {
        method: 'POST',
        body: { api_token: token.trim() },
      });
      setToken('');
      onDone();
      router.refresh();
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
      className="space-y-3 rounded-md border border-gray-300 p-4"
      aria-label={`${employee.display_name}'s Figma account`}
    >
      <p className="text-gray-600">
        Sign in to Figma as {employee.display_name}’s own account. In Settings, Security, create a
        personal access token with the scopes current_user:read and file_content:read. Paste it
        here; it is checked with Figma, then stored encrypted. Design files must be shared with this
        account (view access is enough).{' '}
        <a
          href="https://help.figma.com/hc/en-us/articles/8085703771159-Manage-personal-access-tokens"
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-black"
        >
          How to create a token
          <ExternalLink className="size-3" aria-hidden />
          <span className="sr-only">(opens Figma help)</span>
        </a>
      </p>
      {form.alert && (
        <FormAlert
          title={form.alert.title}
          detail={form.alert.detail}
          requestId={form.alert.requestId}
        />
      )}
      <Field
        id="figma-token"
        type="password"
        label="Personal access token"
        placeholder="figd_…"
        value={token}
        onChange={(e) => {
          setToken(e.target.value);
          form.touch('api_token');
        }}
        error={form.fieldErrors.api_token}
        disabled={pending}
        autoComplete="new-password"
      />
      <div className="flex gap-2">
        <Button type="submit" size="sm" loading={pending}>
          {pending ? 'Checking with Figma' : replacing ? 'Replace account' : 'Connect'}
        </Button>
        {replacing && (
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onDone}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

function Toggle({
  id,
  checked,
  onChange,
  disabled,
  label,
}: {
  id: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <label htmlFor={id} className="flex items-start gap-2">
      <input
        id={id}
        type="checkbox"
        className="mt-0.5 size-4 accent-black"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>{label}</span>
    </label>
  );
}
